import { timingSafeEqual } from "node:crypto"
import { access, mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import path from "node:path"
import { ContainerEgressProxy } from "./egress-proxy.js"

// Never let a stray background rejection crash the container daemon mid-stream.
process.on("unhandledRejection", (reason) => {
  console.error("bwf-agent-cli-runner unhandledRejection:", reason)
})
process.on("uncaughtException", (error) => {
  console.error("bwf-agent-cli-runner uncaughtException:", error)
})

type ProfileID = "claude" | "codex" | "agy"

interface ProfileSpec {
  readonly id: ProfileID
  readonly label: string
  readonly binary: string
  readonly loginArgv: ReadonlyArray<string>
  readonly interactiveArgv: ReadonlyArray<string>
  readonly authPaths: ReadonlyArray<string>
}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function decodeBase64Url(encoded: string): string {
  const base64 = encoded.replaceAll("-", "+").replaceAll("_", "/")
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=")
  return new TextDecoder().decode(decodeBase64(padded))
}

interface CliToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: JsonObject
}

const PROFILES: Readonly<Record<ProfileID, ProfileSpec>> = {
  claude: {
    id: "claude",
    label: "Claude Code (Sub)",
    binary: "claude",
    loginArgv: ["claude", "auth", "login"],
    interactiveArgv: ["claude"],
    authPaths: [".claude", ".claude.json"],
  },
  codex: {
    id: "codex",
    label: "Codex (Sub)",
    binary: "codex",
    loginArgv: ["codex", "login", "--device-auth"],
    interactiveArgv: ["codex"],
    authPaths: [".codex"],
  },
  agy: {
    id: "agy",
    label: "Antigravity (Sub)",
    binary: "agy",
    loginArgv: ["agy", "login", "--no-browser"],
    interactiveArgv: ["agy"],
    authPaths: [".gemini", ".config/antigravity"],
  },
}

const PORT = Number.parseInt(process.env.BWF_AGENT_CLI_RUNNER_PORT ?? "4100", 10) || 4100
const HOME_DIR = process.env.BWF_AGENT_CLI_RUNNER_HOME ?? process.env.HOME ?? "/home/bwf"
const USE_LOCAL_HOME = process.env.BWF_AGENT_CLI_RUNNER_USE_LOCAL_HOME === "1"
const WORKDIR = process.env.BWF_AGENT_CLI_RUNNER_WORKDIR ?? process.cwd()
const DAEMON_SECRET = process.env.BWF_DAEMON_SECRET?.trim() ?? ""
if (!DAEMON_SECRET) {
  throw new Error("BWF_DAEMON_SECRET is required to start the agent-cli-runner daemon.")
}
const RING_BUFFER_MAX_BYTES = 256 * 1024

interface PtyRoom {
  readonly key: string
  readonly clients: Set<Bun.ServerWebSocket<WsClientData>>
  readonly proc: Bun.Subprocess
  readonly terminal: Bun.Terminal
  readonly chunks: Array<Uint8Array>
  bufferedBytes: number
}

type WsClientData =
  | {
      readonly kind: "pty"
      readonly profile: ProfileID
      readonly mode: "login" | "interactive"
      readonly accountID: string
      room?: PtyRoom
    }
  | {
      readonly kind: "egress"
    }

const egressProxy = new ContainerEgressProxy()
void egressProxy.listen(0).then((proxyPort) => {
  console.log(`bwf-agent-cli-runner egress proxy listening on 127.0.0.1:${proxyPort}`)
})

interface LoginSession {
  readonly proc: Bun.Subprocess
  readonly terminal: Bun.Terminal
  output: string
  exited: boolean
  exitCode: number | null
  expectedLoopbackPort?: number
  readonly waiters: Set<() => void>
}

