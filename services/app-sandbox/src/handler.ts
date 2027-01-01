import type { AgentSandbox } from "@bwf/core/sandbox/provider"
import { GitHub } from "@bwf/schema/github"
import { Secret } from "@bwf/schema/secret"
import { Option, Schema } from "effect"

export interface PreviewTarget {
  readonly running: boolean
  readonly previewPort: number
  readonly forwardHttp: (port: number, request: Request) => Promise<Response>
}

export interface SandboxRuntime {
  /** Starts the sandbox if needed, with the channel's working directory in place. */
  readonly ensure: (directory?: string, artifactsRepo?: string) => Promise<void>
  readonly exec: (input: AgentSandbox.ExecInput) => Promise<AgentSandbox.ExecResult>
  /** Upgrades to the WebSocket that runs one command with live output, input and signals. */
  readonly attachExec: () => Promise<Response>
  /** Sends a request to the panel server at `path`, starting both unless the request says not to. */
  readonly panel: (request: Request, path: string) => Promise<Response>
  /** Asks the daemon about the channel's changes and its app, starting the sandbox unless the request says not to. */
  readonly channel: (request: Request, path: string) => Promise<Response>
  /** File content as the daemon sends it, or null when the path is not a regular file. */
  readonly readFile: (path: string, range?: AgentSandbox.FileRange) => Promise<AgentSandbox.FileContent | null>
  readonly statFile: (path: string, follow?: boolean) => Promise<AgentSandbox.FileInfo | null>
  readonly writeFile: (path: string, bytes: Uint8Array) => Promise<void>
  readonly listDir: (path: string) => Promise<ReadonlyArray<AgentSandbox.FileEntry>>
  readonly remove: (path: string) => Promise<void>
  readonly mkdir: (path: string) => Promise<void>
  readonly suspend: () => Promise<void>
  readonly destroy: () => Promise<void>
  /** Stores the tenant's GitHub installations and the channel's repo; applies them now if running. */
  readonly configureGit: (config: GitConfig) => Promise<void>
  /** Stores phantom-token secret bindings for SecretGateway; applies intercepts immediately if running. */
  readonly configureSecrets?: (config: Secret.SandboxSecretConfig) => Promise<void>
  /** Explicit Base-URL reverse proxy for SDKs that support `*_BASE_URL` (zero TLS MITM). */
  readonly proxySecret?: (secretID: string, upstreamPath: string, request: Request) => Promise<Response>
  readonly preview: () => PreviewTarget
}

const ExecPayload = Schema.Struct({
  argv: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  cwd: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  timeoutMs: Schema.optional(Schema.Number),
})

export const GitConfig = Schema.Struct({
  installations: Schema.Array(GitHub.InstallationID),
  repo: Schema.NullOr(GitHub.RepositoryName),
  branch: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  baseBranch: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  /** Canonical Cloudflare Artifacts repository name (e.g. `"bwf"`). */
  artifactsRepo: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  /** Isolated per-thread Artifacts fork name (e.g. `"task-thr_123"`). */
  artifactsFork: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  /** Optional explicit Artifacts remote URL (resolved automatically when omitted). */
  artifactsRemote: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
})
export type GitConfig = typeof GitConfig.Type

const EnsurePayload = Schema.Struct({
  directory: Schema.optional(Schema.String.check(Schema.isStartingWith("/workspace/"))),
  artifactsRepo: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
})

const PathPayload = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
})

const StatPayload = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
  follow: Schema.optional(Schema.Boolean),
})

const ReadPayload = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
  range: Schema.optional(Schema.Struct({ offset: Schema.Number, length: Schema.Number })),
})

const WritePayload = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
  contentBase64: Schema.String,
})

