import { Artifacts } from "@bwf/core/changes/artifacts"
import { bridgeWebSocket } from "@bwf/core/sandbox/websocket"
import { BwfError } from "@bwf/schema/error"
import { Telemetry } from "@bwf/schema/telemetry"
import { Option, Schema } from "effect"
import { decryptAuthBlob, encryptAuthBlob } from "./crypto.js"
import { handleAgentCliRunnerRequest } from "./handler.js"
import type {
  AgentCliRunnerRuntime,
  AgentCliRunnerTarget,
  CliLoginResult,
  CliStreamInput,
  TunnelOwner,
} from "./handler.js"
import { CliProfileID } from "./profiles.js"
import { CliTunnel } from "./tunnel.js"
import type { TunnelSocket } from "./tunnel.js"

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
}

type SqlCellValue = ArrayBuffer | Uint8Array | string | number | null

interface SqlLike {
  exec<Row extends Record<string, SqlCellValue> = Record<string, SqlCellValue>>(
    query: string,
    ...bindings: ReadonlyArray<SqlCellValue>
  ): { readonly toArray: () => Array<Row> }
}

interface AgentCliRunnerDurableObjectContext {
  readonly container?: ContainerHandle
  readonly id: { readonly name?: string; toString(): string }
  readonly storage?: {
    readonly sql?: SqlLike
    readonly transactionSync?: <T>(fn: () => T) => T
  }
  waitUntil?(promise: Promise<unknown>): void
}

export interface AgentCliRunnerEnv {
  readonly CLI_AUTH_ENCRYPTION_KEY?: string
  readonly AGENT_CLI_RUNNER_BYO_URL?: string
  readonly AGENT_CLI_RUNNER_BYO_TOKEN?: string
  readonly ARTIFACTS?: Artifacts.ArtifactsNamespace
}

interface StoredByoRunner {
  readonly url: string
  readonly tokenEnc?: string
}

const StoredByoRunnerSchema = Schema.Struct({
  url: Schema.String,
  tokenEnc: Schema.optional(Schema.String),
})

const AuthExportSchema = Schema.Struct({
  archiveBase64: Schema.optional(Schema.String),
  unchanged: Schema.optional(Schema.Boolean),
  fingerprint: Schema.optional(Schema.String),
})

const CliProfileStatusSchema = Schema.Struct({
  id: CliProfileID,
  label: Schema.String,
  installed: Schema.Boolean,
  authenticated: Schema.Boolean,
  probeStatus: Schema.optional(Schema.Literals(["ok", "timeout", "error"])),
  probeMs: Schema.optional(Schema.Number),
  owner: Schema.optional(Schema.String),
})

const StatusResponseSchema = Schema.Struct({
  profiles: Schema.Array(CliProfileStatusSchema),
})

const ModelsResponseSchema = Schema.Struct({
  models: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
      }),
    ),
  ),
})

const LoginResultSchema = Schema.Struct({
  status: Schema.Literals(["pending", "authenticated", "failed"]),
  url: Schema.optional(Schema.String),
  accountLabel: Schema.optional(Schema.String),
  output: Schema.String,
})

const AgentCliRunnerErrorPayload = Schema.TaggedStruct("Bwf.AgentCliRunnerError", { message: Schema.String })
const NotFoundErrorPayload = Schema.TaggedStruct("Bwf.NotFoundError", { message: Schema.String })

const decodeByoPool = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredByoRunnerSchema)))
const decodeAuthExport = Schema.decodeUnknownOption(AuthExportSchema)
const decodeStatusResponse = Schema.decodeUnknownOption(StatusResponseSchema)
const decodeModelsResponse = Schema.decodeUnknownOption(ModelsResponseSchema)
const decodeLoginResult = Schema.decodeUnknownOption(LoginResultSchema)