const ptyRooms = new Map<string, PtyRoom>()
const loginSessions = new Map<string, LoginSession>()

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*${BEL}`, "gu")
const URL_PATTERN = /https?:\/\/[^\s<>()"']+/u
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/u
const SAFE_ACCOUNT_ID = /^[a-zA-Z0-9_-]{1,64}$/u

function normalizeAccountID(raw?: string | null): string {
  if (!raw || raw === "default") return "default"
  return SAFE_ACCOUNT_ID.test(raw) ? raw : "default"
}

function homeForAccount(accountID: string): string {
  if (USE_LOCAL_HOME || accountID === "default") return HOME_DIR
  return path.join(HOME_DIR, "accounts", accountID)
}

async function ensureHomeDir(accountID: string): Promise<string> {
  const dir = homeForAccount(accountID)
  await mkdir(dir, { recursive: true })
  return dir
}

async function ensureCodexFileStore(homeDir: string): Promise<void> {
  const codexDir = path.join(homeDir, ".codex")
  const configPath = path.join(codexDir, "config.toml")
  await mkdir(codexDir, { recursive: true })
  const existing = await readFile(configPath, "utf8").catch(() => undefined)
  if (existing && /cli_auth_credentials_store\s*=/u.test(existing)) return
  const line = 'cli_auth_credentials_store = "file"\n'
  await Bun.write(configPath, existing ? `${existing.trimEnd()}\n${line}` : line)
}

function extractLoopbackRedirectPort(authUrl: string | undefined): number | undefined {
  if (!authUrl) return undefined
  try {
    const parsed = new URL(authUrl)
    const redirect = parsed.searchParams.get("redirect_uri")
    if (!redirect) return undefined
    const redirectUrl = new URL(redirect)
    if (redirectUrl.hostname !== "127.0.0.1" && redirectUrl.hostname !== "localhost") return undefined
    const port = Number.parseInt(redirectUrl.port, 10)
    return Number.isFinite(port) && port > 0 && port !== PORT ? port : undefined
  } catch {
    return undefined
  }
}

function loginSessionKey(profileID: ProfileID, accountID: string): string {
  return `${profileID}:${accountID}`
}

async function probeClaudeAuthStatus(homeDir: string): Promise<
  | {
      readonly loggedIn?: boolean
      readonly email?: string
      readonly planTier?: string
      readonly subscriptionType?: string
    }
  | undefined
> {
  if (!Bun.which("claude")) return undefined
  try {
    const proc = Bun.spawn(["claude", "auth", "status", "--json"], {
      cwd: WORKDIR,
      env: cleanCliEnv(homeDir),
      stdout: "pipe",
      stderr: "ignore",
    })
    const timeout = setTimeout(() => proc.kill("SIGTERM"), 2000)
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    clearTimeout(timeout)
    if (code !== 0) return undefined
    const rawParsed: unknown = JSON.parse(stdout)
    if (typeof rawParsed !== "object" || rawParsed === null) return undefined
    const parsed = rawParsed as {
      loggedIn?: unknown
      email?: unknown
      planTier?: unknown
      subscriptionType?: unknown
    }
    return {
      ...(typeof parsed.loggedIn === "boolean" ? { loggedIn: parsed.loggedIn } : null),
      ...(typeof parsed.email === "string" && parsed.email.length > 0 ? { email: parsed.email } : null),
      ...(typeof parsed.planTier === "string" && parsed.planTier.length > 0 ? { planTier: parsed.planTier } : null),
      ...(typeof parsed.subscriptionType === "string" && parsed.subscriptionType.length > 0
        ? { subscriptionType: parsed.subscriptionType }
        : null),
    }
  } catch {
    return undefined
  }
}

async function detectAccountLabel(profile: ProfileSpec, homeDir: string, output: string): Promise<string | undefined> {
  if (profile.id === "claude") {
    let email: string | undefined
    const raw = await readFile(path.join(homeDir, ".claude.json"), "utf8").catch(() => undefined)
    if (raw) {
      try {
        const rawParsed: unknown = JSON.parse(raw)
        const parsed =
          typeof rawParsed === "object" && rawParsed !== null
            ? (rawParsed as { oauthAccount?: { emailAddress?: unknown } })
            : {}
        if (typeof parsed.oauthAccount?.emailAddress === "string" && parsed.oauthAccount.emailAddress.length > 0) {
          email = parsed.oauthAccount.emailAddress
        }
      } catch {
        // Ignore malformed JSON.
      }
    }
    const status = await probeClaudeAuthStatus(homeDir)
    if (status?.loggedIn) {
      email = email ?? status.email
      const plan = status.planTier ?? status.subscriptionType
      if (email && plan) return `${email} (${plan})`
      if (email) return email
      if (plan) return `claude (${plan})`
    }
    if (email) return email
  }
  if (profile.id === "codex") {
    const raw = await readFile(path.join(homeDir, ".codex", "auth.json"), "utf8").catch(() => undefined)
    if (raw) {
      try {
        const rawParsed: unknown = JSON.parse(raw)
        const parsed =
          typeof rawParsed === "object" && rawParsed !== null ? (rawParsed as { tokens?: { id_token?: unknown } }) : {}
        const token = typeof parsed.tokens?.id_token === "string" ? parsed.tokens.id_token : undefined
        const payload = token?.split(".")[1]
        if (payload) {
          const rawClaims: unknown = JSON.parse(decodeBase64Url(payload))
          const claims = typeof rawClaims === "object" && rawClaims !== null ? (rawClaims as { email?: unknown }) : {}
          if (typeof claims.email === "string" && claims.email.length > 0) return claims.email
        }
      } catch {
        // Ignore malformed token.
      }
    }
  }
  return EMAIL_PATTERN.exec(output)?.[0]
}

async function pollSlashLogin(
  profile: ProfileSpec,
  accountID: string,
): Promise<{
  readonly status: "pending" | "authenticated" | "failed"
  readonly url?: string
  readonly accountLabel?: string
  readonly output: string
}> {
  const homeDir = homeForAccount(accountID)
  const session = loginSessions.get(loginSessionKey(profile.id, accountID))
  if (!session) {
    const authed = await hasAuth(profile, homeDir)
    const accountLabel = authed ? await detectAccountLabel(profile, homeDir, "") : undefined
    return {
      status: authed ? "authenticated" : "failed",
      ...(accountLabel ? { accountLabel } : null),
      output: "",
    }
  }
  const cleaned = stripAnsi(session.output).trim()
  const url = extractUrl(cleaned)
  session.expectedLoopbackPort = extractLoopbackRedirectPort(url)
  if (session.exited) {
    const accountLabel = session.exitCode === 0 ? await detectAccountLabel(profile, homeDir, cleaned) : undefined
    return {
      status: session.exitCode === 0 ? "authenticated" : "failed",
      ...(url ? { url } : null),
      ...(accountLabel ? { accountLabel } : null),
      output: cleaned,
    }
  }
  return { status: "pending", ...(url ? { url } : null), output: cleaned }
}

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI_PATTERN, "").replaceAll("\r", "")
}

function extractUrl(text: string): string | undefined {
  return URL_PATTERN.exec(text)?.[0]
}

function waitForLoginUpdate(session: LoginSession, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const onUpdate = () => {
      clearTimeout(timer)
      session.waiters.delete(onUpdate)
      resolve()
    }
    const timer = setTimeout(() => {
      session.waiters.delete(onUpdate)
      resolve()
    }, timeoutMs)
    session.waiters.add(onUpdate)
  })
}

async function startSlashLogin(
  profile: ProfileSpec,
  accountID: string,
): Promise<{
  readonly status: "pending" | "authenticated" | "failed"
  readonly url?: string
  readonly accountLabel?: string
  readonly output: string
}> {
  if (!Bun.which(profile.binary)) {
    return {
      status: "failed",
      output: `${profile.label} (\`${profile.binary}\`) is not installed in the container image.`,
    }
  }

  const homeDir = await ensureHomeDir(accountID)
  if (profile.id === "codex") await ensureCodexFileStore(homeDir)
  const key = loginSessionKey(profile.id, accountID)
  const existing = loginSessions.get(key)
  if (existing && !existing.exited) {
    existing.proc.kill("SIGTERM")
    existing.terminal.close()
  }

  const decoder = new TextDecoder()
  const sessionRef: { current?: LoginSession } = {}
  const terminal = new Bun.Terminal({
    cols: 200,
    rows: 36,
    data(_term, chunk) {
      const session = sessionRef.current
      if (!session) return
      session.output += decoder.decode(chunk, { stream: true })
      session.waiters.forEach((wake) => wake())
    },
  })

  let proc: Bun.Subprocess
  try {
    proc = Bun.spawn(Array.from(profile.loginArgv), {
      cwd: WORKDIR,
      env: cleanCliEnv(homeDir),
      terminal,
    })
  } catch (error) {
    terminal.close()
    return {
      status: "failed",
      output: error instanceof Error ? error.message : String(error),
    }
  }

  const session: LoginSession = {
    proc,
    terminal,
    output: "",
    exited: false,
    exitCode: null,
    waiters: new Set(),
  }
  sessionRef.current = session
  loginSessions.set(key, session)

  void proc.exited.then((code) => {
    session.exited = true
    session.exitCode = code
    session.waiters.forEach((wake) => wake())
    terminal.close()
  })

  // Wait up to 3s for the CLI to print its login URL / device code (or finish immediately if already logged in).
  const deadline = Date.now() + 3000
  while (!session.exited && Date.now() < deadline) {
    const cleaned = stripAnsi(session.output)
    if (extractUrl(cleaned)) {
      await waitForLoginUpdate(session, 250)
      break
    }
    await waitForLoginUpdate(session, Math.max(50, deadline - Date.now()))
  }

  const cleaned = stripAnsi(session.output).trim()
  const url = extractUrl(cleaned)
  session.expectedLoopbackPort = extractLoopbackRedirectPort(url)
  if (session.exited) {
    const accountLabel = session.exitCode === 0 ? await detectAccountLabel(profile, homeDir, cleaned) : undefined
    return {
      status: session.exitCode === 0 ? "authenticated" : "failed",
      ...(url ? { url } : null),
      ...(accountLabel ? { accountLabel } : null),
      output: cleaned,
    }
  }
  return { status: "pending", ...(url ? { url } : null), output: cleaned }
}

