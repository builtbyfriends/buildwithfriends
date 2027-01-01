export * as BwfClient from "./client.js"

import { Attention } from "@bwf/schema/attention"
import { Channel } from "@bwf/schema/channel"
import { Hub } from "@bwf/schema/hub"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { Voice } from "@bwf/schema/voice"
import { Option, Schema } from "effect"

export interface Options {
  readonly baseURL: string
  readonly token: string
  readonly fetch?: typeof globalThis.fetch
}

export class RequestError extends Error {
  readonly status: number
  readonly tag?: string

  constructor(status: number, message: string, tag?: string) {
    super(message)
    this.status = status
    this.tag = tag
  }
}

export const SocialEvent = Channel.SocialEvent
export type SocialEvent = Channel.SocialEvent

export type SocialCommand =
  | {
      readonly type: "chat.send"
      readonly channelID: Channel.ID
      readonly body: string
      readonly mentions?: ReadonlyArray<Channel.Mention>
      readonly clientMessageID?: string
      readonly invokeAgent?: boolean
    }
  | {
      readonly type: "chat.edit"
      readonly channelID: Channel.ID
      readonly messageID: Channel.MessageID
      readonly body: string
      readonly mentions?: ReadonlyArray<Channel.Mention>
    }
  | {
      readonly type: "chat.delete"
      readonly channelID: Channel.ID
      readonly messageID: Channel.MessageID
    }
  | {
      readonly type: "chat.react"
      readonly channelID: Channel.ID
      readonly messageID: Channel.MessageID
      readonly emoji: string
    }
  | { readonly type: "channel.read"; readonly channelID: Channel.ID; readonly seq?: number }
  | { readonly type: "typing.set"; readonly channelID: Channel.ID; readonly typing: boolean }
  | { readonly type: "voice.join"; readonly channelID: Channel.ID }
  | { readonly type: "voice.leave" }
  | {
      readonly type: "attention.claim"
      readonly dedupKey: string
      readonly claimed: boolean
      readonly sourceKind?: Attention.SourceKind
      readonly title?: string
      readonly projectID?: string | null
      readonly threadID?: string | null
      readonly decisionID?: string | null
    }

const RawBatchFrameSchema = Schema.Struct({
  type: Schema.Literal("batch"),
  events: Schema.Array(Schema.Unknown),
})

const decodeRawBatchFrame = Schema.decodeUnknownOption(Schema.fromJsonString(RawBatchFrameSchema))
const decodeSocialEvent = Schema.decodeUnknownOption(Channel.SocialEvent)

export function decodeSocialBatch(raw: string): ReadonlyArray<Channel.SocialEvent> {
  const parsed = decodeRawBatchFrame(raw)
  if (Option.isNone(parsed)) return []
  return parsed.value.events.flatMap((entry) => {
    const decoded = decodeSocialEvent(entry)
    return Option.isSome(decoded) ? [decoded.value] : []
  })
}

export function encodeSocialCommand(command: SocialCommand): string {
  return JSON.stringify(command)
}

