import { BwfError } from "@bwf/schema/error"
import { Option, Schema } from "effect"
import { parseCliProfileID } from "./profiles.js"
import type { CliProfileID } from "./profiles.js"

export const AGENT_CLI_RUNNER_INTERNAL_HOST = "agent-cli-runner.internal"
export const AGENT_CLI_RUNNER_INTERNAL_HEADER = "x-bwf-agent-cli-runner-internal"
export const AGENT_CLI_RUNNER_INTERNAL_PREFIX = "/__bwf_internal__/"

export interface CliProfileStatus {
  readonly id: CliProfileID
  readonly label: string
  readonly installed: boolean
  readonly authenticated: boolean
  readonly probeStatus?: "ok" | "timeout" | "error"
  readonly probeMs?: number
  readonly owner?: string
}

export interface TunnelOwner {
  readonly userID?: string
  readonly name?: string
}

export interface CliLoginResult {
  readonly status: "pending" | "authenticated" | "failed"
  readonly url?: string
  readonly accountLabel?: string
  readonly output: string
}

export interface DiscoveredCliModel {
  readonly id: string
  readonly name: string
}

export interface ByoRunnerStatus {
  readonly enabled: boolean
  readonly url: string | null
  readonly runners?: ReadonlyArray<string>
  readonly tunnelConnected?: boolean
}

export interface CliToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Schema.JsonObject
}

export type AgentCliRunnerTarget = "auto" | "local" | "container"

export function parseAgentCliRunnerTarget(raw: string | null | undefined): AgentCliRunnerTarget {
  if (raw === "local" || raw === "container") return raw
  return "auto"
}

export interface CliStreamInput {
  readonly content: string
  readonly model?: string
  readonly accountID?: string
  readonly userID?: string
  readonly target?: AgentCliRunnerTarget
  readonly systemPrompt?: string
  readonly tools?: ReadonlyArray<CliToolDefinition>
  readonly cwd?: string
  readonly artifactsRepo?: string
}

export interface AgentCliRunnerRuntime {
  readonly status: (
    userID?: string,
    target?: AgentCliRunnerTarget,
    accountID?: string,
  ) => Promise<ReadonlyArray<CliProfileStatus>>
  readonly getByo: () => Promise<ByoRunnerStatus>
  readonly setByo: (url: string | null, token?: string) => Promise<ByoRunnerStatus>
  readonly listModels: (
    profile: CliProfileID,
    accountID?: string,
    target?: AgentCliRunnerTarget,
    userID?: string,
  ) => Promise<ReadonlyArray<DiscoveredCliModel>>
  readonly streamPrompt: (profile: CliProfileID, input: CliStreamInput, request: Request) => Promise<Response>
  readonly attachPty: (profile: CliProfileID, mode: "login" | "interactive", accountID?: string) => Promise<Response>
  readonly attachTunnel: (owner?: TunnelOwner) => Promise<Response>
  readonly startLogin: (
    profile: CliProfileID,
    accountID?: string,
    target?: AgentCliRunnerTarget,
    userID?: string,
  ) => Promise<CliLoginResult>
  readonly submitLoginInput: (
    profile: CliProfileID,
    text: string,
    accountID?: string,
    target?: AgentCliRunnerTarget,
    userID?: string,
  ) => Promise<CliLoginResult>
  readonly pollLogin: (
    profile: CliProfileID,
    accountID?: string,
    target?: AgentCliRunnerTarget,
    userID?: string,
  ) => Promise<CliLoginResult>
  readonly snapshotAuth: (accountID?: string) => Promise<void>
  readonly logout: (profile?: CliProfileID, accountID?: string) => Promise<void>
  readonly suspend: () => Promise<void>
  readonly destroy: () => Promise<void>
}

const ToolDefinitionSchema = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  description: Schema.optional(Schema.String),
  inputSchema: Schema.optional(Schema.JsonObject),
})

const StreamPayload = Schema.Struct({
  content: Schema.String.check(Schema.isNonEmpty()),
  model: Schema.optional(Schema.String),
  accountID: Schema.optional(Schema.String),
  userID: Schema.optional(Schema.String),
  target: Schema.optional(Schema.Literals(["auto", "local", "container"])),
  systemPrompt: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Array(ToolDefinitionSchema)),
  cwd: Schema.optional(Schema.String),
  artifactsRepo: Schema.optional(Schema.String),
})

const LoginInputPayload = Schema.Struct({
  text: Schema.String.check(Schema.isNonEmpty()),
})

const LogoutPayload = Schema.Struct({
  profile: Schema.optional(Schema.String),
  accountID: Schema.optional(Schema.String),
})

const ByoPayload = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  token: Schema.optional(Schema.String),
})

const decodeStream = Schema.decodeUnknownOption(Schema.fromJsonString(StreamPayload))
const decodeLoginInput = Schema.decodeUnknownOption(Schema.fromJsonString(LoginInputPayload))
const decodeLogout = Schema.decodeUnknownOption(Schema.fromJsonString(LogoutPayload))
const decodeByo = Schema.decodeUnknownOption(Schema.fromJsonString(ByoPayload))

const NotFoundErrorPayload = Schema.TaggedStruct("Bwf.NotFoundError", { message: Schema.String })

type AgentCliRunnerResponseBody =
  | BwfError.InvalidRequestError
  | typeof NotFoundErrorPayload.Type
  | { readonly profiles: ReadonlyArray<CliProfileStatus> }
  | ByoRunnerStatus
  | { readonly ok: true }
  | CliLoginResult
  | { readonly models: ReadonlyArray<DiscoveredCliModel> }