async function submitSlashLoginInput(
  profile: ProfileSpec,
  accountID: string,
  text: string,
): Promise<{
  readonly status: "pending" | "authenticated" | "failed"
  readonly url?: string
  readonly accountLabel?: string
  readonly output: string
}> {
  const homeDir = homeForAccount(accountID)
  const session = loginSessions.get(loginSessionKey(profile.id, accountID))
  if (!session || session.exited) {
    const authed = await hasAuth(profile, homeDir)
    const accountLabel = authed ? await detectAccountLabel(profile, homeDir, "") : undefined
    return {
      status: authed ? "authenticated" : "failed",
      ...(accountLabel ? { accountLabel } : null),
      output: "No active login prompt. Run the login command without arguments to start a new login.",
    }
  }

  const beforeLen = session.output.length
  const trimmedInput = text.trim()

  // Loopback OAuth callback replay: when the user pastes http://127.0.0.1:<port>/callback?...
  // into /connect, replay the HTTP GET directly to the CLI's local OAuth server inside the container.
  // Never replay against the daemon's own port or an unexpected port.
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//u.test(trimmedInput)) {
    const loopbackUrl = trimmedInput.replace(/^http:\/\/localhost\b/u, "http://127.0.0.1")
    let allowed = false
    try {
      const target = new URL(loopbackUrl)
      const port = Number.parseInt(target.port || (target.protocol === "https:" ? "443" : "80"), 10)
      const matchesExpected = session.expectedLoopbackPort === undefined || port === session.expectedLoopbackPort
      allowed = target.hostname === "127.0.0.1" && Number.isFinite(port) && port > 0 && port !== PORT && matchesExpected
    } catch {
      // Malformed URL remains disallowed.
    }
    if (allowed) {
      await fetch(loopbackUrl, { method: "GET", redirect: "manual" }).catch(() => undefined)
    }
  } else {
    session.terminal.write(`${trimmedInput}\n`)
  }

  const deadline = Date.now() + 5000
  while (!session.exited && Date.now() < deadline) {
    await waitForLoginUpdate(session, Math.max(50, deadline - Date.now()))
    if (session.output.length > beforeLen + 4 && !session.exited) {
      await waitForLoginUpdate(session, 300)
      break
    }
  }

  const cleaned = stripAnsi(session.output.slice(beforeLen)).trim() || stripAnsi(session.output).trim()
  const url = extractUrl(cleaned)
  if (session.exited) {
    const accountLabel = session.exitCode === 0 ? await detectAccountLabel(profile, homeDir, cleaned) : undefined
    return {
      status: session.exitCode === 0 ? "authenticated" : "failed",
      ...(url ? { url } : null),
      ...(accountLabel ? { accountLabel } : null),
      output: cleaned,
    }
  }
  return { status: "pending", ...(url ? { url } : null), output: cleaned }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function authorized(request: Request): boolean {
  const provided = request.headers.get("x-bwf-daemon-secret")
  if (!provided) return false
  const encoder = new TextEncoder()
  const expectedBuf = encoder.encode(DAEMON_SECRET)
  const providedBuf = encoder.encode(provided)
  if (expectedBuf.length !== providedBuf.length) return false
  return timingSafeEqual(expectedBuf, providedBuf)
}

function cleanCliEnv(homeDir: string = HOME_DIR): Record<string, string | undefined> {
  // Never expose BWF internal secrets or pay-as-you-go API keys to subscription-backed CLIs.
  // Keep CLAUDE_CONFIG_DIR unset so Claude resolves $HOME/.claude, $HOME/.claude.json, and default keychain entries consistently.
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    CODEX_HOME: path.join(homeDir, ".codex"),
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    BROWSER: "false",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    TERM: "xterm-256color",
  }
  delete env.CLAUDE_CONFIG_DIR
  delete env.BWF_DAEMON_SECRET
  delete env.BWF_AGENT_CLI_RUNNER_PORT
  delete env.BWF_AGENT_CLI_RUNNER_HOME
  delete env.BWF_AGENT_CLI_RUNNER_WORKDIR
  delete env.ANTHROPIC_API_KEY
  delete env.OPENAI_API_KEY
  delete env.CODEX_API_KEY
  delete env.GEMINI_API_KEY
  delete env.GOOGLE_API_KEY
  const proxyUrl = egressProxy.proxyUrl()
  if (proxyUrl) {
    env.HTTPS_PROXY = proxyUrl
    env.HTTP_PROXY = proxyUrl
    env.https_proxy = proxyUrl
    env.http_proxy = proxyUrl
    env.NO_PROXY = "127.0.0.1,localhost"
    env.no_proxy = "127.0.0.1,localhost"
  }
  return env
}

async function exists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  )
}

interface AuthProbeResult {
  readonly authenticated: boolean
  readonly probeStatus: "ok" | "timeout" | "error"
  readonly probeMs: number
}