export function create(options: Options) {
  const base = options.baseURL.replace(/\/+$/u, "")
  const fetcher = options.fetch ?? globalThis.fetch

  async function request<S extends Schema.Decoder<unknown, never>>(
    method: string,
    path: string,
    schema: S,
    body?: unknown,
  ) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
    }
    if (body !== undefined) headers["content-type"] = "application/json"

    const response = await fetcher(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    if (!response.ok) {
      const errorText = await response.text()
      const parsed = Schema.decodeUnknownOption(
        Schema.fromJsonString(
          Schema.Struct({ _tag: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
        ),
      )(errorText)
      const detail = Option.isSome(parsed) ? parsed.value : undefined
      throw new RequestError(response.status, detail?.message ?? `Request failed (${response.status}).`, detail?._tag)
    }

    const json: unknown = await response.json()
    return Schema.decodeUnknownSync(schema)(json)
  }

  return {
    openCodeURL: (tenantID: Tenant.ID) => `${base}/t/${tenantID}`,

    socialWebSocketURL: (tenantID: Tenant.ID) => {
      const wsBase = base.replace(/^https:/u, "wss:").replace(/^http:/u, "ws:")
      return `${wsBase}/t/${tenantID}/social/ws`
    },

    userHubWebSocketURL: () => {
      const wsBase = base.replace(/^https:/u, "wss:").replace(/^http:/u, "ws:")
      return `${wsBase}/u/ws`
    },

    getUserState: () => request("GET", "/u/state", Hub.State),

    listTenants: () => request("GET", "/api/tenants", Schema.Array(Tenant.Summary)),

    createTenant: (input: Tenant.CreateInput) => request("POST", "/api/tenants", Tenant.Summary, input),

    getTenant: (tenantID: Tenant.ID) => request("GET", `/api/tenants/${tenantID}`, Tenant.Summary),

    updateTenant: (tenantID: Tenant.ID, input: Tenant.UpdateInput) =>
      request("PATCH", `/api/tenants/${tenantID}`, Tenant.Info, input),

    listMembers: (tenantID: Tenant.ID) =>
      request("GET", `/api/tenants/${tenantID}/members`, Schema.Array(Tenant.Member)),

    updateMemberRole: (tenantID: Tenant.ID, userID: string, role: Tenant.Role) =>
      request("PATCH", `/api/tenants/${tenantID}/members/${userID}`, Tenant.Member, { role }),

    removeMember: (tenantID: Tenant.ID, userID: string) =>
      request("DELETE", `/api/tenants/${tenantID}/members/${userID}`, Schema.Struct({ removed: Schema.Boolean })),

    listInvites: (tenantID: Tenant.ID) =>
      request("GET", `/api/tenants/${tenantID}/invites`, Schema.Array(Tenant.Invite)),

    createInvite: (tenantID: Tenant.ID, input: Tenant.CreateInviteInput) =>
      request("POST", `/api/tenants/${tenantID}/invites`, Tenant.Invite, input),

    listMyInvites: () => request("GET", "/api/invites", Schema.Array(Tenant.PendingInvite)),

    acceptInvite: (inviteID: Tenant.InviteID) => request("POST", `/api/invites/${inviteID}/accept`, Tenant.Summary),

    listChannels: (tenantID: Tenant.ID) =>
      request("GET", `/api/tenants/${tenantID}/channels`, Schema.Array(Channel.Info)),

    createChannel: (tenantID: Tenant.ID, input: Channel.CreateInput) =>
      request("POST", `/api/tenants/${tenantID}/channels`, Channel.Info, input),

    updateChannel: (tenantID: Tenant.ID, channelID: Channel.ID, input: Channel.UpdateInput) =>
      request("PATCH", `/api/tenants/${tenantID}/channels/${channelID}`, Channel.Info, input),

    deleteChannel: (tenantID: Tenant.ID, channelID: Channel.ID) =>
      request("DELETE", `/api/tenants/${tenantID}/channels/${channelID}`, Schema.Struct({ removed: Schema.Boolean })),

    bindChannelSession: (tenantID: Tenant.ID, channelID: Channel.ID, openCodeSessionID: string) =>
      request("PUT", `/api/tenants/${tenantID}/channels/${channelID}/session`, Channel.Info, { openCodeSessionID }),

    listProjects: (tenantID: Tenant.ID) =>
      request("GET", `/api/tenants/${tenantID}/projects`, Schema.Array(Project.Info)),

    getProject: (tenantID: Tenant.ID, projectID: Project.ID) =>
      request("GET", `/api/tenants/${tenantID}/projects/${projectID}`, Project.Info),

    createProject: (tenantID: Tenant.ID, input: Project.CreateInput) =>
      request("POST", `/api/tenants/${tenantID}/projects`, Project.Info, input),

    updateProject: (tenantID: Tenant.ID, projectID: Project.ID, input: Project.UpdateInput) =>
      request("PATCH", `/api/tenants/${tenantID}/projects/${projectID}`, Project.Info, input),

    deleteProject: (tenantID: Tenant.ID, projectID: Project.ID) =>
      request("DELETE", `/api/tenants/${tenantID}/projects/${projectID}`, Schema.Struct({ removed: Schema.Boolean })),

    mintVoiceToken: (tenantID: Tenant.ID, channelID: Channel.ID) =>
      request("POST", "/api/voice/token", Voice.TokenResponse, { tenantID, channelID }),

    listAttention: () => request("GET", "/api/attention", Schema.Array(Attention.Item)),

    attentionAction: (itemID: string, input: Attention.ActionInput) =>
      request(
        "POST",
        `/api/attention/${encodeURIComponent(itemID)}/action`,
        Schema.Union([
          Attention.Item,
          Schema.Struct({
            removed: Schema.Boolean,
            id: Schema.String,
          }),
        ]),
        input,
      ),

    reorderAttention: (input: Attention.ReorderInput) =>
      request("POST", "/api/attention/reorder", Schema.Struct({ updated: Schema.Array(Attention.Item) }), input),

    scheduleOutbound: (tenantID: Tenant.ID, input: Attention.ScheduleOutboundInput) =>
      request("POST", `/t/${tenantID}/social/outbound`, Attention.OutboundAction, input),

    cancelOutbound: (tenantID: Tenant.ID, outboundID: string) =>
      request(
        "POST",
        `/t/${tenantID}/social/outbound/${encodeURIComponent(outboundID)}/cancel`,
        Attention.CancelOutboundResult,
        {},
      ),

    handoffAttention: (tenantID: Tenant.ID, attentionID: string, input: Attention.HandoffInput) =>
      request(
        "POST",
        `/t/${tenantID}/social/attention/${encodeURIComponent(attentionID)}/handoff`,
        Attention.HandoffResult,
        input,
      ),
  }
}
