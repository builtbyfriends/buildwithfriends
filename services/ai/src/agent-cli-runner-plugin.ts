import { bridgeWebSocket } from "@bwf/core/sandbox/websocket"
import { Telemetry } from "@bwf/schema/telemetry"
import type { Tenant } from "@bwf/schema/tenant"
import { Plugin } from "@opencode/plugin/effect"
import type { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Match, Option, Predicate, Schema, Stream } from "effect"
import type { DurableObjectBinding, FetchableBinding } from "./adapters.js"
import { invalidRequest, notEnabled, notFound, runnerFailed } from "./refusals.js"

const AGENT_CLI_RUNNER_PACKAGE = "@bwf/agent-cli-runner"
const AGENT_CLI_RUNNER_AISDK_PACKAGE = `aisdk:${AGENT_CLI_RUNNER_PACKAGE}`
const AGENT_CLI_RUNNER_ROUTE_PREFIX = "/api/experimental/agent-cli-runner"
const AGENT_CLI_RUNNER_INTERNAL_HEADER = "x-bwf-agent-cli-runner-internal"
const CLI_OAUTH_METHOD_ID = Integration.MethodID.make("cli-oauth")
const OAUTH_POLL_INTERVAL_MS = 1500
const OAUTH_POLL_MAX_ATTEMPTS = 200

export type AgentCliRunnerProfile = "claude" | "codex" | "agy"
export type AgentCliRunnerTarget = "container" | "local"

interface CliProviderSpec {
  readonly profile: AgentCliRunnerProfile
  readonly target: AgentCliRunnerTarget
  readonly providerID: Provider.ID
  readonly modelID: Model.ID
  readonly catalogProviderID: Provider.ID
  readonly name: string
  readonly modelName: string
  readonly loginCommand: string
}

export const CLI_PROVIDER_SPECS: ReadonlyArray<CliProviderSpec> = [
  {
    profile: "claude",
    target: "container",
    providerID: Provider.ID.make("bwf-cli-claude"),
    modelID: Model.ID.make("claude-code"),
    catalogProviderID: Provider.ID.anthropic,
    name: "Claude Code (Worker)",
    modelName: "Claude Code (Default)",
    loginCommand: "claude-login",
  },
  {
    profile: "codex",
    target: "container",
    providerID: Provider.ID.make("bwf-cli-codex"),
    modelID: Model.ID.make("codex"),
    catalogProviderID: Provider.ID.openai,
    name: "Codex (Worker)",
    modelName: "Codex (Default)",
    loginCommand: "codex-login",
  },
  {
    profile: "agy",
    target: "container",
    providerID: Provider.ID.make("bwf-cli-agy"),
    modelID: Model.ID.make("agy"),
    catalogProviderID: Provider.ID.google,
    name: "Antigravity (Worker)",
    modelName: "Antigravity (Default)",
    loginCommand: "agy-login",
  },
  {
    profile: "claude",
    target: "local",
    providerID: Provider.ID.make("bwf-cli-claude-local"),
    modelID: Model.ID.make("claude-code"),
    catalogProviderID: Provider.ID.anthropic,
    name: "Claude Code (Local)",
    modelName: "Claude Code (Default)",
    loginCommand: "claude-local-login",
  },
  {
    profile: "codex",
    target: "local",
    providerID: Provider.ID.make("bwf-cli-codex-local"),
    modelID: Model.ID.make("codex"),
    catalogProviderID: Provider.ID.openai,
    name: "Codex (Local)",
    modelName: "Codex (Default)",
    loginCommand: "codex-local-login",
  },
  {
    profile: "agy",
    target: "local",
    providerID: Provider.ID.make("bwf-cli-agy-local"),
    modelID: Model.ID.make("agy"),
    catalogProviderID: Provider.ID.google,
    name: "Antigravity (Local)",
    modelName: "Antigravity (Default)",
    loginCommand: "agy-local-login",
  },
]

const SPEC_BY_PROVIDER = new Map<string, CliProviderSpec>(CLI_PROVIDER_SPECS.map((spec) => [spec.providerID, spec]))
const DISCOVERED_MODELS_KEY = "agent-cli-runner-discovered-models"

function accountProviderID(baseProviderID: Provider.ID, accountID: string): Provider.ID {
  return Provider.ID.make(`${baseProviderID}:${accountID}`)
}

function resolveProviderSpec(providerID: string):
  | {
      readonly spec: CliProviderSpec
      readonly pinnedAccountID?: string
    }
  | undefined {
  const direct = SPEC_BY_PROVIDER.get(providerID)
  if (direct) return { spec: direct }
  const sep = providerID.indexOf(":")
  if (sep <= 0) return undefined
  const base = SPEC_BY_PROVIDER.get(providerID.slice(0, sep))
  const pinnedAccountID = providerID.slice(sep + 1)
  if (!base || pinnedAccountID.length === 0) return undefined
  return { spec: base, pinnedAccountID }
}

const DiscoveredModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
})

const DiscoveredModelsResponse = Schema.Struct({
  models: Schema.Array(DiscoveredModel),
})

const StoredDiscoveredModels = Schema.Record(Schema.String, Schema.Array(DiscoveredModel))

const decodeDiscoveredModels = Schema.decodeUnknownOption(Schema.fromJsonString(DiscoveredModelsResponse))
const decodeStoredModels = Schema.decodeUnknownOption(StoredDiscoveredModels)

const CliLoginResult = Schema.Struct({
  status: Schema.Literals(["pending", "authenticated", "failed"]),
  url: Schema.optional(Schema.String),
  accountLabel: Schema.optional(Schema.String),
  output: Schema.String,
})

const AccountMeta = Schema.Struct({
  accountID: Schema.String,
  accountLabel: Schema.optional(Schema.String),
})

const decodeAccountMeta = Schema.decodeUnknownOption(AccountMeta)

export interface ActiveAccount {
  readonly accountID: string
  readonly accountLabel?: string
}