function logProbeWarning(
  profile: ProfileSpec,
  probeStatus: "timeout" | "error" | "unauthenticated",
  probeMs: number,
  exitCode?: number,
): void {
  console.warn(
    JSON.stringify({
      _time: new Date().toISOString(),
      event_name: "agent.provider.status",
      domain: "agent",
      signal_kind: "event",
      sensitivity: "technical",
      severity: "warn",
      outcome: probeStatus === "timeout" ? "timeout" : "error",
      error_code: `cli_auth_probe_${probeStatus}`,
      duration_ms: probeMs,
      attrs: {
        provider: profile.id,
        state: probeStatus === "unauthenticated" ? "expired" : "degraded",
        target: "cloud",
        reason: exitCode !== undefined ? `exit_${exitCode}` : probeStatus,
        probe_status: probeStatus,
        probe_ms: probeMs,
      },
    }),
  )
}

async function probeAuth(profile: ProfileSpec, homeDir: string = HOME_DIR): Promise<AuthProbeResult> {
  const startedAt = Date.now()
  let hasFiles = false
  for (const rel of profile.authPaths) {
    if (await exists(path.join(homeDir, rel))) {
      hasFiles = true
      break
    }
  }
  if (!hasFiles) return { authenticated: false, probeStatus: "ok", probeMs: Date.now() - startedAt }
  if (profile.id !== "agy") return { authenticated: true, probeStatus: "ok", probeMs: Date.now() - startedAt }
  if (!Bun.which("agy")) return { authenticated: false, probeStatus: "ok", probeMs: Date.now() - startedAt }
  try {
    const proc = Bun.spawn(["agy", "login", "--status"], {
      cwd: WORKDIR,
      env: cleanCliEnv(homeDir),
      stdout: "ignore",
      stderr: "ignore",
    })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      proc.kill("SIGTERM")
    }, 10_000)
    const code = await proc.exited
    clearTimeout(timeout)
    const probeMs = Date.now() - startedAt
    if (timedOut) {
      logProbeWarning(profile, "timeout", probeMs)
      return { authenticated: true, probeStatus: "timeout", probeMs }
    }
    if (code !== 0) {
      logProbeWarning(profile, "unauthenticated", probeMs, code)
    }
    return { authenticated: code === 0, probeStatus: "ok", probeMs }
  } catch {
    const probeMs = Date.now() - startedAt
    logProbeWarning(profile, "error", probeMs)
    return { authenticated: true, probeStatus: "error", probeMs }
  }
}

async function hasAuth(profile: ProfileSpec, homeDir: string = HOME_DIR): Promise<boolean> {
  return (await probeAuth(profile, homeDir)).authenticated
}

interface DiscoveredModel {
  readonly id: string
  readonly name: string
}

function parseDiscoveredModels(raw: string): ReadonlyArray<DiscoveredModel> {
  const cleaned = stripAnsi(raw).trim()
  if (!cleaned) return []
  try {
    const parsed: unknown = JSON.parse(cleaned)
    const list: ReadonlyArray<unknown> = Array.isArray(parsed)
      ? parsed
      : isJsonObject(parsed) && Array.isArray(parsed.models)
        ? parsed.models
        : []
    return list.flatMap((entry) => {
      if (typeof entry === "string" && entry.length > 0) return [{ id: entry, name: entry }]
      if (!isJsonObject(entry)) return []
      const id = typeof entry.id === "string" ? entry.id : typeof entry.value === "string" ? entry.value : undefined
      if (!id || id === "default") return []
      const name =
        typeof entry.displayName === "string" ? entry.displayName : typeof entry.name === "string" ? entry.name : id
      return [{ id, name }]
    })
  } catch {
    // Plain-text fallback (e.g. `agy models` prints one model slug per line).
    const seen = new Set<string>()
    const models: Array<DiscoveredModel> = []
    for (const line of cleaned.split(/\r?\n/u)) {
      const trimmed = line.replace(/^[\s*•-]+/u, "").trim()
      if (!trimmed || trimmed.endsWith(":") || /^[-=]+$/u.test(trimmed)) continue
      const match = /^([a-z0-9][a-z0-9._:/-]+)(?:\s{2,}(.+)|\s+\((.+)\))?$/iu.exec(trimmed)
      if (!match) continue
      const id = match[1]
      if (
        !id ||
        id.toLowerCase() === "model" ||
        id.toLowerCase() === "models" ||
        id.toLowerCase() === "available" ||
        seen.has(id)
      ) {
        continue
      }
      seen.add(id)
      const label = (match[2] ?? match[3] ?? "").trim()
      models.push({ id, name: label.length > 0 ? label : id })
    }
    return models
  }
}

interface ClaudeSdkModule {
  readonly query: (input: {
    readonly prompt: AsyncIterable<unknown>
    readonly options: {
      readonly pathToClaudeCodeExecutable: string
      readonly env: Record<string, string | undefined>
      readonly cwd: string
      readonly persistSession: boolean
      readonly settingSources: ReadonlyArray<string>
      readonly tools: ReadonlyArray<string>
    }
  }) => {
    readonly initializationResult: () => Promise<{
      readonly models?: ReadonlyArray<{ readonly value?: string; readonly displayName?: string }>
    }>
    readonly close: () => void
  }
}

function isClaudeSdkModule(value: unknown): value is ClaudeSdkModule {
  return typeof value === "object" && value !== null && "query" in value && typeof value.query === "function"
}

async function probeClaudeModels(homeDir: string): Promise<ReadonlyArray<DiscoveredModel>> {
  const executable = Bun.which("claude")
  if (!executable) return []
  const sdkPath = "/opt/bwf/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"
  try {
    const rawSdk: unknown = await import(sdkPath)
    if (!isClaudeSdkModule(rawSdk)) return []
    const stop = Promise.withResolvers<void>()
    const emptyPrompt: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            await stop.promise
            return { done: true as const, value: undefined }
          },
        }
      },
    }
    const session = rawSdk.query({
      prompt: emptyPrompt,
      options: {
        pathToClaudeCodeExecutable: executable,
        env: cleanCliEnv(homeDir),
        cwd: WORKDIR,
        persistSession: false,
        settingSources: [],
        tools: [],
      },
    })
    try {
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("timeout")), 15_000)
      })
      const init = await Promise.race([session.initializationResult(), timeout])
      return (init.models ?? []).flatMap((item) => {
        if (!item.value || item.value === "default") return []
        return [{ id: item.value, name: item.displayName || item.value }]
      })
    } finally {
      stop.resolve()
      session.close()
    }
  } catch {
    return []
  }
}

