import { AttentionRank } from "@bwf/core/attention/rank"
import { Rbac } from "@bwf/core/policy/rbac"
import { ProjectStore } from "@bwf/core/project/store"
import { SocialEngine } from "@bwf/core/social/engine"
import { Attention } from "@bwf/schema/attention"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"
import type { UserHubBinding } from "./attention-fanin.js"

const decodeHandoffInput = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.HandoffInput))
const decodeUserID = Schema.decodeUnknownOption(User.ID)
const decodeRole = Schema.decodeUnknownOption(Tenant.Role)
const decodeAttentionItem = Schema.decodeUnknownOption(Attention.Item)
const decodeUpsertResponse = Schema.decodeUnknownOption(
  Schema.Struct({
    item: Attention.Item,
    applied: Schema.Boolean,
  }),
)

function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (words.length <= maxWords) return words.join(" ")
  return `${words.slice(0, maxWords).join(" ")}…`
}

function decodeHeaderValue(raw: string | null): string | undefined {
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export async function handleHandoffRoute(
  sql: SocialEngine.SqlStorageAdapter,
  userHub: UserHubBinding | undefined,
  tenantID: Tenant.ID,
  request: Request,
  pathname: string,
  actorUserID: Option.Option<User.ID>,
  actorRole: Option.Option<Tenant.Role>,
): Promise<Response | undefined> {
  const match = request.method === "POST" ? /^\/attention\/([^/]+)\/handoff$/u.exec(pathname) : null
  if (!match?.[1]) return undefined

  if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
    return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor headers." })
  }
  if (!Rbac.allows(actorRole.value, "channel.write")) {
    return json(403, {
      _tag: "Bwf.ForbiddenError",
      message: "You do not have permission to hand off attention items in this space.",
    })
  }

  const bodyOpt = decodeHandoffInput(await request.text())
  if (Option.isNone(bodyOpt)) {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid handoff payload." })
  }
  const body = bodyOpt.value

  const targetUserIDOpt = decodeUserID(body.target_user_id)
  if (Option.isNone(targetUserIDOpt)) {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid target_user_id." })
  }
  const targetUserID = targetUserIDOpt.value

  const targetRoleHeader = decodeRole(request.headers.get("x-bwf-target-member-role"))
  if (Option.isSome(targetRoleHeader)) {
    SocialEngine.upsertMember(sql, targetUserID, targetRoleHeader.value)
  }
  if (Option.isNone(targetRoleHeader) && !SocialEngine.isMember(sql, targetUserID)) {
    return json(403, {
      _tag: "Bwf.ForbiddenError",
      message: "Target user is not a member of this space.",
    })
  }

  if (!userHub) {
    return json(503, { _tag: "Bwf.ServiceUnavailableError", message: "User hub binding is unavailable." })
  }

  const attentionID = safeDecodeSegment(match[1])
  if (attentionID === null) {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid attention ID encoding." })
  }
  let existing: Attention.Item | undefined
  const callerHubStub = userHub.get(userHub.idFromName(actorUserID.value))
  const existingRes = await callerHubStub.fetch(
    new Request(`https://hub.internal/internal/attention/${encodeURIComponent(attentionID)}`, {
      method: "GET",
    }),
  )
  if (existingRes.ok) {
    const parsedExisting = decodeAttentionItem(await existingRes.json())
    if (Option.isSome(parsedExisting)) {
      existing = parsedExisting.value
      if (existing.space_id !== null && existing.space_id !== tenantID) {
        return json(403, {
          _tag: "Bwf.ForbiddenError",
          message: "Cannot hand off an attention item that does not belong to this space.",
        })
      }
    }
  }

  const fallbackDecision = existing ? undefined : ProjectStore.findDecisionByID(sql, attentionID)
  const fallbackCard = existing || fallbackDecision ? undefined : ProjectStore.findCardByID(sql, attentionID)
  if (!existing && !fallbackDecision && !fallbackCard) {
    return json(403, {
      _tag: "Bwf.ForbiddenError",
      message: "Attention item not found or not owned by caller.",
    })
  }

  const actorName = decodeHeaderValue(request.headers.get("x-bwf-user-name")) ?? "Teammate"
  const now = Date.now()

  const baseUrgency: Attention.UrgencyLevel =
    existing?.urgency ??
    body.urgency ??
    (fallbackDecision?.status === "open" ? AttentionRank.URGENCY.high : AttentionRank.URGENCY.medium)

  const baseContext =
    existing?.summary_context ??
    (fallbackDecision ? fallbackDecision.question : undefined) ??
    (fallbackCard ? fallbackCard.description || `${fallbackCard.key}: ${fallbackCard.title}` : undefined) ??
    body.summary_context ??
    ""

  const note = body.note?.trim() ?? ""
  const summaryContext = truncateWords(baseContext || note || `Handed off by ${actorName}`, 45)

  const summaryDoneJson = existing?.summary_done_json ?? body.summary_done_json ?? "[]"
  const optionsJson =
    existing?.options_json ??
    (fallbackDecision ? JSON.stringify(fallbackDecision.options) : undefined) ??
    body.options_json ??
    "[]"

  const draftText = body.draft_text !== undefined ? body.draft_text : (existing?.draft_text ?? null)

  const title =
    existing?.title ??
    fallbackDecision?.question ??
    (fallbackCard ? `${fallbackCard.key}: ${fallbackCard.title}` : undefined) ??
    body.title ??
    `Handoff from ${actorName}`

  const sourceKind: Attention.SourceKind =
    existing?.source_kind ??
    (fallbackDecision ? "decision" : undefined) ??
    (fallbackCard ? "board" : undefined) ??
    body.source_kind ??
    "thread"

  const dedupKey =
    existing && existing.space_id === tenantID
      ? existing.dedup_key
      : existing
        ? `handoff:${tenantID}:${actorUserID.value}:${existing.dedup_key}:${targetUserID}`
        : `handoff:${tenantID}:${actorUserID.value}:${attentionID}:${targetUserID}`

  const upsertPayload: Attention.UpsertInput = {
    actor: "agent",
    epoch: now,
    teammate_boost: true,
    item: {
      dedup_key: dedupKey,
      source_kind: sourceKind,
      source_provider: "teammate",
      space_id: tenantID,
      project_id:
        existing?.project_id ?? fallbackDecision?.projectID ?? fallbackCard?.projectID ?? body.project_id ?? null,
      thread_id:
        existing?.thread_id ?? fallbackDecision?.threadID ?? fallbackCard?.linkedThreadID ?? body.thread_id ?? null,
      decision_id: existing?.decision_id ?? fallbackDecision?.id ?? body.decision_id ?? null,
      bucket: "needs_you",
      urgency: baseUrgency,
      title,
      sender_name: actorName,
      summary_context: summaryContext,
      summary_done_json: summaryDoneJson,
      options_json: optionsJson,
      draft_text: draftText,
      hidden: false,
      updated_at: now,
    },
  }

  const targetHubStub = userHub.get(userHub.idFromName(targetUserID))
  const upsertRes = await targetHubStub.fetch(
    new Request("https://hub.internal/internal/attention/upsert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(upsertPayload),
    }),
  )
  if (!upsertRes.ok) {
    return json(503, { _tag: "Bwf.ServiceUnavailableError", message: "Failed to deliver handoff to teammate." })
  }

  const decoded = decodeUpsertResponse(await upsertRes.json())
  if (Option.isNone(decoded)) {
    return json(503, { _tag: "Bwf.ServiceUnavailableError", message: "Invalid response from user hub." })
  }

  const delivered = decoded.value.item
  return json(200, {
    ok: true,
    attention_id: delivered.id,
    target_user_id: targetUserID,
    urgency: delivered.urgency,
    item: delivered,
  })
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}