function readAccountMeta(credential: Credential.Value | undefined): ActiveAccount | undefined {
  if (!credential || credential.type !== "oauth") return undefined
  const parsed = decodeAccountMeta(credential.metadata)
  return Option.isSome(parsed) ? parsed.value : undefined
}

function queryParams(params: Readonly<Record<string, string | undefined>>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value)
  }
  const encoded = search.toString()
  return encoded.length > 0 ? `?${encoded}` : ""
}

const CliStatusResponse = Schema.Struct({
  profiles: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      installed: Schema.Boolean,
      authenticated: Schema.Boolean,
      probeStatus: Schema.optional(Schema.Literals(["ok", "timeout", "error"])),
      probeMs: Schema.optional(Schema.Number),
      owner: Schema.optional(Schema.String),
    }),
  ),
})

const decodeLoginResult = Schema.decodeUnknownOption(Schema.fromJsonString(CliLoginResult))
const decodeStatusResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CliStatusResponse))

const DirectDeltaEvent = Schema.Struct({
  text: Schema.String,
})

const DirectToolCallEvent = Schema.Struct({
  toolCallId: Schema.String,
  toolName: Schema.String,
  input: Schema.String,
})

const DirectErrorEvent = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.String),
})

const CliErrorBody = Schema.Struct({
  message: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
})

const decodeDirectDelta = Schema.decodeUnknownOption(Schema.fromJsonString(DirectDeltaEvent))
const decodeDirectToolCall = Schema.decodeUnknownOption(Schema.fromJsonString(DirectToolCallEvent))
const decodeDirectError = Schema.decodeUnknownOption(Schema.fromJsonString(DirectErrorEvent))
const decodeCliError = Schema.decodeUnknownOption(Schema.fromJsonString(CliErrorBody))

function describeFailure(status: number, raw: string): string {
  const parsed = decodeCliError(raw)
  if (Option.isSome(parsed)) {
    const msg = parsed.value.detail ?? parsed.value.message
    if (msg) return `${msg} (HTTP ${status})`
  }
  const snippet = raw.trim().slice(0, 300)
  return snippet.length > 0 ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`
}

function fetchRunnerText(stub: FetchableBinding, request: Request) {
  return Effect.tryPromise({
    try: async () => {
      const response = await stub.fetch(request)
      return { ok: response.ok, status: response.status, text: await response.text() }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  })
}
function extractCommandArgs(prompt: { readonly text: string }): string {
  return prompt.text.trim()
}

export function formatLoginReply(spec: CliProviderSpec, result: typeof CliLoginResult.Type): string {
  const command = `/${spec.profile}-login`
  if (result.status === "authenticated") {
    return `**${spec.name}** is logged in and ready.\n\nSelect **${spec.modelName}** from the model picker to start using it.`
  }
  if (result.status === "failed") {
    const detail = result.output ? `\n\n\`\`\`\n${result.output}\n\`\`\`` : ""
    return `**${spec.name}** login failed. Run \`${command}\` to try again.${detail}`
  }
  const lines = [`**${spec.name} Login**`]
  if (result.url) {
    lines.push(`Open this URL to sign in: ${result.url}`)
  }
  if (result.output) {
    lines.push("", "```", result.output, "```")
  }
  lines.push(
    "",
    `If prompted for a verification code or redirect URL, run \`${command} <code>\`. Otherwise finish in your browser and run \`/cli-status\` to confirm.`,
  )
  return lines.join("\n")
}

function runnerStub(namespace: DurableObjectBinding, tenantID: Tenant.ID): FetchableBinding {
  return namespace.get(namespace.idFromName(tenantID.toLowerCase()))
}

function internalRequest(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers)
  headers.set(AGENT_CLI_RUNNER_INTERNAL_HEADER, "1")
  return new Request(`https://agent-cli-runner.internal/__bwf_internal__/${path}`, {
    ...init,
    headers,
  })
}

interface PromptPart {
  readonly type?: string
  readonly text?: string
  readonly toolName?: string
  readonly input?: unknown
  readonly output?: unknown
}

interface PromptMessage {
  readonly role: string
  readonly content: string | ReadonlyArray<PromptPart>
}

interface CliFunctionToolInput {
  readonly type?: string
  readonly name?: string
  readonly description?: string
  readonly inputSchema?: object
}

interface CliCallOptions {
  readonly prompt: ReadonlyArray<PromptMessage>
  readonly tools?: ReadonlyArray<CliFunctionToolInput>
  readonly toolChoice?: { readonly type?: string }
  readonly abortSignal?: AbortSignal
}

function renderMessageContent(content: PromptMessage["content"]): string {
  if (Predicate.isString(content)) return content.trim()
  return content
    .flatMap((part) => {
      if (part.type === "text" && Predicate.isString(part.text)) return [part.text]
      if (part.type === "tool-call" && Predicate.isString(part.toolName)) {
        const args = Predicate.isString(part.input) ? part.input : JSON.stringify(part.input ?? {})
        return [`[tool-call:${part.toolName}] ${args}`]
      }
      if (part.type === "tool-result" && part.output !== undefined) {
        const label = Predicate.isString(part.toolName) ? `[tool:${part.toolName}] ` : "[tool] "
        const rendered = Predicate.isString(part.output) ? part.output : JSON.stringify(part.output)
        return [`${label}${rendered}`]
      }
      return []
    })
    .join("\n")
    .trim()
}

/** Extracts the latest user turn text from a LanguageModelV3 prompt array. */
export function extractLatestUserPrompt(prompt: ReadonlyArray<PromptMessage>): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const message = prompt[i]
    if (message.role !== "user") continue
    const text = renderMessageContent(message.content)
    if (text.length > 0) return text
  }
  return ""
}

interface CliPrompt {
  systemPrompt?: string
  content: string
}

/**
 * Formats the full LanguageModelV3 prompt array into `{ systemPrompt, content }` so
 * stateless per-turn CLI invocations preserve full multi-turn conversation history and system instructions.
 */