async function probeCliModels(profile: ProfileSpec, accountID = "default"): Promise<ReadonlyArray<DiscoveredModel>> {
  if (!Bun.which(profile.binary)) return []
  const homeDir = await ensureHomeDir(accountID)
  if (profile.id === "claude") {
    return probeClaudeModels(homeDir)
  }
  const probeArgv = profile.id === "agy" ? ["agy", "models"] : ["codex", "models", "--json"]
  try {
    const proc = Bun.spawn(probeArgv, {
      cwd: WORKDIR,
      env: cleanCliEnv(homeDir),
      stdout: "pipe",
      stderr: "ignore",
    })
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000)
    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    clearTimeout(timer)
    if (code !== 0) return []
    return parseDiscoveredModels(stdout)
  } catch {
    return []
  }
}

function appendRing(room: PtyRoom, data: Uint8Array): void {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  room.chunks.push(copy)
  room.bufferedBytes += copy.byteLength
  while (room.bufferedBytes > RING_BUFFER_MAX_BYTES && room.chunks.length > 0) {
    const removed = room.chunks.shift()
    if (removed) room.bufferedBytes -= removed.byteLength
  }
}

async function getOrCreatePtyRoom(
  profile: ProfileSpec,
  mode: "login" | "interactive",
  accountID = "default",
): Promise<PtyRoom> {
  const key = `${profile.id}:${mode}:${accountID}`
  const existing = ptyRooms.get(key)
  if (existing && existing.proc.exitCode === null && existing.proc.signalCode === null) return existing

  const homeDir = await ensureHomeDir(accountID)
  if (profile.id === "codex") await ensureCodexFileStore(homeDir)

  const argv = mode === "login" ? profile.loginArgv : profile.interactiveArgv
  const sessionName = `bwf-${profile.id}-${mode}-${accountID}`
  const hasTmux = Boolean(Bun.which("tmux"))
  const cmd = hasTmux ? ["tmux", "new-session", "-A", "-s", sessionName, ...argv] : Array.from(argv)

  const clients = new Set<Bun.ServerWebSocket<WsClientData>>()
  const chunks: Array<Uint8Array> = []
  const roomRef: { current?: PtyRoom } = {}

  const terminal = new Bun.Terminal({
    cols: mode === "login" ? 200 : 120,
    rows: 36,
    data(_term, data) {
      const room = roomRef.current
      if (!room) return
      appendRing(room, data)
      for (const client of room.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(data)
      }
    },
  })

  const proc = Bun.spawn(cmd, {
    cwd: WORKDIR,
    env: cleanCliEnv(homeDir),
    terminal,
  })

  const room: PtyRoom = { key, clients, proc, terminal, chunks, bufferedBytes: 0 }
  roomRef.current = room
  ptyRooms.set(key, room)

  void proc.exited.then((code) => {
    const exitFrame = JSON.stringify({ type: "exit", code })
    for (const client of room.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(exitFrame)
        client.close(1000, "Process exited")
      }
    }
    room.clients.clear()
    terminal.close()
    if (ptyRooms.get(key) === room) ptyRooms.delete(key)
  })

  return room
}

async function collectPathFingerprint(fullPath: string, relPrefix: string, out: Array<string>): Promise<void> {
  const info = await stat(fullPath).catch(() => undefined)
  if (!info) return
  if (info.isDirectory()) {
    const entries = await readdir(fullPath).catch(() => [] as Array<string>)
    entries.sort()
    for (const entry of entries) {
      await collectPathFingerprint(path.join(fullPath, entry), `${relPrefix}/${entry}`, out)
    }
    return
  }
  out.push(`${relPrefix}:${info.size}:${Math.trunc(info.mtimeMs)}`)
}

async function computeAuthFingerprint(accountID = "default"): Promise<string> {
  const homeDir = homeForAccount(accountID)
  const parts: Array<string> = []
  for (const profile of Object.values(PROFILES)) {
    for (const rel of profile.authPaths) {
      await collectPathFingerprint(path.join(homeDir, rel), rel, parts)
    }
  }
  return parts.join("|")
}