function json(status: number, body: AgentCliRunnerResponseBody): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function decodeHeader(raw: string | null): string | undefined {
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export async function handleAgentCliRunnerRequest(runtime: AgentCliRunnerRuntime, request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (
    !url.pathname.startsWith(AGENT_CLI_RUNNER_INTERNAL_PREFIX) ||
    url.hostname !== AGENT_CLI_RUNNER_INTERNAL_HOST ||
    request.headers.get(AGENT_CLI_RUNNER_INTERNAL_HEADER) !== "1"
  ) {
    return json(404, NotFoundErrorPayload.make({ message: "Route not found." }))
  }

  const action = url.pathname.slice(AGENT_CLI_RUNNER_INTERNAL_PREFIX.length)
  const queryAccount = url.searchParams.get("account") || undefined
  const queryTarget = parseAgentCliRunnerTarget(url.searchParams.get("target"))
  const headerUserID = request.headers.get("x-bwf-user-id") || undefined

  if (action === "status" && request.method === "GET") {
    return json(200, { profiles: await runtime.status(headerUserID, queryTarget, queryAccount) })
  }

  if (action === "byo" && request.method === "GET") {
    return json(200, await runtime.getByo())
  }

  if (action === "byo" && request.method === "POST") {
    const parsed = decodeByo(await request.text())
    if (Option.isNone(parsed)) {
      return json(400, new BwfError.InvalidRequestError({ message: "Invalid BYO runner payload." }))
    }
    return json(200, await runtime.setByo(parsed.value.url, parsed.value.token))
  }

  if (action === "auth/snapshot" && request.method === "POST") {
    await runtime.snapshotAuth(queryAccount)
    return json(200, { ok: true })
  }

  if (action === "auth/logout" && request.method === "POST") {
    const raw = await request.text()
    const parsed = decodeLogout(raw || "{}")
    if (Option.isNone(parsed)) {
      return json(400, new BwfError.InvalidRequestError({ message: "Invalid logout payload." }))
    }
    const profile = parsed.value.profile ? parseCliProfileID(parsed.value.profile) : undefined
    if (parsed.value.profile && !profile) {
      return json(400, new BwfError.InvalidRequestError({ message: "Unknown CLI profile." }))
    }
    await runtime.logout(profile, parsed.value.accountID ?? queryAccount)
    return json(200, { ok: true })
  }

  if (action === "suspend" && request.method === "POST") {
    await runtime.suspend()
    return json(200, { ok: true })
  }

  if (action === "destroy" && request.method === "POST") {
    await runtime.destroy()
    return json(200, { ok: true })
  }

  if (action === "tunnel" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const rawName = request.headers.get("x-bwf-user-name")
    return runtime.attachTunnel({
      userID: headerUserID,
      name: decodeHeader(rawName),
    })
  }

  const loginMatch = /^cli\/([^/]+)\/login\/(start|input|poll)$/u.exec(action)
  if (loginMatch) {
    const profile = parseCliProfileID(loginMatch[1])
    if (!profile) {
      return json(400, new BwfError.InvalidRequestError({ message: "Unknown CLI profile." }))
    }
    if (loginMatch[2] === "poll" && request.method === "GET") {
      return json(200, await runtime.pollLogin(profile, queryAccount, queryTarget, headerUserID))
    }
    if (loginMatch[2] === "start" && request.method === "POST") {
      return json(200, await runtime.startLogin(profile, queryAccount, queryTarget, headerUserID))
    }
    if (loginMatch[2] === "input" && request.method === "POST") {
      const parsed = decodeLoginInput(await request.text())
      if (Option.isNone(parsed)) {
        return json(400, new BwfError.InvalidRequestError({ message: "Invalid login input payload." }))
      }
      return json(
        200,
        await runtime.submitLoginInput(profile, parsed.value.text, queryAccount, queryTarget, headerUserID),
      )
    }
  }

  const cliMatch = /^cli\/([^/]+)\/(stream|models|login|pty)$/u.exec(action)
  if (!cliMatch) {
    return json(404, NotFoundErrorPayload.make({ message: "CLI runner endpoint not found." }))
  }

  const profile = parseCliProfileID(cliMatch[1])
  if (!profile) {
    return json(400, new BwfError.InvalidRequestError({ message: "Unknown CLI profile." }))
  }

  const subaction = cliMatch[2]
  const queryModel = url.searchParams.get("model") || undefined
  if (subaction === "stream" && request.method === "POST") {
    const parsed = decodeStream(await request.text())
    if (Option.isNone(parsed)) {
      return json(400, new BwfError.InvalidRequestError({ message: "Invalid stream payload." }))
    }
    return runtime.streamPrompt(
      profile,
      {
        content: parsed.value.content,
        model: parsed.value.model ?? queryModel,
        accountID: parsed.value.accountID ?? queryAccount,
        userID: parsed.value.userID ?? headerUserID,
        target: parsed.value.target ?? queryTarget,
        systemPrompt: parsed.value.systemPrompt,
        tools: parsed.value.tools,
        cwd: parsed.value.cwd,
        artifactsRepo: parsed.value.artifactsRepo,
      },
      request,
    )
  }

  if (subaction === "models" && request.method === "GET") {
    return json(200, { models: await runtime.listModels(profile, queryAccount, queryTarget, headerUserID) })
  }

  if ((subaction === "login" || subaction === "pty") && request.headers.get("upgrade") === "websocket") {
    return runtime.attachPty(profile, subaction === "login" ? "login" : "interactive", queryAccount)
  }

  return json(405, new BwfError.InvalidRequestError({ message: "Method not allowed." }))
}
