import { Rbac } from "@bwf/core/policy/rbac"
import { ProjectStore } from "@bwf/core/project/store"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Attention } from "@bwf/schema/attention"
import type { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Option, Predicate, Schema } from "effect"

/** What a scheduled reply carries. The author comes from the gateway's headers, never from the request's body. */
const ReplyPayload = Schema.Struct({
  text: Schema.String.check(Schema.isNonEmpty()),
  project_id: Schema.optional(Schema.String),
})
const StoredReply = Schema.Struct({
  ...ReplyPayload.fields,
  author: Schema.Struct({ name: Schema.String, avatar_url: Schema.optional(Schema.String), role: Tenant.Role }),
})
const decodeReplyPayload = Schema.decodeUnknownOption(ReplyPayload)
export const decodeStoredReply = Schema.decodeUnknownOption(Schema.fromJsonString(StoredReply))

const decodeScheduleOutbound = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.ScheduleOutboundInput))

export interface OutboundRouteHooks {
  readonly armAlarm: () => Promise<void>
  readonly broadcastOutbound: (events: ReadonlyArray<Channel.SocialEvent>) => void
  readonly executeDueOutbound: (now?: number) => Promise<ReadonlyArray<ProjectStore.PendingOutboundAction>>
}

export function serializeOutboundAction(action: ProjectStore.PendingOutboundAction) {
  return {
    id: action.id,
    tenant_id: action.tenantID,
    actor_user_id: action.actorUserID,
    action_kind: action.actionKind,
    target_provider: action.targetProvider ?? null,
    attention_id: action.attentionID ?? null,
    thread_id: action.threadID ?? null,
    decision_id: action.decisionID ?? null,
    status: action.status,
    payload_json: action.payloadJSON,
    draft_snapshot: action.draftSnapshot ?? null,
    execute_at: action.executeAt,
    created_at: action.createdAt,
    claimed_at: action.claimedAt ?? null,
    executed_at: action.executedAt ?? null,
    cancelled_at: action.cancelledAt ?? null,
    audit_result_json: action.auditResultJSON ?? null,
  }
}

export async function handleOutboundRoute(
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  request: Request,
  pathname: string,
  actorUserID: Option.Option<User.ID>,
  actorRole: Option.Option<Tenant.Role>,
  hooks: OutboundRouteHooks,
): Promise<Response | undefined> {
  if (request.method === "POST" && pathname === "/outbound") {
    if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
      return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor headers." })
    }
    if (!Rbac.allows(actorRole.value, "channel.write")) {
      return json(403, {
        _tag: "Bwf.ForbiddenError",
        message: "You do not have permission to schedule outbound actions in this space.",
      })
    }
    const inputOpt = decodeScheduleOutbound(await request.text())
    if (Option.isNone(inputOpt)) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid outbound action payload." })
    }
    const input = inputOpt.value
    const actionKind = input.action_kind ?? input.action
    if (!actionKind) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Missing action_kind or action." })
    }
    const reply = decodeReplyPayload(input.payload)
    if (actionKind === "reply" && (!input.thread_id || Option.isNone(reply))) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "A reply needs a text, and a thread or a channel." })
    }
    if (Option.isSome(reply) && reply.value.project_id && !Rbac.allows(actorRole.value, "agent.prompt")) {
      return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have permission to control threads." })
    }
    const avatarURL = decodeHeaderValue(request.headers.get("x-bwf-user-avatar"))
    const action = ProjectStore.scheduleOutboundAction(sql, {
      tenantID,
      actorUserID: actorUserID.value,
      actionKind,
      targetProvider: input.target_provider ?? input.provider ?? null,
      attentionID: input.attention_id ?? null,
      threadID: input.thread_id ?? null,
      decisionID: input.decision_id ?? null,
      payload: {
        ...(Predicate.isObject(input.payload) ? input.payload : null),
        author: {
          name: decodeHeaderValue(request.headers.get("x-bwf-user-name")) ?? "Member",
          ...(avatarURL ? { avatar_url: avatarURL } : null),
          role: actorRole.value,
        },
      },
      draftSnapshot: input.draft_snapshot ?? input.draft_text ?? null,
    })
    await hooks.armAlarm()
    hooks.broadcastOutbound([
      {
        type: "outbound.scheduled",
        id: action.id,
        tenant_id: action.tenantID,
        actor_user_id: action.actorUserID,
        action_kind: action.actionKind,
        execute_at: action.executeAt,
        created_at: action.createdAt,
        draft_snapshot: action.draftSnapshot ?? null,
        attention_id: action.attentionID ?? null,
      },
    ])
    return json(201, serializeOutboundAction(action))
  }

  const cancelMatch = request.method === "POST" ? /^\/outbound\/([^/]+)\/cancel$/u.exec(pathname) : null
  if (cancelMatch?.[1]) {
    if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
      return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor headers." })
    }
    if (!Rbac.allows(actorRole.value, "channel.write")) {
      return json(403, {
        _tag: "Bwf.ForbiddenError",
        message: "You do not have permission to cancel outbound actions in this space.",
      })
    }
    const outboundID = safeDecodeSegment(cancelMatch[1])
    if (outboundID === null) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid outbound ID encoding." })
    }
    const now = Date.now()
    const outcome = ProjectStore.cancelOutboundAction(sql, outboundID, now)
    if (!outcome.ok) {
      if (outcome.reason === "not_found") {
        return json(404, { _tag: "Bwf.NotFoundError", message: "Outbound action not found." })
      }
      if (outcome.reason === "window_elapsed") {
        await hooks.executeDueOutbound(now)
        await hooks.armAlarm()
      }
      return json(409, {
        _tag: "Bwf.ConflictError",
        resource: "outbound_action",
        message: "Outbound action has already executed and cannot be cancelled.",
      })
    }
    const cancelledAt = outcome.action.cancelledAt ?? now
    if (!outcome.alreadyCancelled) {
      await hooks.armAlarm()
      hooks.broadcastOutbound([
        {
          type: "outbound.cancelled",
          id: outcome.action.id,
          tenant_id: outcome.action.tenantID,
          actor_user_id: actorUserID.value,
          cancelled_at: cancelledAt,
          restored_draft: outcome.action.draftSnapshot ?? null,
          attention_id: outcome.action.attentionID ?? null,
        },
      ])
    }
    return json(200, {
      id: outcome.action.id,
      status: "cancelled",
      restored_draft: outcome.action.draftSnapshot ?? null,
      cancelled_at: cancelledAt,
    })
  }

  if (request.method === "GET" && pathname === "/outbound") {
    if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
      return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor headers." })
    }
    if (!Rbac.allows(actorRole.value, "channel.read")) {
      return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have access to this space." })
    }
    const actions = ProjectStore.listOutboundActions(sql).map(serializeOutboundAction)
    return json(200, { actions })
  }

  const getMatch = request.method === "GET" ? /^\/outbound\/([^/]+)$/u.exec(pathname) : null
  if (getMatch?.[1]) {
    if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
      return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor headers." })
    }
    if (!Rbac.allows(actorRole.value, "channel.read")) {
      return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have access to this space." })
    }
    const outboundID = safeDecodeSegment(getMatch[1])
    if (outboundID === null) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid outbound ID encoding." })
    }
    const action = ProjectStore.getOutboundAction(sql, outboundID)
    if (!action) {
      return json(404, { _tag: "Bwf.NotFoundError", message: "Outbound action not found." })
    }
    return json(200, serializeOutboundAction(action))
  }

  return undefined
}

function decodeHeaderValue(raw: string | null): string | undefined {
  return raw ? (safeDecodeSegment(raw) ?? raw) : undefined
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}