async function exportAuthArchive(accountID = "default"): Promise<string> {
  const homeDir = homeForAccount(accountID)
  const existingPaths: Array<string> = []
  for (const profile of Object.values(PROFILES)) {
    for (const rel of profile.authPaths) {
      if (await exists(path.join(homeDir, rel))) existingPaths.push(rel)
    }
  }
  if (existingPaths.length === 0) return ""
  const proc = Bun.spawn(["tar", "-czf", "-", "-C", homeDir, ...existingPaths], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  const code = await proc.exited
  if (code !== 0) {
    const err = await new Response(proc.stderr).text()
    throw new Error(`tar export failed (${code}): ${err}`)
  }
  return encodeBase64(bytes)
}

async function importAuthArchive(archiveBase64: string, accountID = "default"): Promise<void> {
  if (!archiveBase64) return
  const homeDir = await ensureHomeDir(accountID)
  const bytes = decodeBase64(archiveBase64)
  const proc = Bun.spawn(["tar", "-xzf", "-", "-C", homeDir], {
    stdin: bytes,
    stdout: "ignore",
    stderr: "pipe",
  })
  const code = await proc.exited
  if (code !== 0) {
    const err = await new Response(proc.stderr).text()
    throw new Error(`tar import failed (${code}): ${err}`)
  }
}

async function clearProfileAuth(profile: ProfileSpec, accountID = "default"): Promise<void> {
  const homeDir = homeForAccount(accountID)
  for (const rel of profile.authPaths) {
    await rm(path.join(homeDir, rel), { recursive: true, force: true })
  }
}

function parseProfile(raw: string): ProfileSpec | undefined {
  if (raw === "claude" || raw === "codex" || raw === "agy") return PROFILES[raw]
  return undefined
}

function sseFrame(event: string, payload: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function normalizeCliErrorCode(rawCode: unknown, message: string): string | undefined {
  if (typeof rawCode === "string" && rawCode.length > 0 && rawCode !== "unknown") {
    if (rawCode === "authentication_failed" || rawCode === "unauthenticated" || rawCode === "unauthorized") {
      return "authentication_error"
    }
    return rawCode
  }
  const statusMatch = /\b(?:API Error|HTTP|status(?:\s+code)?)\s*:?\s*(\d{3})\b/i.exec(message)
  const status = statusMatch ? Number(statusMatch[1]) : undefined
  if (
    status === 402 ||
    /extra usage|billing|credit balance|insufficient_quota|quota exceeded|out of credits|plan does not include|upgrade your plan/i.test(
      message,
    )
  ) {
    return "billing_error"
  }
  if (
    status === 401 ||
    status === 403 ||
    /authentication (?:required|failed)|not authenticated|not logged in|not signed in|login required|please log in|please sign in|token expired|expired token|invalid_grant|unauthorized|unauthenticated|run [`']?(?:agy|codex|claude)\s+(?:auth\s+)?login[`']?/i.test(
      message,
    )
  ) {
    return "authentication_error"
  }
  if (status === 429 || /rate[_\s-]?limit|too many requests|resource_exhausted|overloaded/i.test(message)) {
    return "rate_limit"
  }
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    /invalid model|unknown model|not recognized as a known model|model .* not found|invalid_request|bad request/i.test(
      message,
    )
  ) {
    return "invalid_request"
  }
  if (status !== undefined && status >= 500) return "server_error"
  return undefined
}

function extractClaudeApiError(
  parsed: JsonObject,
  text: string,
  model: unknown,
): { readonly message: string; readonly code?: string } | undefined {
  const isError =
    parsed.isApiErrorMessage === true ||
    (typeof parsed.error === "string" && parsed.error.length > 0) ||
    (model === "<synthetic>" && text.startsWith("API Error:"))
  if (!isError) return undefined
  const message =
    text.trim().length > 0
      ? text.trim()
      : typeof parsed.error === "string" && parsed.error.length > 0
        ? parsed.error
        : "Claude Code returned an API error."
  const code = normalizeCliErrorCode(parsed.error, message)
  return { message, ...(code ? { code } : null) }
}

function buildDirectStreamArgv(
  profile: ProfileSpec,
  _content: string,
  model?: string,
  systemPromptFile?: string,
  _systemPrompt?: string,
): ReadonlyArray<string> {
  if (profile.id === "claude") {
    return [
      "claude",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(model ? ["--model", model] : []),
      ...(systemPromptFile ? ["--append-system-prompt-file", systemPromptFile] : []),
    ]
  }
  if (profile.id === "codex") {
    return ["codex", "exec", "--json", "--skip-git-repo-check", ...(model ? ["-m", model] : []), "-"]
  }
  return [
    "agy",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    ...(model ? ["--model", model] : []),
  ]
}

function resolveWorkspaceDir(requested?: string): string {
  const root = path.resolve(WORKDIR)
  if (!requested || !requested.startsWith("/")) return root
  const resolved = path.resolve(requested)
  if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) return resolved
  return root
}

const cloneInFlight = new Map<string, Promise<void>>()

async function ensureWorkspaceRepo(cwd?: string, gitRemote?: string, gitAuthHeader?: string): Promise<string> {
  const targetDir = resolveWorkspaceDir(cwd)
  await mkdir(targetDir, { recursive: true })
  if (!gitRemote) return targetDir
  if (await exists(path.join(targetDir, ".git"))) return targetDir
  const existing = cloneInFlight.get(targetDir)
  if (existing) {
    await existing
    return targetDir
  }
  const pending = (async () => {
    try {
      const entries = await readdir(targetDir)
      if (entries.length > 0) return
      const cloneArgs = [
        "git",
        ...(gitAuthHeader ? ["-c", `http.extraheader=Authorization: ${gitAuthHeader}`] : []),
        "clone",
        "--filter=blob:none",
        "--",
        gitRemote,
        targetDir,
      ]
      const proc = Bun.spawn(cloneArgs, {
        cwd: WORKDIR,
        stdout: "ignore",
        stderr: "pipe",
      })
      const code = await proc.exited
      if (code !== 0) {
        const err = await new Response(proc.stderr).text()
        console.error(`[agent-cli-runner] git clone into ${targetDir} failed (${code}): ${err.slice(0, 400)}`)
      }
    } catch (error) {
      console.error(`[agent-cli-runner] ensureWorkspaceRepo failed: ${String(error)}`)
    }
  })()
  const tracked = pending.finally(() => {
    if (cloneInFlight.get(targetDir) === tracked) cloneInFlight.delete(targetDir)
  })
  cloneInFlight.set(targetDir, tracked)
  await tracked
  return targetDir
}

