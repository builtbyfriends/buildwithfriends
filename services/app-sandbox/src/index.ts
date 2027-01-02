import { Artifacts } from "@bwf/core/changes/artifacts"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { bridgeWebSocket } from "@bwf/core/sandbox/websocket"
import { BwfError } from "@bwf/schema/error"
import { Secret } from "@bwf/schema/secret"
import { Telemetry } from "@bwf/schema/telemetry"
import { Option, Schema } from "effect"
import type { GitGatewayEnv, GitGatewayProps } from "./git-gateway.js"
import { GitConfig, handleSandboxRequest } from "./handler.js"
import type { SandboxRuntime } from "./handler.js"
import { handleBaseUrlReverseProxy } from "./secret-gateway.js"
import type { SecretGatewayProps } from "./secret-gateway.js"

export { GitGateway } from "./git-gateway.js"
export { SecretGateway } from "./secret-gateway.js"

interface ContainerPort {
  fetch(request: Request): Promise<Response>
}

interface ContainerHandle {
  readonly running: boolean
  start(options?: { readonly enableInternet?: boolean; readonly env?: Readonly<Record<string, string>> }): void
  setInactivityTimeout?(ms: number): void
  stop?(): Promise<void>
  destroy(): Promise<void>
  getTcpPort(port: number): ContainerPort
  interceptOutboundHttps?(addr: string, binding: Fetcher): Promise<void>
}

interface SqlLike {
  exec<Row extends Record<string, unknown>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): { readonly toArray: () => Array<Row> }
}

type DaemonRequestBody =
  | AgentSandbox.ExecInput
  | { readonly path: string; readonly range?: AgentSandbox.FileRange }
  | { readonly path: string; readonly follow?: boolean }
  | { readonly path: string; readonly contentBase64: string }
  | { readonly path: string }

interface SandboxDurableObjectContext {
  readonly container?: ContainerHandle
  /** Loopback bindings to this Worker's entrypoints (workerd `ctx.exports`). */
  readonly exports?: {
    readonly GitGateway?: (options: { readonly props: GitGatewayProps }) => Fetcher
    readonly SecretGateway?: (options: { readonly props: SecretGatewayProps }) => Fetcher
  }
  readonly id: { readonly name?: string; toString(): string }
  readonly storage?: {
    readonly sql?: SqlLike
    readonly transactionSync?: <T>(fn: () => T) => T
  }
}

const DEFAULT_PREVIEW_PORT = 5173
const INTERNAL_AGENT_PORT = 4099
const DAEMON_READY_ATTEMPTS = 20
const DAEMON_READY_BASE_MS = 100
// Keep container alive long enough for OpenCode's idle suspension to run a clean snapshot first.
const CONTAINER_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000
// Keep individual SQLite BLOB chunk rows well below Durable Object SQLite row-size limits.
const ARCHIVE_CHUNK_BYTES = 512 * 1024
/** Cloudflare puts the CA that signs intercepted HTTPS here once an HTTPS intercept is registered. */
const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt"
const WORKSPACE = "/workspace"
const CLONE_TIMEOUT_MS = 10 * 60 * 1000
/** How long starting the sandbox waits for the first clone before the agent's tool call goes ahead. */
const CLONE_WAIT_MS = 45 * 1000
const decodeGitConfig = Schema.decodeUnknownOption(Schema.fromJsonString(GitConfig))
const decodeSecretConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Secret.SandboxSecretConfig))
const decodeExecResult = Schema.decodeUnknownSync(
  Schema.Struct({
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
)
const decodeFileContent = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      contentBase64: Schema.String,
      size: Schema.Number,
      mtimeMs: Schema.Number,
    }),
    Schema.Struct({ contentBase64: Schema.Null }),
  ]),
)
const decodeStatResult = Schema.decodeUnknownSync(
  Schema.Struct({
    info: Schema.NullOr(
      Schema.Struct({
        type: Schema.Literals(["file", "directory", "symlink", "other"]),
        size: Schema.Number,
        mtimeMs: Schema.Number,
      }),
    ),
  }),
)
const decodeListResult = Schema.decodeUnknownSync(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.Literals(["file", "directory", "symlink"]),
        size: Schema.Number,
      }),
    ),
  }),
)

function isUint8Array(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === "[object Uint8Array]"
}

export class AppSandboxDO {
  readonly ctx: SandboxDurableObjectContext
  readonly env: GitGatewayEnv
  private previewPort = DEFAULT_PREVIEW_PORT
  private starting: Promise<ContainerHandle> | undefined
  private suspending: Promise<void> | undefined
  private cachedDaemonSecret: string | undefined
  private cloning: Promise<void> | undefined
  private activeTrace: Telemetry.TraceHeaders | undefined