export function formatPromptForCli(prompt: ReadonlyArray<PromptMessage>): CliPrompt {
  const systemParts: Array<string> = []
  const turns: Array<{ readonly role: string; readonly text: string }> = []
  for (const message of prompt) {
    const text = renderMessageContent(message.content)
    if (text.length === 0) continue
    if (message.role === "system") {
      systemParts.push(text)
      continue
    }
    turns.push({ role: message.role, text })
  }
  const formatted: CliPrompt = { content: turns[0]?.text ?? "" }
  if (systemParts.length > 0) formatted.systemPrompt = systemParts.join("\n\n")
  if (turns.length <= 1) return formatted
  const transcript = turns
    .map((turn) => {
      const label = Match.value(turn.role).pipe(
        Match.when("assistant", () => "Assistant"),
        Match.when("tool", () => "Tool"),
        Match.orElse(() => "User"),
      )
      return `${label}:\n${turn.text}`
    })
    .join("\n\n")
  formatted.content = `Here is the conversation so far. Continue by replying to the final User message:\n\n${transcript}`
  return formatted
}

export interface AgentApiSseEvent {
  readonly event: string
  readonly data: string
}

interface ParsedSse {
  readonly events: ReadonlyArray<AgentApiSseEvent>
  readonly rest: string
}

/** Incrementally parses Server-Sent Events frames from a text stream. */
export function parseSseChunk(buffer: string): ParsedSse {
  const events: Array<AgentApiSseEvent> = []
  const frames = buffer.split(/\r?\n\r?\n/u)
  const rest = frames.pop() ?? ""
  for (const frame of frames) {
    let event = "message"
    const dataLines: Array<string> = []
    for (const line of frame.split(/\r?\n/u)) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim()
        continue
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart())
      }
    }
    if (dataLines.length > 0) {
      events.push({ event, data: dataLines.join("\n") })
    }
  }
  return { events, rest }
}

function inferCliErrorCode(explicit: string | undefined, message: string): string | undefined {
  if (explicit && explicit.length > 0 && explicit !== "unknown") {
    if (explicit === "authentication_failed" || explicit === "unauthenticated" || explicit === "unauthorized") {
      return "authentication_error"
    }
    return explicit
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

function makeCliStreamError(providerName: string, message: string, explicitCode?: string): Error {
  const error = new Error(`${providerName}: ${message}`)
  const code = inferCliErrorCode(explicitCode, message)
  return code ? Object.assign(error, { value: { code } }) : error
}

interface CliFinishReason {
  readonly unified: "stop" | "tool-calls"
  readonly raw: undefined
}

export type CliStreamPart =
  | { readonly type: "stream-start"; readonly warnings: ReadonlyArray<never> }
  | { readonly type: "text-start"; readonly id: string }
  | { readonly type: "text-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "text-end"; readonly id: string }
  | { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
  | { readonly type: "finish"; readonly finishReason: CliFinishReason; readonly usage: typeof EMPTY_USAGE }

const EMPTY_USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

const WORKSPACE_PATH_PATTERN = /\/workspace\/[A-Za-z0-9_-]+\/workspace\b/u

/**
 * Translates an OpenCode `LanguageModelV3` turn into streaming SSE calls
 * on the tenant's `AgentCliRunnerDO`.
 */
export function makeAgentCliRunnerLanguageModel(
  spec: CliProviderSpec,
  stub: FetchableBinding,
  selectedModelID: string = spec.modelID,
  getAccountID?: () => string | undefined,
  getActiveUserID?: () => string | undefined,
  getDefaultArtifactsRepo?: () => string | undefined,
) {
  const cliModel = selectedModelID === spec.modelID ? undefined : selectedModelID
  const doStream = async (options: CliCallOptions) => {
    const formatted = formatPromptForCli(options.prompt)
    const workspaceDir = formatted.systemPrompt ? WORKSPACE_PATH_PATTERN.exec(formatted.systemPrompt)?.[0] : undefined
    const artifactsRepo = getDefaultArtifactsRepo?.()
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const textID = crypto.randomUUID()
    const accountID = getAccountID?.()
    const userID = getActiveUserID?.()

    const streamHeaders = new Headers({ "content-type": "application/json" })
    if (userID) streamHeaders.set("x-bwf-user-id", userID)
    const streamQs = queryParams({ target: spec.target })
    const stream = new ReadableStream<CliStreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const run = async () => {
          const response = await stub.fetch(
            internalRequest(`cli/${spec.profile}/stream${streamQs}`, {
              method: "POST",
              headers: streamHeaders,
              body: JSON.stringify({
                content: formatted.content,
                model: cliModel || undefined,
                accountID: accountID || undefined,
                userID: userID || undefined,
                systemPrompt: formatted.systemPrompt,
                ...(workspaceDir ? { cwd: workspaceDir } : null),
                ...(artifactsRepo ? { artifactsRepo } : null),
              }),
              signal,
            }),
          )
          if (!response.ok || !response.body) {
            const detail = await response.text().catch(() => "")
            const message = describeFailure(response.status, detail)
            const explicitCode =
              response.status === 401 || response.status === 403
                ? "authentication_error"
                : response.status === 429
                  ? "rate_limit"
                  : response.status === 503 && /not installed|not connected/i.test(message)
                    ? "invalid_request"
                    : response.status >= 400 && response.status < 500
                      ? "invalid_request"
                      : undefined
            console.error("[agent-cli-runner-plugin] stream rejected", {
              profile: spec.profile,
              model: selectedModelID,
              status: response.status,
              code: explicitCode,
              message: message.slice(0, 500),
            })
            throw makeCliStreamError(spec.name, message, explicitCode)
          }

          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""
          let startedText = false
          let emittedToolCall = false

          const finish = () => {
            if (startedText) {
              controller.enqueue({ type: "text-end", id: textID })
              startedText = false
            }
            controller.enqueue({
              type: "finish",
              finishReason: { unified: emittedToolCall ? "tool-calls" : "stop", raw: undefined },
              usage: EMPTY_USAGE,
            })
            controller.close()
          }

          while (true) {
            const next = await reader.read()
            if (next.done) break
            const chunk: unknown = next.value
            if (!ArrayBuffer.isView(chunk)) continue
            buffer += decoder.decode(chunk, { stream: true })
            const parsed = parseSseChunk(buffer)
            buffer = parsed.rest

            for (const evt of parsed.events) {
              if (evt.event === "delta") {
                const delta = decodeDirectDelta(evt.data)
                if (Option.isNone(delta) || delta.value.text.length === 0) continue
                if (!startedText) {
                  controller.enqueue({ type: "text-start", id: textID })
                  startedText = true
                }
                controller.enqueue({ type: "text-delta", id: textID, delta: delta.value.text })
                continue
              }

              if (evt.event === "tool_call") {
                const call = decodeDirectToolCall(evt.data)
                if (Option.isNone(call)) continue
                if (startedText) {
                  controller.enqueue({ type: "text-end", id: textID })
                  startedText = false
                }
                emittedToolCall = true
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: call.value.toolCallId,
                  toolName: call.value.toolName,
                  input: call.value.input,
                })
                continue
              }

              if (evt.event === "error") {
                const err = decodeDirectError(evt.data)
                const msg = Option.isSome(err) ? err.value.message : evt.data
                const code = Option.isSome(err) ? err.value.code : undefined
                const resolvedCode = inferCliErrorCode(code, msg)
                console.error("[agent-cli-runner-plugin] stream error", {
                  profile: spec.profile,
                  model: selectedModelID,
                  code: resolvedCode,
                  message: msg.slice(0, 500),
                })
                await reader.cancel()
                throw makeCliStreamError(spec.name, msg, resolvedCode)
              }

              if (evt.event === "done") {
                finish()
                // Drain remaining bytes so the upstream Worker response closes cleanly instead of logging outcome="canceled".
                let drain = await reader.read()
                while (!drain.done) drain = await reader.read()
                return
              }
            }
          }

          finish()
        }

        void run().catch((error: unknown) => {
          if (!signal.aborted) controller.error(error)
        })
      },
      cancel() {
        abort.abort()
      },
    })

    return { stream }
  }

  return {
    specificationVersion: "v3" as const,
    provider: spec.providerID,
    modelId: selectedModelID,
    supportedUrls: {},
    doStream,
    async doGenerate(options: CliCallOptions) {
      const { stream } = await doStream(options)
      const reader = stream.getReader()
      const textParts: Array<string> = []
      const content: Array<
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string }
      > = []
      let finishReason: CliFinishReason = {
        unified: "stop",
        raw: undefined,
      }
      while (true) {
        const next = await reader.read()
        if (next.done) break
        const part = next.value
        if (part.type === "text-delta") {
          textParts.push(part.delta)
        }
        if (part.type === "tool-call") {
          if (textParts.length > 0) {
            content.push({ type: "text", text: textParts.join("") })
            textParts.length = 0
          }
          content.push({
            type: "tool-call",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: part.input,
          })
        }
        if (part.type === "finish" && part.finishReason) {
          finishReason = part.finishReason
        }
      }
      if (textParts.length > 0) {
        content.push({ type: "text", text: textParts.join("") })
      }
      return {
        content,
        finishReason,
        usage: EMPTY_USAGE,
        warnings: [],
      }
    },
  }
}