async function runDirectStreamInto(
  controller: ReadableStreamDefaultController<Uint8Array>,
  profile: ProfileSpec,
  content: string,
  model: string | undefined,
  accountID: string,
  signal: AbortSignal,
  systemPrompt?: string,
  cwd?: string,
  gitRemote?: string,
  gitAuthHeader?: string,
): Promise<boolean> {
  const homeDir = await ensureHomeDir(accountID)
  if (profile.id === "codex") await ensureCodexFileStore(homeDir)
  const effectiveCwd = await ensureWorkspaceRepo(cwd, gitRemote, gitAuthHeader)
  const systemPromptFile =
    profile.id === "claude" && systemPrompt ? path.join("/tmp", `bwf-sys-${crypto.randomUUID()}.txt`) : undefined
  if (systemPromptFile && systemPrompt) {
    await Bun.write(systemPromptFile, systemPrompt)
  }

  try {
    const argv = buildDirectStreamArgv(profile, content, model, systemPromptFile, systemPrompt)
    const combinedPrompt = systemPrompt ? `<system>\n${systemPrompt}\n</system>\n\n${content}` : content
    const stdinPayload =
      profile.id === "agy"
        ? `${JSON.stringify({ event: "user", message: { content: combinedPrompt } })}\n`
        : profile.id === "codex"
          ? combinedPrompt
          : content

    const proc = Bun.spawn(Array.from(argv), {
      cwd: effectiveCwd,
      env: cleanCliEnv(homeDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })

    if (proc.stdin) {
      void proc.stdin.write(stdinPayload)
      void proc.stdin.end()
    }

    const onAbort = () => {
      try {
        proc.kill("SIGTERM")
      } catch {
        // Process already exited.
      }
    }
    signal.addEventListener("abort", onAbort, { once: true })

    const stderrChunks: Array<string> = []
    const stderrTask = (async () => {
      const reader = proc.stderr.getReader()
      const dec = new TextDecoder()
      while (true) {
        const next = await reader.read()
        if (next.done) break
        stderrChunks.push(dec.decode(next.value, { stream: true }))
      }
    })()

    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let emittedDelta = false
    let emittedError = false

    const emitText = (text: string) => {
      if (text.length === 0) return
      emittedDelta = true
      controller.enqueue(sseFrame("delta", { text }))
    }

    const emitError = (message: string, rawCode?: unknown) => {
      if (emittedError) return
      const code = normalizeCliErrorCode(rawCode, message)
      emittedError = true
      console.error("[bwf-agent-cli-runner] stream error", {
        profile: profile.id,
        model,
        code,
        message: message.slice(0, 500),
      })
      controller.enqueue(sseFrame("error", { message, ...(code ? { code } : null) }))
    }

    const emitLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (profile.id === "agy") {
        if (emittedError) return
        let agyParsed: JsonObject | undefined
        try {
          const rawAgy: unknown = JSON.parse(trimmed)
          if (!isJsonObject(rawAgy)) return
          agyParsed = rawAgy
        } catch {
          return
        }
        if (agyParsed.event === "step_update" && isJsonObject(agyParsed.step_update)) {
          const step = agyParsed.step_update
          if (
            step.step_type === "agent_response" &&
            typeof step.text_delta === "string" &&
            step.text_delta.length > 0
          ) {
            emitText(step.text_delta)
          }
          return
        }
        if (agyParsed.event === "result" && isJsonObject(agyParsed.result)) {
          const res = agyParsed.result
          const isFailure =
            (typeof res.status === "string" && res.status !== "SUCCESS") ||
            (typeof res.error === "string" && res.error.length > 0)
          if (isFailure) {
            const stderrHint = stripAnsi(stderrChunks.join("")).trim()
            const msg =
              typeof res.error === "string" && res.error.length > 0
                ? res.error
                : stderrHint.length > 0
                  ? stderrHint
                  : `Antigravity CLI failed (${typeof res.status === "string" ? res.status : "ERROR"}).`
            emitError(msg, res.code)
            return
          }
          if (!emittedDelta && typeof res.response === "string" && res.response.length > 0) {
            emitText(res.response)
          }
          return
        }
        if (agyParsed.type === "error" || agyParsed.is_error === true) {
          const msg =
            typeof agyParsed.message === "string" && agyParsed.message.length > 0
              ? agyParsed.message
              : typeof agyParsed.error === "string" && agyParsed.error.length > 0
                ? agyParsed.error
                : "Antigravity CLI returned an error."
          emitError(msg, agyParsed.code)
        }
        return
      }
      let parsed: JsonObject
      try {
        const rawLine: unknown = JSON.parse(trimmed)
        if (!isJsonObject(rawLine)) return
        parsed = rawLine
      } catch {
        return
      }

      if (profile.id === "claude") {
        if (emittedError) return
        if (parsed.type === "stream_event" && isJsonObject(parsed.event)) {
          const ev = parsed.event
          if (
            ev.type === "content_block_delta" &&
            isJsonObject(ev.delta) &&
            ev.delta.type === "text_delta" &&
            typeof ev.delta.text === "string"
          ) {
            emitText(ev.delta.text)
            return
          }
        }
        if (parsed.type === "assistant" && isJsonObject(parsed.message)) {
          const msg = parsed.message
          const content = Array.isArray(msg.content) ? msg.content : []
          const text = content
            .flatMap((part) =>
              isJsonObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
            )
            .join("")
          const apiError = extractClaudeApiError(parsed, text, msg.model)
          if (apiError) {
            emitError(apiError.message, apiError.code)
            return
          }
          if (!emittedDelta && text.length > 0) emitText(text)
          return
        }
        if (parsed.type === "result" && parsed.is_error === true) {
          const errMsg =
            typeof parsed.result === "string" && parsed.result.length > 0
              ? parsed.result
              : "Claude Code returned an error."
          emitError(errMsg, parsed.error)
          return
        }
        if (
          !emittedDelta &&
          parsed.type === "result" &&
          typeof parsed.result === "string" &&
          parsed.result.length > 0
        ) {
          emitText(parsed.result)
        }
        return
      }

      if (profile.id === "codex") {
        const item = isJsonObject(parsed.item) ? parsed.item : undefined
        if (item && (item.type === "agent_message" || item.type === "message") && typeof item.text === "string") {
          emitText(item.text)
          return
        }
        if (parsed.type === "error" && typeof parsed.message === "string") {
          emitError(parsed.message, parsed.code)
          return
        }
        if (parsed.type === "turn.failed" && isJsonObject(parsed.error)) {
          const err = parsed.error
          const msg = typeof err.message === "string" && err.message.length > 0 ? err.message : "Codex turn failed."
          emitError(msg, err.code)
        }
      }
    }

    while (true) {
      const next = await reader.read()
      if (next.done) break
      buffer += decoder.decode(next.value, { stream: true })
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ""
      for (const line of lines) emitLine(line)
    }
    if (buffer.trim().length > 0) emitLine(buffer)

    const exitCode = await proc.exited
    await stderrTask
    signal.removeEventListener("abort", onAbort)

    if (exitCode !== 0 && !emittedDelta && !emittedError) {
      const errText = stripAnsi(stderrChunks.join("")).trim() || `${profile.label} exited with code ${exitCode}.`
      emitError(errText)
    }
    return emittedError
  } finally {
    if (systemPromptFile) {
      await rm(systemPromptFile, { force: true }).catch(() => undefined)
    }
  }
}

/**
 * Returns HTTP 200 text/event-stream IMMEDIATELY (with `: connected` + 10s keepalives) so
 * Cloudflare Containers never drops the request waiting for initial response headers.
 */
function handleStreamRequest(
  profile: ProfileSpec,
  content: string,
  model: string | undefined,
  accountID: string,
  signal: AbortSignal,
  systemPrompt?: string,
  cwd?: string,
  gitRemote?: string,
  gitAuthHeader?: string,
): Response {
  if (!Bun.which(profile.binary)) {
    return json(503, { message: `${profile.label} (${profile.binary}) is not installed in the container.` })
  }
  const connectedBytes = new TextEncoder().encode(": connected\n\n")
  const keepaliveBytes = new TextEncoder().encode(": keepalive\n\n")

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(connectedBytes)
      const keepalive = setInterval(() => {
        if (!signal.aborted) controller.enqueue(keepaliveBytes)
      }, 10_000)

      const run = async () => {
        const errored = !signal.aborted
          ? await runDirectStreamInto(
              controller,
              profile,
              content,
              model,
              accountID,
              signal,
              systemPrompt,
              cwd,
              gitRemote,
              gitAuthHeader,
            )
          : false
        clearInterval(keepalive)
        if (!signal.aborted) {
          if (!errored) controller.enqueue(sseFrame("done", {}))
          controller.close()
        }
      }

      void run().catch((error: unknown) => {
        clearInterval(keepalive)
        if (!signal.aborted) {
          controller.enqueue(sseFrame("error", { message: error instanceof Error ? error.message : String(error) }))
          controller.close()
        }
      })
    },
  })

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  })
}