  constructor(ctx: SandboxDurableObjectContext, env: GitGatewayEnv = {}) {
    this.ctx = ctx
    this.env = env
    const sql = ctx.storage?.sql
    if (sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS sandbox_archive_blob (
          generation INTEGER NOT NULL,
          chunk_index INTEGER NOT NULL,
          data BLOB NOT NULL,
          PRIMARY KEY (generation, chunk_index)
        )
      `)
      sql.exec(`
        CREATE TABLE IF NOT EXISTS sandbox_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `)
    }
    if (ctx.container?.running) {
      ctx.container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
    }
  }

  private getMeta(key: string): string | undefined {
    return this.ctx.storage?.sql
      ?.exec<{ readonly value: string }>(`SELECT value FROM sandbox_meta WHERE key = ?`, key)
      .toArray()[0]?.value
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage?.sql?.exec(
      `INSERT INTO sandbox_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    )
  }

  /**
   * Persists the daemon secret in durable sandbox metadata so a Durable Object restart while the
   * container remains running never locks the Durable Object out of its own sandbox daemon.
   */
  private getOrCreateDaemonSecret(): string {
    if (this.cachedDaemonSecret) return this.cachedDaemonSecret
    const stored = this.getMeta("daemon_secret")
    if (stored && stored.length > 0) {
      this.cachedDaemonSecret = stored
      return stored
    }
    const fresh = crypto.randomUUID()
    this.setMeta("daemon_secret", fresh)
    this.cachedDaemonSecret = fresh
    return fresh
  }

  private daemonHeaders(contentType = "application/json"): Record<string, string> {
    return Telemetry.mergeTraceHeaders(
      {
        "content-type": contentType,
        "x-bwf-daemon-secret": this.getOrCreateDaemonSecret(),
      },
      this.activeTrace,
    )
  }

  private emitLifecycle(
    phase: string,
    fields: {
      readonly durationMs?: number
      readonly outcome?: "ok" | "error" | "timeout"
      readonly coldStart?: boolean
      readonly attempts?: number
      readonly archiveBytes?: number
      readonly traceId?: string
    },
  ): void {
    const active = Telemetry.parseTraceparent(this.activeTrace?.traceparent)
    const traceId = fields.traceId ?? active?.traceId ?? this.getMeta("last_trace_id")
    const outcome = fields.outcome ?? "ok"
    console.log(
      JSON.stringify({
        _time: new Date().toISOString(),
        event_name: "sandbox.lifecycle",
        domain: "sandbox",
        signal_kind: "span",
        sensitivity: "technical",
        severity: outcome === "error" ? "error" : "info",
        outcome,
        duration_ms: fields.durationMs,
        trace_id: traceId || undefined,
        attrs: {
          phase,
          cold_start: fields.coldStart,
          attempts: fields.attempts,
          archive_bytes: fields.archiveBytes,
        },
      }),
    )
  }