async function readLoginResult(res: Response, profile: CliProfileID): Promise<CliLoginResult> {
  const parsed = decodeLoginResult(await res.json())
  if (Option.isNone(parsed)) {
    throw new Error(`Invalid ${profile} login response.`)
  }
  return parsed.value
}

const INTERNAL_DAEMON_PORT = 4100
const DAEMON_READY_ATTEMPTS = 80
const DAEMON_READY_BASE_MS = 100
const CONTAINER_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000
const BYO_HEALTH_TIMEOUT_MS = 1500

function buildQuery(params: Readonly<Record<string, string | undefined>>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value)
  }
  const encoded = search.toString()
  return encoded.length > 0 ? `?${encoded}` : ""
}

function decodeBase64(input: string): Uint8Array {
  const binary = atob(input)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
}

export class AgentCliRunnerDO {
  readonly ctx: AgentCliRunnerDurableObjectContext
  readonly env: AgentCliRunnerEnv
  private starting: Promise<ContainerHandle> | undefined
  private cachedDaemonSecret: string | undefined
  private activeTrace: Telemetry.TraceHeaders | undefined
  /** Per-account lock serializing auth-file snapshot/restore/refresh I/O. */
  private readonly accountLocks = new Map<string, Promise<void>>()
  /** Account IDs already hydrated into the currently running container instance. */
  private readonly hydratedAccounts = new Set<string>()
  /** Last exported auth-file mtime/size fingerprint per account to skip redundant tar exports. */
  private readonly lastAuthFingerprint = new Map<string, string>()
  /** Live outbound WebSocket reverse-tunnel pool keyed by userID for connected BWF desktop apps. */
  private readonly tunnel = new CliTunnel({
    onEgressReady: () => {
      const container = this.ctx.container
      if (container?.running) {
        void this.ensureEgressBridge(container).catch(() => {})
      }
    },
  })
  private connectingEgressBridge: Promise<void> | undefined