Bun.serve<WsClientData>({
  port: PORT,
  idleTimeout: 0,
  async fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === "/health") return json(200, { ok: true })
    if (!authorized(request)) return json(401, { error: "Unauthorized" })

    if (url.pathname === "/egress/bridge") {
      const upgraded = server.upgrade(request, { data: { kind: "egress" } })
      return upgraded ? undefined : json(400, { error: "WebSocket upgrade required" })
    }

    const accountID = normalizeAccountID(url.searchParams.get("account"))

    if (url.pathname === "/status" && request.method === "GET") {
      const homeDir = homeForAccount(accountID)
      const profiles = await Promise.all(
        Object.values(PROFILES).map(async (profile) => {
          const probe = await probeAuth(profile, homeDir)
          return {
            id: profile.id,
            label: profile.label,
            installed: Boolean(Bun.which(profile.binary)),
            authenticated: probe.authenticated,
            ...(probe.probeStatus !== "ok" ? { probeStatus: probe.probeStatus, probeMs: probe.probeMs } : null),
          }
        }),
      )
      return json(200, { profiles })
    }

    if (url.pathname === "/auth/export" && request.method === "GET") {
      const since = url.searchParams.get("since") ?? undefined
      const fingerprint = await computeAuthFingerprint(accountID)
      if (since !== undefined && since === fingerprint) {
        return json(200, { unchanged: true, fingerprint })
      }
      return json(200, { archiveBase64: await exportAuthArchive(accountID), fingerprint })
    }

    if (url.pathname === "/auth/import" && request.method === "POST") {
      const body = await request.json<{ readonly archiveBase64?: string }>()
      await importAuthArchive(body.archiveBase64 ?? "", accountID)
      return json(200, { ok: true })
    }

    const clearMatch = /^\/auth\/clear\/([^/]+)$/u.exec(url.pathname)
    if (clearMatch && request.method === "POST") {
      const profile = parseProfile(clearMatch[1])
      if (!profile) return json(400, { error: "Unknown profile" })
      await clearProfileAuth(profile, accountID)
      return json(200, { ok: true })
    }

    const loginActionMatch = /^\/cli\/([^/]+)\/login\/(start|input|poll)$/u.exec(url.pathname)
    if (loginActionMatch) {
      const profile = parseProfile(loginActionMatch[1])
      if (!profile) return json(400, { error: "Unknown profile" })
      if (loginActionMatch[2] === "poll" && request.method === "GET") {
        return json(200, await pollSlashLogin(profile, accountID))
      }
      if (loginActionMatch[2] === "start" && request.method === "POST") {
        return json(200, await startSlashLogin(profile, accountID))
      }
      if (loginActionMatch[2] === "input" && request.method === "POST") {
        const body = await request.json<{ readonly text?: string }>()
        return json(200, await submitSlashLoginInput(profile, accountID, body.text ?? ""))
      }
    }

    const cliMatch = /^\/cli\/([^/]+)\/(stream|models|login|interactive)$/u.exec(url.pathname)
    if (!cliMatch) return json(404, { error: "Not found" })
    const profile = parseProfile(cliMatch[1])
    if (!profile) return json(400, { error: "Unknown profile" })

    const action = cliMatch[2]
    if (action === "stream" && request.method === "POST") {
      const parsed = await request.json<{
        readonly content?: string
        readonly model?: string
        readonly accountID?: string
        readonly systemPrompt?: string
        readonly tools?: ReadonlyArray<CliToolDefinition>
        readonly cwd?: string
        readonly gitRemote?: string
        readonly gitAuthHeader?: string
      }>()
      const model = parsed.model || url.searchParams.get("model") || undefined
      const effectiveAccount = normalizeAccountID(parsed.accountID ?? accountID)
      return handleStreamRequest(
        profile,
        parsed.content ?? "",
        model,
        effectiveAccount,
        request.signal,
        parsed.systemPrompt,
        parsed.cwd,
        parsed.gitRemote,
        parsed.gitAuthHeader,
      )
    }
    if (action === "models" && request.method === "GET") {
      return json(200, { models: await probeCliModels(profile, accountID) })
    }
    if (action === "login" || action === "interactive") {
      const upgraded = server.upgrade(request, { data: { kind: "pty", profile: profile.id, mode: action, accountID } })
      return upgraded ? undefined : json(400, { error: "WebSocket upgrade required" })
    }

    return json(404, { error: "Not found" })
  },
  websocket: {
    open(ws) {
      if (ws.data.kind === "egress") {
        egressProxy.attachBridge(ws)
        return
      }
      const ptyData = ws.data
      const profile = PROFILES[ptyData.profile]
      void getOrCreatePtyRoom(profile, ptyData.mode, ptyData.accountID).then((room) => {
        ptyData.room = room
        room.clients.add(ws)
        // Replay recent PTY output so a second joining client immediately sees the live screen.
        for (const chunk of room.chunks) {
          ws.send(chunk)
        }
      })
    },
    message(ws, message) {
      if (ws.data.kind === "egress") {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message)
        egressProxy.handleBridgeMessage(ws, text)
        return
      }
      const room = ws.data.room
      if (!room) return
      if (typeof message === "string") {
        if (message.startsWith("{")) {
          try {
            const rawMsg: unknown = JSON.parse(message)
            const parsed =
              typeof rawMsg === "object" && rawMsg !== null
                ? (rawMsg as { type?: string; cols?: number; rows?: number })
                : {}
            if (parsed.type === "resize" && typeof parsed.cols === "number" && typeof parsed.rows === "number") {
              room.terminal.resize(parsed.cols, parsed.rows)
              return
            }
          } catch {
            // Fall through and write raw string to PTY.
          }
        }
        room.terminal.write(message)
        return
      }
      room.terminal.write(message)
    },
    close(ws) {
      if (ws.data.kind === "egress") {
        egressProxy.detachBridge(ws)
        return
      }
      ws.data.room?.clients.delete(ws)
    },
  },
})

console.log(`bwf-agent-cli-runner daemon listening on :${PORT}`)