  private async waitForDaemon(container: ContainerHandle): Promise<void> {
    const startedAt = Date.now()
    const port = container.getTcpPort(INTERNAL_AGENT_PORT)
    for (let attempt = 0; attempt < DAEMON_READY_ATTEMPTS; attempt++) {
      try {
        const res = await port.fetch(new Request("http://sandbox.internal/health", { method: "GET" }))
        if (res.ok) {
          this.emitLifecycle("daemon.ready", {
            durationMs: Date.now() - startedAt,
            attempts: attempt + 1,
            coldStart: true,
          })
          return
        }
      } catch {
        // Container daemon still starting.
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, DAEMON_READY_BASE_MS * Math.min(attempt + 1, 5))
      })
    }
    this.emitLifecycle("daemon.ready", {
      durationMs: Date.now() - startedAt,
      attempts: DAEMON_READY_ATTEMPTS,
      coldStart: true,
      outcome: "timeout",
    })
    throw new Error("Sandbox daemon did not become ready after container start.")
  }

  private nextStagingGeneration(): number {
    const active = Number.parseInt(this.getMeta("active_generation") ?? "0", 10) || 0
    const prevStaged = Number.parseInt(this.getMeta("staging_generation") ?? "0", 10) || 0
    const next = Math.max(active, prevStaged) + 1
    this.setMeta("staging_generation", String(next))
    return next
  }

  private ensureRunning(): Promise<ContainerHandle> {
    if (this.starting) return this.starting
    const container = this.ctx.container
    if (!container) {
      return Promise.reject(new Error("Cloudflare Container binding is unavailable on this Durable Object."))
    }
    // If the container is already running, not suspending, and its last restore completed, preserve live state.
    if (!this.suspending && container.running && this.getMeta("restore_complete") !== "0") {
      container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
      this.setMeta("clean_suspend", "0")
      return Promise.resolve(container)
    }

    const pending = (async () => {
      if (this.suspending) {
        await this.suspending.catch(() => undefined)
      }
      // Re-check after an in-flight suspend settles: if snapshot/stop failed and the container is
      // still running with a completed restore, preserve live unsaved work instead of destroying it.
      if (container.running && this.getMeta("restore_complete") !== "0") {
        container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
        this.setMeta("clean_suspend", "0")
        return container
      }
      if (!container.running && this.getMeta("clean_suspend") === "0") {
        // Record unexpected container loss durably even when a command wakes the workspace before suspend runs.
        this.setMeta("container_lost", String(Date.now()))
        this.emitLifecycle("container_lost", { outcome: "error", traceId: this.getMeta("last_trace_id") })
      }
      const bootStartedAt = Date.now()
      const secret = this.getOrCreateDaemonSecret()
      this.setMeta("restore_complete", "0")
      try {
        if (container.running) {
          await container.destroy()
        }
        // Intercepts last until the container stops, and the CA file exists only when one is registered
        // before start, so github.com is always routed through the git gateway, even with no installations.
        const interceptingGit = await this.routeGitHub(container)
        const interceptingSecrets = await this.routeSecrets(container)
        const intercepting = interceptingGit || interceptingSecrets
        const secretPlaceholders = this.secretPlaceholderEnv()
        container.start({
          enableInternet: true,
          // Node doesn't read the system store that `trustInterceptCA` updates.
          // GH_TOKEN and secret bindings are opaque placeholders swapped on egress by GitGateway / SecretGateway.
          env: intercepting
            ? {
                BWF_DAEMON_SECRET: secret,
                NODE_EXTRA_CA_CERTS: INTERCEPT_CA,
                SSL_CERT_FILE: INTERCEPT_CA,
                REQUESTS_CA_BUNDLE: INTERCEPT_CA,
                CURL_CA_BUNDLE: INTERCEPT_CA,
                GH_TOKEN: "bwf-git-gateway",
                ...secretPlaceholders,
              }
            : { BWF_DAEMON_SECRET: secret, ...secretPlaceholders },
        })
        container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
        await this.waitForDaemon(container)
        if (intercepting) await this.trustInterceptCA(container)
        await this.restoreSnapshot(container)
        await this.makeDirectory(container)
        // With no snapshot the workspace starts empty, so a clone from a container that was lost is gone too.
        if (!this.getMeta("active_generation")) {
          this.setMeta("cloned_repo", "")
          this.setMeta("checked_out_branch", "")
        }
        this.setMeta("restore_complete", "1")
        this.setMeta("clean_suspend", "0")
        await this.waitForClone(container)
        this.emitLifecycle("ensure", { durationMs: Date.now() - bootStartedAt, coldStart: true, outcome: "ok" })
        return container
      } catch (error) {
        this.emitLifecycle("ensure", { durationMs: Date.now() - bootStartedAt, coldStart: true, outcome: "error" })
        // Never leave a half-restored container running where a future suspend could overwrite a good snapshot.
        await container.destroy().catch(() => undefined)
        throw error
      }
    })()

    const tracked = pending.finally(() => {
      if (this.starting === tracked) this.starting = undefined
    })
    this.starting = tracked
    return tracked
  }

  private gitConfig(): GitConfig {
    return Option.getOrElse(decodeGitConfig(this.getMeta("git_config") ?? ""), () => ({
      installations: [],
      repo: null,
    }))
  }

  private secretConfig(): Secret.SandboxSecretConfig {
    return Option.getOrElse(decodeSecretConfig(this.getMeta("secret_config") ?? ""), () => ({
      bindings: [],
    }))
  }

  private secretPlaceholderEnv() {
    return Object.fromEntries(
      this.secretConfig().bindings.map((binding) => [binding.envName, binding.placeholder] as const),
    )
  }

  /** Sends outbound HTTPS traffic for secret-bound hosts through `SecretGateway` (never exposing raw values in container env). */
  private async routeSecrets(container: ContainerHandle): Promise<boolean> {
    const gateway = this.ctx.exports?.SecretGateway
    const config = this.secretConfig()
    if (!gateway || !container.interceptOutboundHttps || config.bindings.length === 0) return false
    const hosts = new Set<string>()
    for (const binding of config.bindings) {
      for (const host of binding.allowedHosts) {
        if (host !== "github.com" && host !== "api.github.com") hosts.add(host)
      }
    }
    if (hosts.size === 0) return false
    const binding = gateway({ props: { bindings: config.bindings } })
    for (const host of hosts) {
      await container.interceptOutboundHttps(host, binding)
    }
    return true
  }

  /** Sends the container's GitHub and Cloudflare Artifacts HTTPS traffic through `GitGateway`. */
  private async routeGitHub(container: ContainerHandle): Promise<boolean> {
    const gateway = this.ctx.exports?.GitGateway
    if (!gateway || !container.interceptOutboundHttps) return false
    const config = this.gitConfig()
    const artifactsRepos: Array<{ readonly name: string; readonly scope: "read" | "write" }> = []
    const forkName = this.getMeta("artifacts_fork") || config.artifactsFork
    if (forkName) artifactsRepos.push({ name: forkName, scope: "write" })
    if (config.artifactsRepo && config.artifactsRepo !== forkName) {
      artifactsRepos.push({ name: config.artifactsRepo, scope: "read" })
    }
    const binding = gateway({
      props: {
        installations: config.installations,
        repositories: config.repositories,
        artifactsRepos,
      },
    })
    await container.interceptOutboundHttps("github.com", binding)
    await container.interceptOutboundHttps("api.github.com", binding)
    const remoteUrl = this.getMeta("artifacts_remote") || config.artifactsRemote
    if (remoteUrl) {
      try {
        const host = new URL(remoteUrl).hostname
        if (host) await container.interceptOutboundHttps(host, binding)
      } catch {
        // Ignore invalid remote URL.
      }
    }
    return true
  }

  /**
   * Git and curl read the system store, so the intercept's CA goes there before any command runs.
   * The file can appear a moment after start. Without it, HTTPS requests to intercepted hosts
   * (GitHub, Artifacts, SecretGateway) fail, so a failure here is logged rather than blocking startup.
   */
  private async trustInterceptCA(container: ContainerHandle): Promise<void> {
    const result = await this.daemonExec(container, {
      argv: [
        "sh",
        "-c",
        'for i in $(seq 1 20); do [ -f "$1" ] && break; sleep 0.5; done; cp "$1" /usr/local/share/ca-certificates/cloudflare-containers.crt && update-ca-certificates',
        "trust",
        INTERCEPT_CA,
      ],
      cwd: WORKSPACE,
    })
    if (result.exitCode !== 0) console.error(`Trusting the git gateway's certificate failed: ${result.stderr}`)
  }

  /**
   * Starts the clone and waits for it at most `CLONE_WAIT_MS`: a small repository is in place before
   * the agent's first tool call, and a large one finishes in the background instead of holding it.
   */
  private async waitForClone(container: ContainerHandle): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLONE_WAIT_MS)
    })
    await Promise.race([this.cloneRepo(container), waited])
    clearTimeout(timer)
  }

  /** Runs at most one clone at a time; a second caller shares the one in flight. */
  private cloneRepo(container: ContainerHandle): Promise<void> {
    if (this.cloning) return this.cloning
    const tracked = this.runClone(container)
      .catch((error: unknown) => console.error(`Cloning into the sandbox failed: ${String(error)}`))
      .finally(() => {
        if (this.cloning === tracked) this.cloning = undefined
      })
    this.cloning = tracked
    return tracked
  }

  private async resolveArtifactsCloneTarget(): Promise<{
    readonly key: string
    readonly remote: string
    readonly slug: string
  } | null> {
    const config = this.gitConfig()
    const baseline = config.artifactsRepo
    if (!baseline || !this.env.ARTIFACTS) return null
    const existingFork = this.getMeta("artifacts_fork")
    const existingRemote = this.getMeta("artifacts_remote")
    if (existingFork && existingRemote) {
      return { key: `artifacts:${existingFork}`, remote: existingRemote, slug: baseline }
    }
    const rawId = (this.ctx.id.name ?? this.ctx.id.toString())
      .toLowerCase()
      .replaceAll(/[^a-z0-9-]+/gu, "-")
      .replaceAll(/^-+|-+$/gu, "")
      .slice(0, 48)
    const forkName = config.artifactsFork ?? `task-${rawId || "sandbox"}`
    const forked = await Artifacts.ensureFork(this.env.ARTIFACTS, baseline, forkName)
    this.setMeta("artifacts_fork", forked.forkName)
    this.setMeta("artifacts_remote", forked.remote)
    return { key: `artifacts:${forked.forkName}`, remote: forked.remote, slug: baseline }
  }

  /**
   * Pushes dirty/WIP work as a lightweight git ref (`refs/wip/<sandbox>`) to the sandbox's Artifacts
   * fork before sleep, without mutating the working tree or index. Restorable even if container is lost.
   */
  private async checkpointWipToArtifacts(container: ContainerHandle): Promise<void> {
    const forkName = this.getMeta("artifacts_fork")
    const remote = this.getMeta("artifacts_remote")
    if (!forkName || !remote) return
    const dir = this.directory()
    const wipRef = `refs/wip/${forkName}`
    const result = await this.daemonExec(container, {
      argv: [
        "sh",
        "-c",
        [
          'REPO_DIR="$1"; if [ ! -d "$REPO_DIR/.git" ]; then exit 0; fi',
          'if [ -z "$(git -C "$REPO_DIR" status --porcelain)" ]; then exit 0; fi',
          'TMP_IDX="$(mktemp /tmp/bwf-wip-idx.XXXXXX)"',
          'trap "rm -f $TMP_IDX" EXIT',
          'cp "$REPO_DIR/.git/index" "$TMP_IDX" 2>/dev/null || true',
          'GIT_INDEX_FILE="$TMP_IDX" git -C "$REPO_DIR" add -A',
          'TREE="$(GIT_INDEX_FILE="$TMP_IDX" git -C "$REPO_DIR" write-tree)"',
          'PARENT="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"',
          'if [ -n "$PARENT" ]; then COMMIT="$(git -C "$REPO_DIR" commit-tree "$TREE" -p "$PARENT" -m "wip(sandbox): checkpoint")"; else COMMIT="$(git -C "$REPO_DIR" commit-tree "$TREE" -m "wip(sandbox): checkpoint")"; fi',
          'git -C "$REPO_DIR" push --force "$2" "$COMMIT:$3" >/dev/null 2>&1 && echo "$COMMIT"',
        ].join("\n"),
        "wip-checkpoint",
        dir,
        remote,
        wipRef,
      ],
      cwd: WORKSPACE,
      timeoutMs: 30_000,
    })
    const sha = result.stdout.trim()
    if (result.exitCode === 0 && /^[0-9a-f]{40}$/u.test(sha)) {
      this.setMeta("wip_ref", wipRef)
      this.setMeta("wip_sha", sha)
    }
  }

  /**
   * Clones the channel's repository once: into an empty workspace, or beside existing files when the
   * repository was set later. After that the files come back from the snapshot like any others. A
   * failed clone never blocks the sandbox; it is tried again on the next start or configure.
   *
   * The clone is blobless: it brings every commit and tree plus the checked-out files, and git fetches
   * older file versions on demand through the gateway. A full clone of builtbyfriends/buildwithfriends
   * took nine minutes on the sandbox's container, all of it spent inside the agent's first tool call.
   */
  private async runClone(container: ContainerHandle): Promise<void> {
    const config = this.gitConfig()
    const artifactsTarget = await this.resolveArtifactsCloneTarget().catch((error: unknown) => {
      console.error(`Preparing Artifacts fork failed: ${String(error)}`)
      return null
    })
    if (artifactsTarget) {
      // Ensure the Artifacts remote host is intercepted with write scope on the fork before cloning.
      await this.routeGitHub(container)
    }
    const repo = artifactsTarget?.key ?? config.repo
    if (!repo) return
    const remoteUrl = artifactsTarget?.remote ?? `https://github.com/${config.repo}.git`
    const dir = this.directory()
    const repoSlug = artifactsTarget?.slug ?? (config.repo ? config.repo.slice(config.repo.indexOf("/") + 1) : "repo")

    if (this.getMeta("cloned_repo") !== repo) {
      const cloneArgs = config.baseBranch
        ? [
            "sh",
            "-c",
            'if [ -z "$(ls -A "$1")" ]; then git clone --filter=blob:none --branch "$4" -- "$2" "$1"; elif [ ! -e "$1/$3" ]; then git clone --filter=blob:none --branch "$4" -- "$2" "$1/$3"; fi',
            "clone",
            dir,
            remoteUrl,
            repoSlug,
            config.baseBranch,
          ]
        : [
            "sh",
            "-c",
            'if [ -z "$(ls -A "$1")" ]; then git clone --filter=blob:none -- "$2" "$1"; elif [ ! -e "$1/$3" ]; then git clone --filter=blob:none -- "$2" "$1/$3"; fi',
            "clone",
            dir,
            remoteUrl,
            repoSlug,
          ]
      const result = await this.daemonExec(container, {
        argv: cloneArgs,
        cwd: WORKSPACE,
        timeoutMs: CLONE_TIMEOUT_MS,
      })
      if (result.exitCode !== 0) {
        console.error(`Cloning ${repo} into the sandbox failed (${result.exitCode}): ${result.stderr}`)
        return
      }
      this.setMeta("cloned_repo", repo)
      this.setMeta("checked_out_branch", "")

      const wipRef = this.getMeta("wip_ref")
      if (artifactsTarget && wipRef) {
        await this.daemonExec(container, {
          argv: [
            "sh",
            "-c",
            'REPO_DIR="$1"; if [ -d "$REPO_DIR/.git" ]; then git -C "$REPO_DIR" fetch "$2" "$3" >/dev/null 2>&1 && git -C "$REPO_DIR" read-tree -u --reset FETCH_HEAD && git -C "$REPO_DIR" reset --mixed HEAD; fi',
            "wip-restore",
            dir,
            remoteUrl,
            wipRef,
          ],
          cwd: WORKSPACE,
          timeoutMs: 30_000,
        })
      }
    }

    if (config.branch && this.getMeta("checked_out_branch") !== config.branch) {
      const checkout = await this.daemonExec(container, {
        argv: [
          "sh",
          "-c",
          'REPO_DIR="$1"; if [ ! -d "$REPO_DIR/.git" ] && [ -d "$1/$2/.git" ]; then REPO_DIR="$1/$2"; fi; git -C "$REPO_DIR" checkout "$3" 2>/dev/null || git -C "$REPO_DIR" checkout -b "$3"',
          "checkout",
          dir,
          repoSlug,
          config.branch,
        ],
        cwd: WORKSPACE,
        timeoutMs: CLONE_TIMEOUT_MS,
      })
      if (checkout.exitCode !== 0) {
        console.error(`Checking out branch ${config.branch} failed (${checkout.exitCode}): ${checkout.stderr}`)
        return
      }
      this.setMeta("checked_out_branch", config.branch)
    }
  }

  /** The directory the channel's agent works in. */
  private directory(): string {
    return this.getMeta("directory") ?? WORKSPACE
  }

  private async makeDirectory(container: ContainerHandle): Promise<void> {
    const response = await container.getTcpPort(INTERNAL_AGENT_PORT).fetch(
      new Request("http://sandbox.internal/fs/mkdir", {
        method: "POST",
        headers: this.daemonHeaders(),
        body: JSON.stringify({ path: this.directory() }),
      }),
    )
    if (!response.ok) throw new Error(`Creating the working directory failed with status ${response.status}.`)
  }

  private async daemonExec(
    container: ContainerHandle,
    input: AgentSandbox.ExecInput,
  ): Promise<AgentSandbox.ExecResult> {
    const response = await container.getTcpPort(INTERNAL_AGENT_PORT).fetch(
      new Request("http://sandbox.internal/exec", {
        method: "POST",
        headers: this.daemonHeaders(),
        body: JSON.stringify(input),
      }),
    )
    if (!response.ok) throw new Error(`Sandbox daemon request failed with status ${response.status}.`)
    return decodeExecResult(await response.json())
  }

  private async snapshotWorkspace(container: ContainerHandle): Promise<void> {
    const sql = this.ctx.storage?.sql
    if (!sql) return
    if (this.getMeta("restore_complete") === "0") {
      throw new Error("Refusing to snapshot workspace before container restore completed.")
    }
    const port = container.getTcpPort(INTERNAL_AGENT_PORT)
    const exportRes = await port.fetch(
      new Request("http://sandbox.internal/archive/export", {
        method: "POST",
        headers: this.daemonHeaders("application/octet-stream"),
      }),
    )
    if (!exportRes.ok) {
      throw new Error(`Failed to export workspace archive during suspend (${exportRes.status}).`)
    }

    // Allocate a unique monotonic generation per attempt so concurrent or retried snapshots never collide.
    const nextGen = this.nextStagingGeneration()

    let index = 0
    let pending = new Uint8Array(0)
    const flushChunk = (chunk: Uint8Array) => {
      sql.exec(
        `INSERT INTO sandbox_archive_blob (generation, chunk_index, data) VALUES (?, ?, ?)`,
        nextGen,
        index++,
        chunk,
      )
    }

    try {
      if (exportRes.body) {
        const reader = exportRes.body.getReader()
        while (true) {
          const next = await reader.read()
          if (next.done) break
          const chunk: unknown = next.value
          if (!isUint8Array(chunk) || chunk.byteLength === 0) continue
          const combined = new Uint8Array(pending.byteLength + chunk.byteLength)
          combined.set(pending)
          combined.set(chunk, pending.byteLength)
          let offset = 0
          while (combined.byteLength - offset >= ARCHIVE_CHUNK_BYTES) {
            flushChunk(combined.subarray(offset, offset + ARCHIVE_CHUNK_BYTES))
            offset += ARCHIVE_CHUNK_BYTES
          }
          pending = combined.slice(offset)
        }
        if (pending.byteLength > 0) {
          flushChunk(pending)
        }
      } else {
        const archiveBytes = new Uint8Array(await exportRes.arrayBuffer())
        for (let offset = 0; offset < archiveBytes.byteLength; offset += ARCHIVE_CHUNK_BYTES) {
          flushChunk(archiveBytes.subarray(offset, offset + ARCHIVE_CHUNK_BYTES))
        }
      }
    } catch (error) {
      sql.exec(`DELETE FROM sandbox_archive_blob WHERE generation = ?`, nextGen)
      throw error
    }

    const commit = () => {
      this.setMeta("active_generation", String(nextGen))
      sql.exec(`DELETE FROM sandbox_archive_blob WHERE generation != ?`, nextGen)
    }

    if (this.ctx.storage?.transactionSync) {
      this.ctx.storage.transactionSync(commit)
    } else {
      commit()
    }
  }

  private async restoreSnapshot(container: ContainerHandle): Promise<void> {
    const sql = this.ctx.storage?.sql
    if (!sql) return
    const activeGen = Number.parseInt(this.getMeta("active_generation") ?? "", 10)
    if (!Number.isFinite(activeGen)) return
    const indices = sql
      .exec<{
        readonly chunk_index: number
      }>(`SELECT chunk_index FROM sandbox_archive_blob WHERE generation = ? ORDER BY chunk_index ASC`, activeGen)
      .toArray()
    if (indices.length === 0) return

    let cursor = 0
    const bodyStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cursor >= indices.length) {
          controller.close()
          return
        }
        const chunkIndex = indices[cursor++].chunk_index
        const row = sql
          .exec<{
            readonly data: Uint8Array | ArrayBuffer
          }>(`SELECT data FROM sandbox_archive_blob WHERE generation = ? AND chunk_index = ?`, activeGen, chunkIndex)
          .toArray()[0]
        if (row) {
          const bytes = isUint8Array(row.data) ? row.data : new Uint8Array(row.data)
          if (bytes.byteLength > 0) controller.enqueue(bytes)
        }
      },
    })

    const port = container.getTcpPort(INTERNAL_AGENT_PORT)
    const importInit: RequestInit & { readonly duplex: "half" } = {
      method: "POST",
      headers: this.daemonHeaders("application/gzip"),
      body: bodyStream,
      // Required by Fetch when passing a ReadableStream body.
      duplex: "half",
    }
    const importRes = await port.fetch(new Request("http://sandbox.internal/archive/import", importInit))
    if (!importRes.ok) {
      throw new Error(`Failed to restore workspace archive (${importRes.status}).`)
    }
  }

  private runtime(): SandboxRuntime {
    const postDaemon = async (path: string, body: DaemonRequestBody): Promise<Response> => {
      const container = await this.ensureRunning()
      const response = await container.getTcpPort(INTERNAL_AGENT_PORT).fetch(
        new Request(`http://sandbox.internal${path}`, {
          method: "POST",
          headers: this.daemonHeaders(),
          body: JSON.stringify(body),
        }),
      )
      if (!response.ok) throw new Error(`Sandbox daemon request failed with status ${response.status}.`)
      return response
    }

    /** Passes a request on to the daemon. One that must not start a sleeping sandbox is told that it sleeps. */
    const askDaemon = async (request: Request, path: string) => {
      const wake = request.headers.get(AgentSandbox.WAKE_HEADER) !== "0"
      if (!wake && (this.suspending || !this.ctx.container?.running)) {
        return Response.json(
          { asleep: true, message: "The channel's sandbox is asleep." },
          { status: 200, headers: { [AgentSandbox.ASLEEP_HEADER]: "1" } },
        )
      }
      const container = await this.ensureRunning()
      const headers = new Headers(request.headers)
      for (const [name, value] of Object.entries(this.daemonHeaders())) headers.set(name, value)
      return container.getTcpPort(INTERNAL_AGENT_PORT).fetch(
        new Request(`http://sandbox.internal${path}`, {
          method: request.method,
          headers,
          body: request.body,
          signal: request.signal,
        }),
      )
    }

    return {
      ensure: async (directory, defaultArtifactsRepo) => {
        const wasRunning = Boolean(this.ctx.container?.running)
        let directoryChanged = false
        if (directory && !this.getMeta("directory")) {
          // Sandboxes that hold files from before channels had their own directory keep working in the root.
          const used = this.getMeta("active_generation") || this.getMeta("cloned_repo")
          this.setMeta("directory", used ? WORKSPACE : directory)
          directoryChanged = true
        }
        if (defaultArtifactsRepo) {
          const current = this.gitConfig()
          if (
            !current.artifactsRepo &&
            (!current.repo || (current.installations.length === 0 && !current.repositories?.length))
          ) {
            this.setMeta("git_config", JSON.stringify({ ...current, artifactsRepo: defaultArtifactsRepo }))
          }
        }
        const container = await this.ensureRunning()
        if (wasRunning && this.getMeta("restore_complete") === "1") {
          if (directoryChanged) await this.makeDirectory(container)
          const current = this.gitConfig()
          if (!this.getMeta("cloned_repo") && (current.artifactsRepo || current.repo)) {
            await this.waitForClone(container)
          }
        }
      },
      exec: async (input) => decodeExecResult(await (await postDaemon("/exec", input)).json()),
      attachExec: async () => {
        const container = await this.ensureRunning()
        const response = await container.getTcpPort(INTERNAL_AGENT_PORT).fetch(
          new Request("http://sandbox.internal/exec/attach", {
            headers: { ...this.daemonHeaders(), upgrade: "websocket", connection: "upgrade" },
          }),
        )
        if (!response.webSocket) throw new Error(`Sandbox daemon refused a command with status ${response.status}.`)
        return bridgeWebSocket(response.webSocket)
      },
      panel: async (request, path) => {
        const response = await askDaemon(request, `/panel${path}`)
        if (response.webSocket) return bridgeWebSocket(response.webSocket)
        const empty = response.headers.get("x-bwf-empty-status")
        if (!empty) return response
        await response.body?.cancel()
        return new Response(null, { status: Number(empty) })
      },
      channel: (request, path) => {
        const directed = new Request(request)
        directed.headers.set("x-bwf-directory", this.directory())
        return askDaemon(directed, `/channel${path}`)
      },
      readFile: async (path, range) => {
        const result = decodeFileContent(await (await postDaemon("/fs/read", { path, range })).json())
        return result.contentBase64 === null ? null : result
      },
      statFile: async (path, follow) =>
        decodeStatResult(await (await postDaemon("/fs/stat", { path, follow })).json()).info,
      writeFile: async (path, bytes) => {
        const contentBase64 = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
        await (await postDaemon("/fs/write", { path, contentBase64 })).body?.cancel()
      },
      listDir: async (path) => decodeListResult(await (await postDaemon("/fs/list", { path })).json()).entries,
      remove: async (path) => {
        await (await postDaemon("/fs/remove", { path })).body?.cancel()
      },
      mkdir: async (path) => {
        await (await postDaemon("/fs/mkdir", { path })).body?.cancel()
      },
      suspend: async () => {
        if (this.suspending) return this.suspending
        const run = (async () => {
          const container = this.ctx.container
          if (!container?.running) {
            if (this.getMeta("clean_suspend") === "0") {
              // Record the unexpected container stop durably and mark suspended so idle suspension does not loop forever.
              this.setMeta("container_lost", String(Date.now()))
              this.setMeta("clean_suspend", "1")
            }
            return
          }
          if (this.starting) await this.starting
          // A snapshot taken mid-clone would bring back a half-cloned repository after the next start.
          if (this.cloning) await this.cloning
          await this.checkpointWipToArtifacts(container).catch((error: unknown) =>
            console.error(`Artifacts WIP checkpoint failed: ${String(error)}`),
          )
          await this.snapshotWorkspace(container)
          await (container.stop ? container.stop() : container.destroy())
          this.setMeta("clean_suspend", "1")
        })()
        const tracked = run.finally(() => {
          if (this.suspending === tracked) this.suspending = undefined
        })
        this.suspending = tracked
        return tracked
      },
      destroy: async () => {
        // Killing the container first makes a start, clone or snapshot in flight fail now instead of
        // holding the delete until it is done.
        if (this.ctx.container?.running) await this.ctx.container.destroy()
        if (this.starting) await this.starting.catch(() => undefined)
        if (this.suspending) await this.suspending.catch(() => undefined)
        if (this.cloning) await this.cloning
        if (this.ctx.container?.running) await this.ctx.container.destroy()
        const forkName = this.getMeta("artifacts_fork")
        if (forkName && this.env.ARTIFACTS) {
          await Artifacts.deleteFork(this.env.ARTIFACTS, forkName).catch(() => undefined)
        }
        const clearStorage = () => {
          this.ctx.storage?.sql?.exec(`DELETE FROM sandbox_archive_blob`)
          this.ctx.storage?.sql?.exec(`DELETE FROM sandbox_meta`)
        }
        if (this.ctx.storage?.transactionSync) {
          this.ctx.storage.transactionSync(clearStorage)
        } else {
          clearStorage()
        }
        this.cachedDaemonSecret = undefined
      },
      configureGit: async (config) => {
        this.setMeta("git_config", JSON.stringify(config))
        const container = this.ctx.container
        // A sleeping sandbox picks the config up when it next starts.
        if (this.starting || this.suspending || !container?.running || this.getMeta("restore_complete") !== "1") return
        await this.routeGitHub(container)
        await this.cloneRepo(container)
      },
      configureSecrets: async (config) => {
        this.setMeta("secret_config", JSON.stringify(config))
        const container = this.ctx.container
        if (this.starting || this.suspending || !container?.running || this.getMeta("restore_complete") !== "1") return
        await this.routeSecrets(container)
      },
      proxySecret: async (secretID, upstreamPath, request) =>
        handleBaseUrlReverseProxy(request, secretID, upstreamPath, { bindings: this.secretConfig().bindings }),
      preview: () => ({
        running: this.ctx.container?.running ?? false,
        previewPort: this.previewPort,
        forwardHttp: async (port, request) => {
          const container = this.ctx.container
          if (!container?.running) {
            return new Response(JSON.stringify(new BwfError.ServiceUnavailableError({ message: "Sandbox offline." })), {
              status: 503,
              headers: { "content-type": "application/json" },
            })
          }
          const response = await container.getTcpPort(port).fetch(request)
          if (response.webSocket) {
            return bridgeWebSocket(response.webSocket, { protocol: response.headers.get("sec-websocket-protocol") })
          }
          return response
        },
      }),
    }
  }

  async fetch(request: Request): Promise<Response> {
    const previous = this.activeTrace
    const trace = Telemetry.extractTraceHeaders(request.headers, true)
    this.activeTrace = trace
    const parsed = Telemetry.parseTraceparent(trace?.traceparent)
    if (parsed) {
      this.setMeta("last_trace_id", parsed.traceId)
    }
    try {
      return await handleSandboxRequest(this.runtime(), request)
    } finally {
      this.activeTrace = previous
    }
  }
}

export default {
  fetch(): Response {
    return new Response(JSON.stringify({ service: "bwf-app-sandbox", ok: true }), {
      headers: { "content-type": "application/json" },
    })
  },
}