export interface AgentCliRunnerPluginOptions {
  readonly tenantID: Tenant.ID
  readonly agentCliRunner: DurableObjectBinding
  readonly getActiveUserID?: () => string | undefined
  readonly getDefaultArtifactsRepo?: () => string | undefined
  /** The account in use of each CLI provider, kept up to date here so that the status route can check that sign-in. */
  readonly activeAccounts?: Map<string, ActiveAccount | undefined>
}

function buildDynamicModels(
  spec: CliProviderSpec,
  catalogModels: ReadonlyMap<string, Model.Info> | undefined,
  discovered: ReadonlyArray<typeof DiscoveredModel.Type> | undefined,
  providerID: Provider.ID = spec.providerID,
): ReadonlyArray<Model.Info> {
  const result = new Map<string, Model.Info>()
  const fallback = Model.Info.default(providerID, spec.modelID)
  result.set(spec.modelID, {
    ...fallback,
    name: spec.modelName,
    package: AGENT_CLI_RUNNER_AISDK_PACKAGE,
    enabled: true,
  })

  if (discovered && discovered.length > 0) {
    for (const item of discovered) {
      const modelID = Model.ID.make(item.id)
      const inherited = catalogModels?.get(modelID)
      const base = inherited ?? Model.Info.default(providerID, modelID)
      result.set(
        item.id,
        Object.assign({}, base, {
          id: modelID,
          modelID,
          providerID,
          name: item.name,
          package: AGENT_CLI_RUNNER_AISDK_PACKAGE,
          cost: [],
          enabled: true,
        }),
      )
    }
    return [...result.values()]
  }

  if (catalogModels) {
    for (const model of catalogModels.values()) {
      if (!model.enabled || model.status === "deprecated") continue
      if (model.type !== undefined && model.type !== "chat") continue
      result.set(
        model.id,
        Object.assign({}, model, {
          providerID,
          package: AGENT_CLI_RUNNER_AISDK_PACKAGE,
          cost: [],
        }),
      )
    }
  }

  return [...result.values()]
}

/**
 * OpenCode Effect plugin piping `claude`, `codex`, and `agy` from the tenant's
 * `AgentCliRunnerDO` (cloud container and local desktop tunnels) into the BWF model picker.
 */