const decodeExec = Schema.decodeUnknownOption(Schema.fromJsonString(ExecPayload))
const decodeEnsure = Schema.decodeUnknownOption(Schema.fromJsonString(EnsurePayload))
const decodePath = Schema.decodeUnknownOption(Schema.fromJsonString(PathPayload))
const decodeStat = Schema.decodeUnknownOption(Schema.fromJsonString(StatPayload))
const decodeRead = Schema.decodeUnknownOption(Schema.fromJsonString(ReadPayload))
const decodeGitConfig = Schema.decodeUnknownOption(Schema.fromJsonString(GitConfig))
const decodeSecretConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Secret.SandboxSecretConfig))
const decodeWrite = Schema.decodeUnknownOption(Schema.fromJsonString(WritePayload))

const NotFoundPayload = Schema.TaggedStruct("Bwf.NotFoundError", { message: Schema.String })
const ServiceUnavailablePayload = Schema.TaggedStruct("Bwf.ServiceUnavailableError", { message: Schema.String })
const ForbiddenPayload = Schema.TaggedStruct("Bwf.ForbiddenError", { message: Schema.String })
const NotImplementedPayload = Schema.TaggedStruct("Bwf.NotImplementedError", { message: Schema.String })
const InvalidRequestPayload = Schema.TaggedStruct("Bwf.InvalidRequestError", { message: Schema.String })

type SandboxResponseBody =
  | { readonly ok: true }
  | { readonly info: AgentSandbox.FileInfo | null }
  | { readonly entries: ReadonlyArray<AgentSandbox.FileEntry> }
  | AgentSandbox.ExecResult
  | AgentSandbox.FileContent
  | typeof NotFoundPayload.Type
  | typeof ServiceUnavailablePayload.Type
  | typeof ForbiddenPayload.Type
  | typeof NotImplementedPayload.Type
  | typeof InvalidRequestPayload.Type