  constructor(ctx: AgentCliRunnerDurableObjectContext, env: AgentCliRunnerEnv = {}) {
    this.ctx = ctx
    this.env = env
    const sql = ctx.storage?.sql
    if (sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cli_auth_blob (
          id TEXT PRIMARY KEY,
          data BLOB NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
      sql.exec(`
        CREATE TABLE IF NOT EXISTS agent_cli_runner_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `)
    }
    if (ctx.container?.running) {
      ctx.container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
    }
  }

  /** Acquires an exclusive auth-file I/O lease for `accountID` and returns a release callback. */
  private async acquireAccountLock(accountID: string): Promise<() => void> {
    const prev = this.accountLocks.get(accountID) ?? Promise.resolve()
    const next = Promise.withResolvers<void>()
    const tail = prev.then(() => next.promise)
    this.accountLocks.set(accountID, tail)
    await prev
    let released = false
    return () => {
      if (released) return
      released = true
      next.resolve()
      if (this.accountLocks.get(accountID) === tail) {
        this.accountLocks.delete(accountID)
      }
    }
  }

  private getMeta(key: string): string | undefined {
    return this.ctx.storage?.sql
      ?.exec<{ readonly value: string }>(`SELECT value FROM agent_cli_runner_meta WHERE key = ?`, key)
      .toArray()[0]?.value
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage?.sql?.exec(
      `INSERT INTO agent_cli_runner_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    )
  }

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

  private getEncryptionKey(): string {
    const key = this.env.CLI_AUTH_ENCRYPTION_KEY
    if (key && key.length > 0) return key
    // Never reuse `daemon_secret` (which enters the container env) as the SQLite encryption key.
    const stored = this.getMeta("auth_encryption_key")
    if (stored && stored.length > 0) return stored
    const fresh = crypto.randomUUID() + crypto.randomUUID()
    this.setMeta("auth_encryption_key", fresh)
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

  private async waitForDaemon(container: ContainerHandle): Promise<void> {
    const port = container.getTcpPort(INTERNAL_DAEMON_PORT)
    for (let attempt = 0; attempt < DAEMON_READY_ATTEMPTS; attempt++) {
      try {
        const res = await port.fetch(new Request("http://agent-cli-runner.internal/health", { method: "GET" }))
        await res.body?.cancel().catch(() => {})
        if (res.ok) return
      } catch {
        // Container daemon still starting.
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, DAEMON_READY_BASE_MS * Math.min(attempt + 1, 5))
      })
    }
    throw new Error("CLI runner daemon did not become ready after container start.")
  }

  private async ensureAccountHydratedLocked(container: ContainerHandle, accountID: string): Promise<void> {
    if (this.hydratedAccounts.has(accountID)) return
    const row = this.ctx.storage?.sql
      ?.exec<{ readonly data: ArrayBuffer | Uint8Array }>(`SELECT data FROM cli_auth_blob WHERE id = ?`, accountID)
      .toArray()[0]
    if (!row) {
      this.hydratedAccounts.add(accountID)
      return
    }
    const encrypted = ArrayBuffer.isView(row.data) ? row.data : new Uint8Array(row.data)
    if (encrypted.byteLength === 0) {
      this.hydratedAccounts.add(accountID)
      return
    }
    const archive = await decryptAuthBlob(encrypted, this.getEncryptionKey())
    const qs = buildQuery({ account: accountID })
    const res = await container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
      new Request(`http://agent-cli-runner.internal/auth/import${qs}`, {
        method: "POST",
        headers: this.daemonHeaders(),
        body: JSON.stringify({ archiveBase64: encodeBase64(archive) }),
      }),
    )
    await res.body?.cancel().catch(() => {})
    if (!res.ok) {
      throw new Error(`Failed to restore CLI auth archive for ${accountID} (${res.status}).`)
    }
    this.hydratedAccounts.add(accountID)
  }

  private async ensureAccountHydrated(container: ContainerHandle, accountID: string): Promise<void> {
    if (this.hydratedAccounts.has(accountID)) return
    const release = await this.acquireAccountLock(accountID)
    try {
      await this.ensureAccountHydratedLocked(container, accountID)
    } finally {
      release()
    }
  }

  private async snapshotAuthLocked(container: ContainerHandle, accountID = "default"): Promise<void> {
    const since = this.lastAuthFingerprint.get(accountID)
    const qs = buildQuery({ account: accountID, since })
    const res = await container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
      new Request(`http://agent-cli-runner.internal/auth/export${qs}`, {
        method: "GET",
        headers: this.daemonHeaders(),
      }),
    )
    if (!res.ok) {
      throw new Error(`Failed to export CLI auth archive (${res.status}).`)
    }
    const parsed = decodeAuthExport(await res.json())
    if (Option.isNone(parsed)) return
    if (parsed.value.unchanged) {
      this.hydratedAccounts.add(accountID)
      return
    }
    if (parsed.value.fingerprint !== undefined) {
      this.lastAuthFingerprint.set(accountID, parsed.value.fingerprint)
    }
    if (!parsed.value.archiveBase64) return
    const archive = decodeBase64(parsed.value.archiveBase64)
    if (archive.byteLength === 0) return
    const encrypted = await encryptAuthBlob(archive, this.getEncryptionKey())
    this.ctx.storage?.sql?.exec(
      `INSERT INTO cli_auth_blob (id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      accountID,
      encrypted,
      Date.now(),
    )
    this.hydratedAccounts.add(accountID)
  }

  private async snapshotAuthFrom(container: ContainerHandle, accountID = "default"): Promise<void> {
    const release = await this.acquireAccountLock(accountID)
    try {
      await this.snapshotAuthLocked(container, accountID)
    } finally {
      release()
    }
  }

  private ensureRunning(): Promise<ContainerHandle> {
    if (this.starting) return this.starting
    const container = this.ctx.container
    if (!container) {
      return Promise.reject(new Error("Cloudflare Container binding is unavailable on AgentCliRunnerDO."))
    }
    if (container.running) {
      container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
      return Promise.resolve(container)
    }
    const pending = (async () => {
      this.hydratedAccounts.clear()
      container.start({
        enableInternet: true,
        env: {
          BWF_DAEMON_SECRET: this.getOrCreateDaemonSecret(),
        },
      })
      container.setInactivityTimeout?.(CONTAINER_INACTIVITY_TIMEOUT_MS)
      await this.waitForDaemon(container)
      return container
    })()
    const tracked = pending.finally(() => {
      if (this.starting === tracked) this.starting = undefined
    })
    this.starting = tracked
    return tracked
  }

  private readByoPool(): Array<StoredByoRunner> {
    const rawPool = this.getMeta("byo_pool")
    if (rawPool) {
      const parsed = decodeByoPool(rawPool)
      if (Option.isSome(parsed)) return [...parsed.value]
    }
    const legacyUrl = (this.getMeta("byo_url") ?? this.env.AGENT_CLI_RUNNER_BYO_URL ?? "").trim().replace(/\/+$/u, "")
    if (!legacyUrl) return []
    const tokenEnc = this.getMeta("byo_token_enc") || undefined
    return [tokenEnc ? { url: legacyUrl, tokenEnc } : { url: legacyUrl }]
  }

  private writeByoPool(pool: ReadonlyArray<StoredByoRunner>): void {
    this.setMeta("byo_pool", JSON.stringify(pool))
    this.setMeta("byo_url", pool[0]?.url ?? "")
    this.setMeta("byo_token_enc", pool[0]?.tokenEnc ?? "")
  }

  private async resolveLiveByo(): Promise<{ readonly url: string; readonly token?: string } | undefined> {
    const pool = this.readByoPool()
    if (pool.length === 0) return undefined
    for (let i = 0; i < pool.length; i++) {
      const candidate = pool[i]
      const probe = await fetch(`${candidate.url}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(BYO_HEALTH_TIMEOUT_MS),
      }).catch(() => undefined)
      await probe?.body?.cancel().catch(() => {})
      if (!probe?.ok) continue
      if (i > 0) {
        const reordered = [candidate, ...pool.slice(0, i), ...pool.slice(i + 1)]
        this.writeByoPool(reordered)
      }
      if (candidate.tokenEnc) {
        const decrypted = await decryptAuthBlob(decodeBase64(candidate.tokenEnc), this.getEncryptionKey()).catch(
          () => undefined,
        )
        const token = decrypted ? new TextDecoder().decode(decrypted) : undefined
        return token ? { url: candidate.url, token } : { url: candidate.url }
      }
      const envToken = this.env.AGENT_CLI_RUNNER_BYO_TOKEN
      return envToken ? { url: candidate.url, token: envToken } : { url: candidate.url }
    }
    return undefined
  }

  private async ensureEgressBridge(container: ContainerHandle, preferredUserID?: string): Promise<void> {
    if (!this.tunnel.hasEgress() || this.tunnel.hasActiveEgressBridge()) return
    if (this.connectingEgressBridge) return this.connectingEgressBridge
    const pending = (async () => {
      const res = await container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
        new Request("http://agent-cli-runner.internal/egress/bridge", {
          headers: {
            upgrade: "websocket",
            "x-bwf-daemon-secret": this.getOrCreateDaemonSecret(),
          },
        }),
      )
      const rawWs = res.webSocket
      if (!rawWs) return
      const bridgeSocket: TunnelSocket = {
        get readyState() {
          return rawWs.readyState
        },
        send: (data) => rawWs.send(data),
        close: (code, reason) => rawWs.close(code, reason),
        addEventListener: (type, listener) => {
          rawWs.addEventListener(type, listener)
        },
        accept: () => rawWs.accept(),
      }
      this.tunnel.attachEgressBridge(bridgeSocket, preferredUserID)
    })()
    const tracked = pending.finally(() => {
      if (this.connectingEgressBridge === tracked) this.connectingEgressBridge = undefined
    })
    this.connectingEgressBridge = tracked
    return tracked
  }

  private async fetchTarget(
    path: string,
    init: {
      readonly method: string
      readonly contentType?: string
      readonly body?: string
      readonly signal?: AbortSignal
      readonly userID?: string
      readonly profile?: CliProfileID
      readonly target?: AgentCliRunnerTarget
      readonly accountID?: string
      readonly accountLockHeld?: boolean
    },
  ): Promise<{ readonly response: Response; readonly container?: ContainerHandle }> {
    const target = init.target ?? "auto"
    if (target === "local") {
      const strictUser = Boolean(init.userID?.trim())
      if (!this.tunnel.hasCliExec(strictUser ? init.userID : undefined)) {
        return {
          response: new Response(
            JSON.stringify(
              new BwfError.ServiceUnavailableError({
                message: strictUser
                  ? "Your BWF desktop app's local CLI proxy is not connected for this space."
                  : "No local desktop CLI tunnel is connected for this space.",
              }),
            ),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
        }
      }
      const response = await this.tunnel.fetch(path, {
        method: init.method,
        body: init.body,
        signal: init.signal,
        userID: init.userID,
        strictUser,
        profile: init.profile,
      })
      return { response }
    }
    if (target === "auto" && this.tunnel.hasCliExec()) {
      try {
        const response = await this.tunnel.fetch(path, {
          method: init.method,
          body: init.body,
          signal: init.signal,
          userID: init.userID,
          profile: init.profile,
          traceparent: this.activeTrace?.traceparent,
          baggage: this.activeTrace?.baggage,
        })
        if (response.status !== 503) {
          return { response }
        }
        await response.body?.cancel().catch(() => {})
        // No connected desktop tunnel has this CLI available; fall through to BYO HTTP pool or container.
      } catch (error) {
        if (init.signal?.aborted) throw error
        // Desktop tunnel dropped mid-dispatch; fall through to BYO HTTP pool or container.
      }
    }
    if (target !== "container") {
      const byo = await this.resolveLiveByo()
      if (byo) {
        const headers: Record<string, string> = Telemetry.mergeTraceHeaders(
          {
            "content-type": init.contentType ?? "application/json",
          },
          this.activeTrace,
        )
        if (byo.token) {
          headers["x-bwf-daemon-secret"] = byo.token
          headers.authorization = `Bearer ${byo.token}`
        }
        const response = await fetch(`${byo.url}${path}`, {
          method: init.method,
          headers,
          body: init.body,
          signal: init.signal,
        })
        return { response }
      }
    }
    const container = await this.ensureRunning()
    await this.ensureEgressBridge(container, init.userID).catch(() => {})
    const targetAccount = init.accountID ?? "default"
    if (init.accountLockHeld) {
      await this.ensureAccountHydratedLocked(container, targetAccount)
    } else {
      await this.ensureAccountHydrated(container, targetAccount)
    }
    const response = await container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
      new Request(`http://agent-cli-runner.internal${path}`, {
        method: init.method,
        headers: this.daemonHeaders(init.contentType),
        body: init.body,
      }),
    )
    return { response, container }
  }

  private runtime(): AgentCliRunnerRuntime {
    return {
      getByo: async () => {
        const pool = this.readByoPool()
        const tunnelConnected = this.tunnel.isConnected()
        return {
          enabled: tunnelConnected || pool.length > 0,
          url: pool[0]?.url ?? null,
          runners: pool.map((entry) => entry.url),
          tunnelConnected,
        }
      },
      setByo: async (url: string | null, token?: string) => {
        const normalized = url ? url.trim().replace(/\/+$/u, "") : ""
        if (!normalized) {
          this.writeByoPool([])
          return { enabled: false, url: null, runners: [] }
        }
        const parsed = new URL(normalized)
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("BYO runner URL must use http:// or https://.")
        }
        const tokenEnc =
          token && token.length > 0
            ? encodeBase64(await encryptAuthBlob(new TextEncoder().encode(token), this.getEncryptionKey()))
            : undefined
        const existing = this.readByoPool().filter((entry) => entry.url !== normalized)
        const runner: StoredByoRunner = tokenEnc ? { url: normalized, tokenEnc } : { url: normalized }
        const nextPool: Array<StoredByoRunner> = [runner, ...existing]
        this.writeByoPool(nextPool)
        return {
          enabled: true,
          url: nextPool[0]?.url ?? null,
          runners: nextPool.map((entry) => entry.url),
        }
      },
      status: async (userID?: string, target: AgentCliRunnerTarget = "auto", accountID?: string) => {
        if (target === "auto" && this.tunnel.hasCliExec()) {
          const merged = await this.tunnel.mergedStatus(userID)
          if (merged && merged.length > 0) return merged
        }
        const qs = buildQuery({ account: accountID })
        const { response: res } = await this.fetchTarget(`/status${qs}`, {
          method: "GET",
          userID,
          target,
          accountID,
        })
        if (!res.ok) throw new Error(`CLI runner status failed (${res.status}).`)
        const parsed = decodeStatusResponse(await res.json())
        if (Option.isNone(parsed)) throw new Error("CLI runner status returned an invalid payload.")
        const data = parsed.value
        const parsedTrace = Telemetry.parseTraceparent(this.activeTrace?.traceparent)
        for (const profile of data.profiles) {
          if (profile.probeStatus && profile.probeStatus !== "ok") {
            console.warn(
              JSON.stringify({
                _time: new Date().toISOString(),
                event_name: "agent.provider.status",
                domain: "agent",
                signal_kind: "event",
                sensitivity: "technical",
                severity: "warn",
                outcome: profile.probeStatus === "timeout" ? "timeout" : "error",
                error_code: `cli_auth_probe_${profile.probeStatus}`,
                trace_id: parsedTrace?.traceId,
                duration_ms: profile.probeMs,
                attrs: {
                  provider: profile.id,
                  state: "degraded",
                  target: target === "local" ? "local" : "cloud",
                  reason: profile.probeStatus,
                  probe_status: profile.probeStatus,
                  probe_ms: profile.probeMs,
                },
              }),
            )
          }
        }
        return data.profiles
      },
      listModels: async (
        profile: CliProfileID,
        accountID?: string,
        target: AgentCliRunnerTarget = "auto",
        userID?: string,
      ) => {
        const qs = buildQuery({ account: accountID })
        const { response: res } = await this.fetchTarget(`/cli/${profile}/models${qs}`, {
          method: "GET",
          profile,
          target,
          userID,
          accountID,
        })
        if (!res.ok) return []
        const parsed = decodeModelsResponse(await res.json())
        return Option.isSome(parsed) ? (parsed.value.models ?? []) : []
      },
      streamPrompt: async (profile: CliProfileID, input: CliStreamInput, request: Request) => {
        const targetAccount = input.accountID ?? "default"
        let gitRemote: string | undefined
        let gitAuthHeader: string | undefined
        const artifacts = this.env.ARTIFACTS
        const artifactsRepo = input.artifactsRepo
        if (artifactsRepo && artifacts) {
          try {
            const repoHandle = await Artifacts.withRetry(() => artifacts.get(artifactsRepo))
            try {
              const info = await Artifacts.withRetry(() => repoHandle.info())
              const minted = await Artifacts.withRetry(() => repoHandle.createToken("read", 600))
              const password = Artifacts.basicAuthPassword(minted.plaintext)
              gitRemote = info.remote
              gitAuthHeader = `Basic ${btoa(`x-access-token:${password}`)}`
            } finally {
              Artifacts.disposeHandle(repoHandle)
            }
          } catch (error) {
            console.error(`Failed to resolve Artifacts repo ${input.artifactsRepo} for CLI runner: ${String(error)}`)
          }
        }
        const fetched = await this.fetchTarget(`/cli/${profile}/stream`, {
          method: "POST",
          body: JSON.stringify({
            content: input.content,
            model: input.model || undefined,
            accountID: input.accountID || undefined,
            systemPrompt: input.systemPrompt || undefined,
            tools: input.tools && input.tools.length > 0 ? input.tools : undefined,
            cwd: input.cwd || undefined,
            gitRemote,
            gitAuthHeader,
          }),
          signal: request.signal,
          userID: input.userID,
          profile,
          target: input.target ?? "auto",
          accountID: targetAccount,
        })
        const response = fetched.response
        const container = fetched.container
        if (!response.ok || !response.body || !container) {
          return response
        }
        const activeContainer = container
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
        const streamDone = response.body
          .pipeTo(writable)
          .catch(() => {})
          .finally(() => {
            if (this.ctx.container?.running) {
              const snap = this.snapshotAuthFrom(activeContainer, targetAccount).catch(() => {})
              this.ctx.waitUntil?.(snap)
            }
          })
        this.ctx.waitUntil?.(streamDone)
        return new Response(readable, { status: response.status, headers: response.headers })
      },
      attachPty: async (profile: CliProfileID, mode: "login" | "interactive", accountID?: string) => {
        const targetAccount = accountID ?? "default"
        const qs = buildQuery({ account: accountID })
        const container = await this.ensureRunning()
        await this.ensureEgressBridge(container).catch(() => {})
        await this.ensureAccountHydrated(container, targetAccount)
        const upstream = await container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
          new Request(`http://agent-cli-runner.internal/cli/${profile}/${mode}${qs}`, {
            headers: {
              upgrade: "websocket",
              "x-bwf-daemon-secret": this.getOrCreateDaemonSecret(),
            },
          }),
        )
        if (!upstream.webSocket) return upstream
        if (mode === "login") {
          upstream.webSocket.addEventListener("close", () => {
            if (this.ctx.container?.running) {
              void this.snapshotAuthFrom(this.ctx.container, targetAccount).catch(() => {})
            }
          })
        }
        return bridgeWebSocket(upstream.webSocket)
      },
      attachTunnel: async (owner?: TunnelOwner) => {
        const pair = new WebSocketPair()
        const client = pair[0]
        const rawServer = pair[1]
        const server: TunnelSocket = {
          get readyState() {
            return rawServer.readyState
          },
          send: (data) => rawServer.send(data),
          close: (code, reason) => rawServer.close(code, reason),
          addEventListener: (type, listener) => {
            rawServer.addEventListener(type, listener)
          },
          accept: () => rawServer.accept(),
        }
        this.tunnel.attach(server, owner)
        return new Response(null, { status: 101, webSocket: client })
      },
      startLogin: async (
        profile: CliProfileID,
        accountID?: string,
        target: AgentCliRunnerTarget = "auto",
        userID?: string,
      ) => {
        const qs = buildQuery({ account: accountID })
        const { response: res, container } = await this.fetchTarget(`/cli/${profile}/login/start${qs}`, {
          method: "POST",
          profile,
          target,
          userID,
          accountID,
        })
        if (!res.ok) throw new Error(`Failed to start ${profile} login (${res.status}).`)
        const result = await readLoginResult(res, profile)
        if (result.status === "authenticated" && container) {
          await this.snapshotAuthFrom(container, accountID ?? "default")
        }
        return result
      },
      submitLoginInput: async (
        profile: CliProfileID,
        text: string,
        accountID?: string,
        target: AgentCliRunnerTarget = "auto",
        userID?: string,
      ) => {
        const qs = buildQuery({ account: accountID })
        const { response: res, container } = await this.fetchTarget(`/cli/${profile}/login/input${qs}`, {
          method: "POST",
          body: JSON.stringify({ text }),
          profile,
          target,
          userID,
          accountID,
        })
        if (!res.ok) throw new Error(`Failed to submit ${profile} login input (${res.status}).`)
        const result = await readLoginResult(res, profile)
        if (result.status === "authenticated" && container) {
          await this.snapshotAuthFrom(container, accountID ?? "default")
        }
        return result
      },
      pollLogin: async (
        profile: CliProfileID,
        accountID?: string,
        target: AgentCliRunnerTarget = "auto",
        userID?: string,
      ) => {
        const qs = buildQuery({ account: accountID })
        const { response: res, container } = await this.fetchTarget(`/cli/${profile}/login/poll${qs}`, {
          method: "GET",
          profile,
          target,
          userID,
          accountID,
        })
        if (!res.ok) throw new Error(`Failed to poll ${profile} login (${res.status}).`)
        const result = await readLoginResult(res, profile)
        if (result.status === "authenticated" && container) {
          await this.snapshotAuthFrom(container, accountID ?? "default")
        }
        return result
      },
      snapshotAuth: async (accountID?: string) => {
        if (!this.ctx.container?.running) return
        await this.snapshotAuthFrom(this.ctx.container, accountID ?? "default")
      },
      logout: async (profile?: CliProfileID, accountID?: string) => {
        if (accountID && accountID !== "default") {
          this.ctx.storage?.sql?.exec(`DELETE FROM cli_auth_blob WHERE id = ?`, accountID)
          this.hydratedAccounts.delete(accountID)
          if (profile && this.ctx.container?.running) {
            const qs = buildQuery({ account: accountID })
            const res = await this.ctx.container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
              new Request(`http://agent-cli-runner.internal/auth/clear/${profile}${qs}`, {
                method: "POST",
                headers: this.daemonHeaders(),
              }),
            )
            await res.body?.cancel().catch(() => {})
          }
          return
        }
        if (profile && this.ctx.container?.running) {
          const res = await this.ctx.container.getTcpPort(INTERNAL_DAEMON_PORT).fetch(
            new Request(`http://agent-cli-runner.internal/auth/clear/${profile}`, {
              method: "POST",
              headers: this.daemonHeaders(),
            }),
          )
          await res.body?.cancel().catch(() => {})
          await this.snapshotAuthFrom(this.ctx.container, "default")
          return
        }
        this.ctx.storage?.sql?.exec(`DELETE FROM cli_auth_blob`)
        this.hydratedAccounts.clear()
        if (this.ctx.container?.running) {
          await this.ctx.container.destroy()
        }
      },
      suspend: async () => {
        const container = this.ctx.container
        if (!container?.running) return
        for (const accountID of Array.from(this.hydratedAccounts)) {
          await this.snapshotAuthFrom(container, accountID).catch(() => {})
        }
        this.hydratedAccounts.clear()
        if (container.stop) {
          await container.stop()
          return
        }
        await container.destroy()
      },
      destroy: async () => {
        this.hydratedAccounts.clear()
        if (!this.ctx.container) return
        await this.ctx.container.destroy()
      },
    }
  }

  async fetch(request: Request): Promise<Response> {
    const previous = this.activeTrace
    this.activeTrace = Telemetry.extractTraceHeaders(request.headers, true)
    try {
      return await handleAgentCliRunnerRequest(this.runtime(), request)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return new Response(JSON.stringify(AgentCliRunnerErrorPayload.make({ message })), {
        status: 502,
        headers: { "content-type": "application/json" },
      })
    } finally {
      this.activeTrace = previous
    }
  }
}

export default {
  fetch(): Response {
    return new Response(
      JSON.stringify(
        NotFoundErrorPayload.make({
          message: "AgentCliRunnerDO is an internal Durable Object service.",
        }),
      ),
      { status: 404, headers: { "content-type": "application/json" } },
    )
  },
}