export function makeAgentCliRunnerPlugin(options: AgentCliRunnerPluginOptions) {
  return Plugin.define({
    id: "bwf.agent-cli-runner",
    effect: Effect.fn("BwfAgentCliRunner.Plugin")(function* (ctx) {
      const stub = runnerStub(options.agentCliRunner, options.tenantID)
      const saved = decodeStoredModels(yield* ctx.storage.get(DISCOVERED_MODELS_KEY))
      const discoveredByProfile: Record<string, ReadonlyArray<typeof DiscoveredModel.Type>> = Option.isSome(saved)
        ? { ...saved.value }
        : {}
      const activeAccountByProvider = options.activeAccounts ?? new Map<string, ActiveAccount | undefined>()
      const accountsByProvider = new Map<string, ReadonlyArray<ActiveAccount>>()
      const tunnelOwnerByProfile = new Map<AgentCliRunnerProfile, string>()

      const syncActiveAccount = (spec: CliProviderSpec, reload = true) =>
        Effect.gen(function* () {
          const integrationID = Integration.ID.make(spec.providerID)
          const activeConn = yield* ctx.integration.connection.active(integrationID).pipe(Effect.option)
          const resolved =
            Option.isSome(activeConn) && activeConn.value
              ? yield* ctx.integration.connection.resolve(activeConn.value).pipe(Effect.option)
              : Option.none()
          const next = Option.isSome(resolved) ? readAccountMeta(resolved.value) : undefined

          // Also collect all connected accounts on this integration so each chat can pin account | provider | model.
          const integrations = yield* ctx.integration.list().pipe(Effect.option)
          const entry = Option.isSome(integrations)
            ? integrations.value.data.find((item) => item.id === integrationID)
            : undefined
          const allAccounts: Array<ActiveAccount> = []
          const seenIDs = new Set<string>()
          if (entry?.connections) {
            for (const conn of entry.connections) {
              const cred = yield* ctx.integration.connection.resolve(conn).pipe(Effect.option)
              const meta = Option.isSome(cred) ? readAccountMeta(cred.value) : undefined
              if (meta && !seenIDs.has(meta.accountID)) {
                seenIDs.add(meta.accountID)
                allAccounts.push(meta)
              }
            }
          }
          if (next && !seenIDs.has(next.accountID)) {
            allAccounts.push(next)
          }

          const prev = activeAccountByProvider.get(spec.providerID)
          const prevList = accountsByProvider.get(spec.providerID) ?? []
          const activeChanged = prev?.accountID !== next?.accountID || prev?.accountLabel !== next?.accountLabel
          const listChanged = JSON.stringify(prevList) !== JSON.stringify(allAccounts)
          if (!activeChanged && !listChanged) return
          activeAccountByProvider.set(spec.providerID, next)
          accountsByProvider.set(spec.providerID, allAccounts)
          if (reload) yield* ctx.provider.reload()
        })

      const activeUserHeaders = (): Record<string, string> => {
        const userID = options.getActiveUserID?.()
        return userID ? { "x-bwf-user-id": userID } : {}
      }

      const refreshDiscoveredModels = (spec: CliProviderSpec, accountID?: string) =>
        Effect.gen(function* () {
          const qs = queryParams({ account: accountID, target: spec.target })
          const response = yield* Effect.tryPromise(() =>
            stub.fetch(
              internalRequest(`cli/${spec.profile}/models${qs}`, { method: "GET", headers: activeUserHeaders() }),
            ),
          ).pipe(Effect.option)
          if (Option.isNone(response) || !response.value.ok) return
          const raw = yield* Effect.tryPromise(() => response.value.text()).pipe(Effect.option)
          if (Option.isNone(raw)) return
          const parsed = decodeDiscoveredModels(raw.value)
          if (Option.isNone(parsed)) return
          if (JSON.stringify(discoveredByProfile[spec.profile] ?? []) === JSON.stringify(parsed.value.models)) return
          discoveredByProfile[spec.profile] = parsed.value.models
          yield* ctx.storage.set(DISCOVERED_MODELS_KEY, discoveredByProfile)
          yield* ctx.provider.reload()
        })

      yield* ctx.integration.transform((editor) => {
        for (const spec of CLI_PROVIDER_SPECS) {
          const integrationID = Integration.ID.make(spec.providerID)
          editor.update(integrationID, (integration) => {
            integration.name = spec.name
          })
          editor.method.update({
            integrationID,
            method: {
              id: CLI_OAUTH_METHOD_ID,
              type: "oauth",
              label: `Sign in with ${spec.name}`,
            },
            label: (credential) => readAccountMeta(credential)?.accountLabel,
            authorize: () =>
              Effect.gen(function* () {
                const accountID = crypto.randomUUID().replaceAll("-", "").slice(0, 12)
                const accountQs = queryParams({ account: accountID, target: spec.target })
                const started = yield* fetchRunnerText(
                  stub,
                  internalRequest(`cli/${spec.profile}/login/start${accountQs}`, {
                    method: "POST",
                    headers: activeUserHeaders(),
                  }),
                )
                if (!started.ok) {
                  return yield* Effect.fail(new Error(describeFailure(started.status, started.text)))
                }
                const parsed = decodeLoginResult(started.text)
                if (Option.isNone(parsed)) {
                  return yield* Effect.fail(new Error(`Unexpected login response from ${spec.name}.`))
                }
                if (parsed.value.status === "failed") {
                  return yield* Effect.fail(new Error(parsed.value.output || `${spec.name} login failed.`))
                }
                const makeCredential = (detectedLabel?: string): Credential.OAuth => {
                  const accountLabel = detectedLabel ?? `account-${accountID.slice(0, 6)}`
                  const nextAccount = { accountID, accountLabel }
                  activeAccountByProvider.set(spec.providerID, nextAccount)
                  const existing = accountsByProvider.get(spec.providerID) ?? []
                  if (!existing.some((entry) => entry.accountID === accountID)) {
                    accountsByProvider.set(spec.providerID, [...existing, nextAccount])
                  }
                  return {
                    type: "oauth",
                    methodID: CLI_OAUTH_METHOD_ID,
                    access: "agent-cli-runner",
                    refresh: "",
                    expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
                    metadata: { accountID, accountLabel },
                  }
                }
                if (parsed.value.status === "authenticated") {
                  yield* refreshDiscoveredModels(spec, accountID)
                  return {
                    url: parsed.value.url ?? "https://buildwithfriends.dev",
                    instructions: `${spec.name} is already signed in.`,
                    mode: "auto" as const,
                    callback: Effect.succeed(makeCredential(parsed.value.accountLabel)),
                  }
                }
                const callback: Effect.Effect<Credential.OAuth, unknown> = Effect.gen(function* () {
                  for (let attempt = 0; attempt < OAUTH_POLL_MAX_ATTEMPTS; attempt++) {
                    yield* Effect.sleep(`${OAUTH_POLL_INTERVAL_MS} millis`)
                    const polled = yield* fetchRunnerText(
                      stub,
                      internalRequest(`cli/${spec.profile}/login/poll${accountQs}`, {
                        method: "GET",
                        headers: activeUserHeaders(),
                      }),
                    )
                    if (!polled.ok) continue
                    const state = decodeLoginResult(polled.text)
                    if (Option.isNone(state)) continue
                    if (state.value.status === "authenticated") {
                      const cred = makeCredential(state.value.accountLabel)
                      yield* refreshDiscoveredModels(spec, accountID)
                      yield* ctx.provider.reload()
                      return cred
                    }
                    if (state.value.status === "failed") {
                      return yield* Effect.fail(new Error(state.value.output || `${spec.name} login failed.`))
                    }
                  }
                  return yield* Effect.fail(new Error(`${spec.name} login timed out.`))
                })
                return {
                  url: parsed.value.url ?? "https://buildwithfriends.dev",
                  instructions:
                    parsed.value.output ||
                    `Complete sign-in in your browser, or paste the redirect URL / verification code below.`,
                  mode: "auto" as const,
                  callback,
                  submit: (redirect: string) =>
                    Effect.gen(function* () {
                      const submitted = yield* fetchRunnerText(
                        stub,
                        internalRequest(`cli/${spec.profile}/login/input${accountQs}`, {
                          method: "POST",
                          headers: { "content-type": "application/json", ...activeUserHeaders() },
                          body: JSON.stringify({ text: redirect }),
                        }),
                      )
                      if (!submitted.ok) {
                        return yield* Effect.fail(new Error(describeFailure(submitted.status, submitted.text)))
                      }
                      const state = decodeLoginResult(submitted.text)
                      if (Option.isSome(state) && state.value.status === "failed") {
                        return yield* Effect.fail(new Error(state.value.output || "Invalid code or redirect URL."))
                      }
                    }),
                }
              }),
            revoke: (credential) => {
              const meta = readAccountMeta(credential)
              return fetchRunnerText(
                stub,
                internalRequest("auth/logout", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    profile: spec.profile,
                    accountID: meta?.accountID,
                  }),
                }),
              ).pipe(Effect.andThen(syncActiveAccount(spec)), Effect.asVoid)
            },
          })
        }
      })

      for (const spec of CLI_PROVIDER_SPECS) {
        yield* syncActiveAccount(spec, false)
      }

      // Keep the active account badge in the model picker and composer pill in sync when accounts are switched in /connect.
      yield* ctx.event.subscribe({ types: ["credential.switched", "credential.updated"] }).pipe(
        Stream.runForEach((event) => {
          // SAFETY: both events name their integration; one that doesn't is ignored below.
          const integrationID = (event.data as { readonly integrationID?: string }).integrationID
          const spec = integrationID ? SPEC_BY_PROVIDER.get(integrationID) : undefined
          return spec ? syncActiveAccount(spec) : Effect.void
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

      yield* ctx.provider.transform((editor) => {
        for (const spec of CLI_PROVIDER_SPECS) {
          const catalog = editor.get(spec.catalogProviderID)?.models
          const accounts = accountsByProvider.get(spec.providerID) ?? []
          const activeLabel =
            activeAccountByProvider.get(spec.providerID)?.accountLabel ??
            (spec.target === "local" ? tunnelOwnerByProfile.get(spec.profile) : undefined)
          editor.add({
            info: Object.assign({}, Provider.Info.empty(spec.providerID), {
              name: activeLabel ? `${spec.name} · ${activeLabel}` : spec.name,
              integrationID: Integration.ID.make(spec.providerID),
              activation: "enabled" as const,
              package: AGENT_CLI_RUNNER_AISDK_PACKAGE,
            }),
            models: buildDynamicModels(spec, catalog, discoveredByProfile[spec.profile]),
          })
          // When multiple accounts are signed into the same provider, expose each as its own
          // selectable provider (`<providerID>:<accountID>`) so each chat binds `account | provider | model`.
          if (accounts.length > 1) {
            for (const account of accounts) {
              const scopedID = accountProviderID(spec.providerID, account.accountID)
              const label = account.accountLabel ?? account.accountID.slice(0, 6)
              editor.add({
                info: Object.assign({}, Provider.Info.empty(scopedID), {
                  name: `${spec.name} · ${label}`,
                  integrationID: Integration.ID.make(spec.providerID),
                  activation: "enabled" as const,
                  package: AGENT_CLI_RUNNER_AISDK_PACKAGE,
                }),
                models: buildDynamicModels(spec, catalog, discoveredByProfile[spec.profile], scopedID),
              })
            }
          }
        }
      })

      yield* ctx.aisdk.hook("sdk", (evt) =>
        Effect.sync(() => {
          if (evt.package !== AGENT_CLI_RUNNER_PACKAGE) return
          const resolved = resolveProviderSpec(evt.model.providerID)
          if (!resolved) return
          const { spec, pinnedAccountID } = resolved
          evt.sdk = {
            languageModel: (modelID: string) =>
              makeAgentCliRunnerLanguageModel(
                spec,
                stub,
                modelID,
                () => pinnedAccountID ?? activeAccountByProvider.get(spec.providerID)?.accountID,
                options.getActiveUserID,
                options.getDefaultArtifactsRepo,
              ),
          }
        }),
      )

      yield* ctx.command.transform((editor) => {
        for (const spec of CLI_PROVIDER_SPECS) {
          editor.add({
            name: spec.loginCommand,
            description: `Sign in to ${spec.name} (or submit a login code: /${spec.loginCommand} <code>)`,
            execute: Effect.fn(`BwfAgentCliRunner.${spec.loginCommand}`)(function* (invocation) {
              const arg = extractCommandArgs(invocation.prompt)
              const qs = queryParams({ target: spec.target })
              const req =
                arg.length > 0
                  ? internalRequest(`cli/${spec.profile}/login/input${qs}`, {
                      method: "POST",
                      headers: { "content-type": "application/json", ...activeUserHeaders() },
                      body: JSON.stringify({ text: arg }),
                    })
                  : internalRequest(`cli/${spec.profile}/login/start${qs}`, {
                      method: "POST",
                      headers: activeUserHeaders(),
                    })
              const fetched = yield* fetchRunnerText(stub, req).pipe(
                Effect.map((value) => ({ ok: true as const, value })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              )
              if (!fetched.ok) {
                yield* ctx.session.synthetic({
                  sessionID: invocation.sessionID,
                  text: `**${spec.name}** login failed to reach CLI runner: ${fetched.error}`,
                  resume: false,
                })
                return
              }
              const parsed = decodeLoginResult(fetched.value.text)
              if (Option.isSome(parsed) && parsed.value.status === "authenticated") {
                yield* refreshDiscoveredModels(spec)
              }
              const text = Option.isSome(parsed)
                ? formatLoginReply(spec, parsed.value)
                : `**${spec.name}** login failed: ${describeFailure(fetched.value.status, fetched.value.text)}`
              yield* ctx.session.synthetic({
                sessionID: invocation.sessionID,
                text,
                resume: false,
              })
            }),
          })
        }

        editor.add({
          name: "cli-status",
          description: "Show login status and refresh models for Remote Worker and Local CLIs",
          execute: Effect.fn("BwfAgentCliRunner.cliStatus")(function* (invocation) {
            const [workerRes, localRes] = yield* Effect.all([
              fetchRunnerText(stub, internalRequest("status?target=container", { method: "GET" })).pipe(
                Effect.map((value) => ({ ok: true as const, value })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              ),
              fetchRunnerText(
                stub,
                internalRequest("status?target=local", { method: "GET", headers: activeUserHeaders() }),
              ).pipe(
                Effect.map((value) => ({ ok: true as const, value })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              ),
            ])

            const sections: Array<string> = []
            const renderSection = (title: string, res: typeof workerRes, loginSuffix: string, isLocal: boolean) =>
              Effect.gen(function* () {
                if (!res.ok) {
                  sections.push(`**${title}**: unreachable (${res.error})`)
                  return
                }
                if (!res.value.ok) {
                  sections.push(`**${title}**: ${describeFailure(res.value.status, res.value.text)}`)
                  return
                }
                const parsed = decodeStatusResponse(res.value.text)
                if (Option.isNone(parsed)) {
                  sections.push(`**${title}**: unexpected status response`)
                  return
                }
                let ownerChanged = false
                for (const item of parsed.value.profiles) {
                  if (item.id === "claude" || item.id === "codex" || item.id === "agy") {
                    if (isLocal) {
                      const nextOwner = item.owner
                      if (nextOwner && tunnelOwnerByProfile.get(item.id) !== nextOwner) {
                        tunnelOwnerByProfile.set(item.id, nextOwner)
                        ownerChanged = true
                      } else if (!nextOwner && tunnelOwnerByProfile.delete(item.id)) {
                        ownerChanged = true
                      }
                    }
                    const spec = CLI_PROVIDER_SPECS.find(
                      (s) => s.profile === item.id && s.target === (isLocal ? "local" : "container"),
                    )
                    if (spec && (item.authenticated || activeAccountByProvider.get(spec.providerID)?.accountID)) {
                      yield* refreshDiscoveredModels(spec, activeAccountByProvider.get(spec.providerID)?.accountID)
                    }
                  }
                }
                if (ownerChanged) yield* ctx.provider.reload()
                sections.push(
                  [
                    `**${title}**`,
                    ...parsed.value.profiles.map((item) => {
                      const who = item.owner
                      const via = who ? ` via ${who}` : ""
                      const state = !item.installed
                        ? "not installed"
                        : item.authenticated
                          ? `logged in${via} (ready in model picker)`
                          : `not logged in — run \`/${item.id}${loginSuffix}\``
                      return `- **${item.label}**: ${state}`
                    }),
                  ].join("\n"),
                )
              })

            yield* renderSection("Remote Worker CLIs", workerRes, "-login", false)
            yield* renderSection("Local Desktop CLIs", localRes, "-local-login", true)

            yield* ctx.session.synthetic({
              sessionID: invocation.sessionID,
              text: sections.join("\n\n"),
              resume: false,
            })
          }),
        })

        editor.add({
          name: "cli-logout",
          description: "Sign out of a CLI agent (/cli-logout claude|codex|agy, or all if omitted)",
          execute: Effect.fn("BwfAgentCliRunner.cliLogout")(function* (invocation) {
            const arg = extractCommandArgs(invocation.prompt)
            const profile = arg === "claude" || arg === "codex" || arg === "agy" ? arg : undefined
            const fetched = yield* fetchRunnerText(
              stub,
              internalRequest("auth/logout", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(profile ? { profile } : {}),
              }),
            ).pipe(
              Effect.map((value) => ({ ok: true as const, value })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            )
            const text = !fetched.ok
              ? `Failed to sign out: ${fetched.error}`
              : !fetched.value.ok
                ? `Failed to sign out: ${describeFailure(fetched.value.status, fetched.value.text)}`
                : profile
                  ? `Signed out of **${profile}** CLI.`
                  : "Signed out of all CLI agents."
            yield* ctx.session.synthetic({
              sessionID: invocation.sessionID,
              text,
              resume: false,
            })
          }),
        })
      })
    }),
  })
}

/**
 * What the worker says about the sign-in that each CLI answers with. A sign-in from Settings has a home of its own there,
 * so a plain status, which looks at the shared home, would call it signed out.
 */
async function activeAccountsStatus(
  stub: FetchableBinding,
  headers: Headers,
  activeAccounts: ReadonlyMap<string, ActiveAccount | undefined>,
  tenantID: Tenant.ID,
  traceId?: string,
): Promise<Response> {
  const accountOf = (profile: string) => {
    const spec = CLI_PROVIDER_SPECS.find((item) => item.profile === profile && item.target === "container")
    return spec ? activeAccounts.get(spec.providerID)?.accountID : undefined
  }
  const statusOf = (account?: string) =>
    stub.fetch(internalRequest(`status${queryParams({ target: "container", account })}`, { method: "GET", headers }))
  // The first one starts the worker when it rests, so that the others find it running.
  const shared = await statusOf()
  if (!shared.ok) return shared
  const parsed = decodeStatusResponse(await shared.text())
  if (Option.isNone(parsed)) {
    return runnerFailed("Unexpected status from the CLI runner.")
  }
  const profiles = await Promise.all(
    parsed.value.profiles.map(async (item) => {
      const account = accountOf(item.id)
      if (!account) return item
      const own = await statusOf(account)
      const answer = own.ok ? decodeStatusResponse(await own.text()) : Option.none()
      const found = Option.isSome(answer) ? answer.value.profiles.find((entry) => entry.id === item.id) : undefined
      if (!found || !found.authenticated || (found.probeStatus && found.probeStatus !== "ok")) {
        const state = !found ? "unreachable" : !found.authenticated ? "expired" : "degraded"
        const reason = !found
          ? own.ok
            ? "missing_profile"
            : `http_${own.status}`
          : found.probeStatus && found.probeStatus !== "ok"
            ? found.probeStatus
            : "unauthenticated"
        console.warn(
          JSON.stringify({
            _time: new Date().toISOString(),
            event_name: "agent.provider.status",
            domain: "agent",
            signal_kind: "event",
            sensitivity: "technical",
            tenant_id: tenantID,
            workspace_id: tenantID,
            severity: "warn",
            outcome: found?.probeStatus === "timeout" ? "timeout" : "error",
            error_code: `cli_active_account_${state}`,
            trace_id: traceId,
            duration_ms: found?.probeMs,
            attrs: {
              provider: item.id,
              state,
              target: "cloud",
              reason,
              probe_status: found?.probeStatus ?? (own.ok ? "ok" : "error"),
              probe_ms: found?.probeMs,
            },
          }),
        )
      }
      // Without an answer about this sign-in, nothing is said about it.
      return found ?? { id: item.id, label: item.label, installed: item.installed }
    }),
  )
  return Response.json({ profiles, accounts: "active" })
}

/**
 * Proxies `/api/experimental/agent-cli-runner/*` requests (status, auth snapshot/logout, and
 * multiplayer `tmux` login/interactive PTY WebSockets) directly to the tenant's `AgentCliRunnerDO`.
 */
export async function routeAgentCliRunnerRequest(
  namespace: DurableObjectBinding | undefined,
  tenantID: Tenant.ID,
  request: Request,
  activeAccounts: ReadonlyMap<string, ActiveAccount | undefined> = new Map(),
): Promise<Response | undefined> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith(`${AGENT_CLI_RUNNER_ROUTE_PREFIX}/`)) return undefined
  if (!namespace) {
    return notEnabled("CLI runner is not enabled.", 503)
  }

  const stub = runnerStub(namespace, tenantID)
  const subpath = url.pathname.slice(AGENT_CLI_RUNNER_ROUTE_PREFIX.length + 1)
  const userID = request.headers.get("x-bwf-user-id")
  const userName = request.headers.get("x-bwf-user-name")
  const traceparent = request.headers.get(Telemetry.TRACEPARENT_HEADER)
  const userHeaders = new Headers()
  if (userID) userHeaders.set("x-bwf-user-id", userID)
  if (userName) userHeaders.set("x-bwf-user-name", userName)
  if (traceparent) userHeaders.set(Telemetry.TRACEPARENT_HEADER, traceparent)

  if (subpath === "status" && request.method === "GET") {
    if (url.searchParams.get("target") === "container" && url.searchParams.get("accounts") === "active") {
      const traceId = Telemetry.parseTraceparent(traceparent)?.traceId
      return activeAccountsStatus(stub, userHeaders, activeAccounts, tenantID, traceId)
    }
    return stub.fetch(internalRequest(`status${url.search}`, { method: "GET", headers: userHeaders }))
  }

  if (subpath === "auth/snapshot" && request.method === "POST") {
    return stub.fetch(internalRequest("auth/snapshot", { method: "POST" }))
  }

  if (subpath === "auth/logout" && request.method === "POST") {
    return stub.fetch(
      internalRequest("auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: await request.text(),
      }),
    )
  }

  if (subpath === "tunnel") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      const refusal = invalidRequest("Expected a WebSocket upgrade.", 426)
      refusal.headers.set("upgrade", "websocket")
      return refusal
    }
    userHeaders.set("upgrade", "websocket")
    const upstream = await stub.fetch(internalRequest("tunnel", { headers: userHeaders }))
    if (!upstream.webSocket) return upstream
    return bridgeWebSocket(upstream.webSocket)
  }

  const ptyMatch = /^([^/]+)\/(login|pty)$/u.exec(subpath)
  if (ptyMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const upstream = await stub.fetch(
      internalRequest(`cli/${ptyMatch[1]}/${ptyMatch[2]}${url.search}`, {
        headers: { upgrade: "websocket" },
      }),
    )
    if (!upstream.webSocket) return upstream
    return bridgeWebSocket(upstream.webSocket)
  }

  return notFound("CLI runner route not found.")
}