function json(status: number, body: SandboxResponseBody): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function decodeBase64(input: string): Uint8Array {
  const binary = atob(input)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

const INTERNAL_HOST = "sandbox.internal"
export const SANDBOX_INTERNAL_HEADER = "x-bwf-sandbox-internal"
export const SANDBOX_INTERNAL_PREFIX = "/__bwf_internal__/"
/** Requests for the stock OpenCode server in the container, by its own path after this. */
const PANEL_PREFIX = "panel/"
const CHANNEL_PREFIX = "channel/"
const SECRET_PROXY_PREFIX = "secret-proxy/"
export const RESERVED_DAEMON_PORT = 4099

export async function handleSandboxRequest(runtime: SandboxRuntime, request: Request): Promise<Response> {
  const url = new URL(request.url)

  if (url.pathname.startsWith(SANDBOX_INTERNAL_PREFIX)) {
    if (url.hostname !== INTERNAL_HOST || request.headers.get(SANDBOX_INTERNAL_HEADER) !== "1") {
      return json(404, NotFoundPayload.make({ message: "Route not found." }))
    }
    return handleInternal(runtime, url.pathname.slice(SANDBOX_INTERNAL_PREFIX.length), request)
  }

  // Live preview traffic never cold-boots an inactive container; the agent owns sandbox lifecycle.
  const target = runtime.preview()
  if (!target.running) {
    return json(503, ServiceUnavailablePayload.make({ message: "App dev server is sleeping." }))
  }

  const rawPort = request.headers.get("x-bwf-preview-port")
  const requestedPort = rawPort ? Number.parseInt(rawPort, 10) : Number.NaN
  if (requestedPort === RESERVED_DAEMON_PORT) {
    return json(403, ForbiddenPayload.make({ message: "Preview port cannot target the sandbox control daemon." }))
  }
  const port =
    Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : target.previewPort
  if (port === RESERVED_DAEMON_PORT) {
    return json(403, ForbiddenPayload.make({ message: "Preview port cannot target the sandbox control daemon." }))
  }

  const forwardedURL = new URL(request.url)
  forwardedURL.protocol = "http:"
  const forwarded = new Request(forwardedURL, request)
  return target.forwardHttp(port, forwarded)
}

async function handleInternal(runtime: SandboxRuntime, action: string, request: Request): Promise<Response> {
  if (action.startsWith(PANEL_PREFIX)) {
    return runtime.panel(request, `/${action.slice(PANEL_PREFIX.length)}${new URL(request.url).search}`)
  }
  if (action.startsWith(CHANNEL_PREFIX)) {
    return runtime.channel(request, `/${action.slice(CHANNEL_PREFIX.length)}${new URL(request.url).search}`)
  }
  if (action.startsWith(SECRET_PROXY_PREFIX)) {
    if (!runtime.proxySecret) {
      return json(501, NotImplementedPayload.make({ message: "Secret reverse proxy is not enabled." }))
    }
    const rest = action.slice(SECRET_PROXY_PREFIX.length)
    const slash = rest.indexOf("/")
    const secretID = slash === -1 ? rest : rest.slice(0, slash)
    const upstreamPath = slash === -1 ? "" : rest.slice(slash + 1)
    return runtime.proxySecret(secretID, upstreamPath, request)
  }
  if (action === "exec/attach" && request.headers.get("upgrade") === "websocket") return runtime.attachExec()

  if (request.method !== "POST") {
    return json(405, InvalidRequestPayload.make({ message: "Method not allowed." }))
  }

  if (action === "suspend") {
    await runtime.suspend()
    return json(200, { ok: true })
  }

  if (action === "destroy") {
    await runtime.destroy()
    return json(200, { ok: true })
  }

  const text = await request.text()

  if (action === "ensure") {
    const parsed = decodeEnsure(text || "{}")
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid ensure payload." }))
    await runtime.ensure(parsed.value.directory, parsed.value.artifactsRepo)
    return json(200, { ok: true })
  }

  if (action === "exec") {
    const parsed = decodeExec(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid exec payload." }))
    const result = await runtime.exec(parsed.value)
    return json(200, result)
  }

  if (action === "git/configure") {
    const parsed = decodeGitConfig(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid git payload." }))
    await runtime.configureGit(parsed.value)
    return json(200, { ok: true })
  }

  if (action === "secrets/configure") {
    if (!runtime.configureSecrets) {
      return json(501, NotImplementedPayload.make({ message: "Secret configuration is not enabled." }))
    }
    const parsed = decodeSecretConfig(text)
    if (Option.isNone(parsed))
      return json(400, InvalidRequestPayload.make({ message: "Invalid secret config payload." }))
    await runtime.configureSecrets(parsed.value)
    return json(200, { ok: true })
  }

  if (action === "fs/read") {
    const parsed = decodeRead(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid path payload." }))
    const content = await runtime.readFile(parsed.value.path, parsed.value.range)
    if (!content) return json(404, NotFoundPayload.make({ message: "File not found." }))
    return json(200, content)
  }

  if (action === "fs/stat") {
    const parsed = decodeStat(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid path payload." }))
    return json(200, { info: await runtime.statFile(parsed.value.path, parsed.value.follow) })
  }

  if (action === "fs/write") {
    const parsed = decodeWrite(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid write payload." }))
    await runtime.writeFile(parsed.value.path, decodeBase64(parsed.value.contentBase64))
    return json(200, { ok: true })
  }

  if (action === "fs/list") {
    const parsed = decodePath(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid path payload." }))
    const entries = await runtime.listDir(parsed.value.path)
    return json(200, { entries })
  }

  if (action === "fs/remove") {
    const parsed = decodePath(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid path payload." }))
    await runtime.remove(parsed.value.path)
    return json(200, { ok: true })
  }

  if (action === "fs/mkdir") {
    const parsed = decodePath(text)
    if (Option.isNone(parsed)) return json(400, InvalidRequestPayload.make({ message: "Invalid path payload." }))
    await runtime.mkdir(parsed.value.path)
    return json(200, { ok: true })
  }

  return json(404, NotFoundPayload.make({ message: "Sandbox endpoint not found." }))
}
