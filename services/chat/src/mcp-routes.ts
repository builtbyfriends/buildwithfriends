import { AttentionMcp } from "@bwf/core/attention/mcp"
import { ProjectStore } from "@bwf/core/project/store"
import { SocialEngine } from "@bwf/core/social/engine"
import { Attention } from "@bwf/schema/attention"
import type { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"
import { pushAttentionToUsers } from "./attention-fanin.js"
import type { UserHubBinding } from "./attention-fanin.js"

const decodePostDecision = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dedup_key: Schema.String.check(Schema.isNonEmpty()),
      agent_token_id: Schema.String.check(Schema.isNonEmpty()),
      owner_user_id: Schema.String.check(Schema.isNonEmpty()),
      title: Schema.String.check(Schema.isNonEmpty()),
      context: Schema.String,
      options: Schema.Array(Attention.DecisionOption),
      urgency: Attention.UrgencyLevel,
      expires_at: Schema.Number,
      hidden: Schema.optional(Schema.Boolean),
      hidden_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)

const decodeUpdateChecklist = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dedup_key: Schema.String.check(Schema.isNonEmpty()),
      owner_user_id: Schema.String.check(Schema.isNonEmpty()),
      title: Schema.optional(Schema.String),
      context: Schema.String,
      done_steps: Schema.Array(Attention.DoneStep),
      status: Schema.optional(Attention.Bucket),
    }),
  ),
)

const decodeResolveDecision = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      handle: Schema.optional(Schema.String),
      dedup_key: Schema.optional(Schema.String),
      option_id: Schema.String.check(Schema.isNonEmpty()),
      approved_by_user_id: Schema.String.check(Schema.isNonEmpty()),
      approved_by_name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)

/** An answer to an outside agent is signed, so without a secret nobody may ask. */
const SIGNING_UNAVAILABLE = { _tag: "Bwf.ServiceUnavailableError", message: "MCP_SIGNING_SECRET is not configured." }

export interface McpRouteDeps {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly userHub: UserHubBinding | undefined
  readonly tenantID: Tenant.ID
  readonly signingSecret: string | undefined
  readonly armAlarm: () => Promise<void>
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function toUrgencyLevel(value: number): Attention.UrgencyLevel {
  return value === 2 || value === 5 || value === 7 || value === 9 ? value : 5
}

function recipientUserIDs(sql: SocialEngine.SqlStorageAdapter, fallbackOwnerID: string) {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length > 0) return members
  return [User.ID.make(fallbackOwnerID)]
}

export async function handleMcpInternalRoute(
  deps: McpRouteDeps,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  if (request.method === "POST" && url.pathname === "/__bwf_internal__/mcp/decision") {
    if (!deps.signingSecret) return json(503, SIGNING_UNAVAILABLE)
    const bodyOpt = decodePostDecision(await request.text())
    if (Option.isNone(bodyOpt)) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid MCP decision payload." })
    }
    const body = bodyOpt.value
    const now = Date.now()
    const cardDigest = await AttentionMcp.computeCardDigest({
      dedupKey: body.dedup_key,
      title: body.title,
      context: body.context,
      options: body.options,
    })
    const record = ProjectStore.upsertMcpDecision(deps.sql, {
      dedupKey: body.dedup_key,
      agentTokenID: body.agent_token_id,
      ownerUserID: body.owner_user_id,
      spaceID: deps.tenantID,
      title: body.title,
      context: body.context,
      optionsJSON: JSON.stringify(body.options),
      urgency: body.urgency,
      cardDigest,
      expiresAt: body.expires_at,
      now,
    })
    await deps.armAlarm()
    await pushAttentionToUsers(deps.userHub, recipientUserIDs(deps.sql, body.owner_user_id), {
      actor: "agent",
      epoch: now,
      item: {
        dedup_key: record.dedupKey,
        source_kind: "decision",
        source_provider: "mcp",
        space_id: deps.tenantID,
        decision_id: record.id,
        bucket: record.status === "answered" ? "done" : "needs_you",
        urgency: toUrgencyLevel(record.urgency),
        title: record.title,
        sender_name: "External Agent (MCP)",
        summary_context: AttentionMcp.clampContextWords(record.context),
        options_json: record.optionsJSON,
        hidden: body.hidden ?? false,
        hidden_reason: body.hidden_reason ?? null,
        expires_at: record.expiresAt,
        updated_at: now,
      },
    })
    return json(200, {
      handle: record.id,
      decision_id: record.id,
      dedup_key: record.dedupKey,
      status: record.status === "open" ? "pending" : record.status,
      expires_at: record.expiresAt,
      card_digest: record.cardDigest,
    })
  }

  if (request.method === "POST" && url.pathname === "/__bwf_internal__/mcp/checklist") {
    const bodyOpt = decodeUpdateChecklist(await request.text())
    if (Option.isNone(bodyOpt)) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid MCP checklist payload." })
    }
    const body = bodyOpt.value
    const now = Date.now()
    const bucket: Attention.Bucket = body.status ?? "in_progress"
    await pushAttentionToUsers(deps.userHub, recipientUserIDs(deps.sql, body.owner_user_id), {
      actor: "agent",
      epoch: now,
      item: {
        dedup_key: body.dedup_key,
        source_kind: "thread",
        source_provider: "mcp",
        space_id: deps.tenantID,
        bucket,
        urgency: 5,
        ...(body.title ? { title: body.title } : null),
        sender_name: "External Agent (MCP)",
        summary_context: AttentionMcp.clampContextWords(body.context),
        summary_done_json: JSON.stringify(body.done_steps),
        hidden: false,
        updated_at: now,
      },
    })
    return json(200, {
      ok: true,
      dedup_key: body.dedup_key,
      bucket,
      steps: body.done_steps.length,
    })
  }

  if (request.method === "GET" && url.pathname === "/__bwf_internal__/mcp/decision") {
    const lookup = url.searchParams.get("handle") ?? url.searchParams.get("dedup_key")
    if (!lookup) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "handle or dedup_key is required." })
    }
    const record = ProjectStore.getMcpDecision(deps.sql, lookup)
    if (!record) {
      return json(404, { _tag: "Bwf.NotFoundError", message: "MCP decision not found." })
    }
    return json(200, {
      handle: record.id,
      decision_id: record.id,
      dedup_key: record.dedupKey,
      status: record.status === "open" ? "pending" : record.status,
      expires_at: record.expiresAt,
      card_digest: record.cardDigest,
      ...(record.status === "answered"
        ? {
            option_id: record.selectedOptionID,
            answered_by: record.approvedByUserID,
            answered_by_user_id: record.approvedByUserID,
            answered_at: record.resolvedAt,
            digest: record.resolutionDigest,
            signature: record.signature,
          }
        : null),
    })
  }

  if (request.method === "POST" && url.pathname === "/__bwf_internal__/mcp/decision/resolve") {
    if (!deps.signingSecret) return json(503, SIGNING_UNAVAILABLE)
    const bodyOpt = decodeResolveDecision(await request.text())
    if (Option.isNone(bodyOpt)) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid MCP decision resolution payload." })
    }
    const body = bodyOpt.value
    const lookup = body.handle ?? body.dedup_key
    if (!lookup) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "handle or dedup_key is required." })
    }
    const existing = ProjectStore.getMcpDecision(deps.sql, lookup)
    if (!existing) {
      return json(404, { _tag: "Bwf.NotFoundError", message: "MCP decision not found." })
    }
    const now = Date.now()
    const signed = await AttentionMcp.signDecisionResolution(deps.signingSecret, {
      handle: existing.id,
      dedup_key: existing.dedupKey,
      card_digest: existing.cardDigest,
      option_id: body.option_id,
      answered_by: body.approved_by_user_id,
      answered_at: now,
    })
    const resolved = ProjectStore.resolveMcpDecision(deps.sql, existing.id, {
      optionID: body.option_id,
      approvedByUserID: body.approved_by_user_id,
      approvedByName: body.approved_by_name,
      resolutionDigest: signed.digest,
      signature: signed.signature,
      now,
    })
    if (!resolved) {
      return json(409, {
        _tag: "Bwf.ConflictError",
        message: "MCP decision has already been resolved or expired.",
      })
    }
    await deps.armAlarm()
    await pushAttentionToUsers(deps.userHub, recipientUserIDs(deps.sql, resolved.ownerUserID), {
      actor: "agent",
      epoch: now,
      item: {
        dedup_key: resolved.dedupKey,
        source_kind: "decision",
        source_provider: "mcp",
        space_id: deps.tenantID,
        decision_id: resolved.id,
        bucket: "done",
        urgency: toUrgencyLevel(resolved.urgency),
        title: resolved.title,
        summary_context: AttentionMcp.clampContextWords(
          `Answered by ${resolved.approvedByName ?? resolved.approvedByUserID ?? "member"}: ${resolved.selectedOptionID ?? "resolved"}`,
        ),
        options_json: resolved.optionsJSON,
        hidden: false,
        expires_at: resolved.expiresAt,
        updated_at: now,
      },
    })
    return json(200, {
      handle: resolved.id,
      dedup_key: resolved.dedupKey,
      status: "answered",
      option_id: resolved.selectedOptionID,
      answered_by: resolved.approvedByUserID,
      answered_by_user_id: resolved.approvedByUserID,
      answered_at: resolved.resolvedAt,
      digest: resolved.resolutionDigest,
      signature: resolved.signature,
    })
  }

  if (request.method === "GET" && url.pathname === "/__bwf_internal__/mcp/preferences") {
    const projectID = url.searchParams.get("project_id") ?? undefined
    const files = ProjectStore.listStandingPreferences(deps.sql, {
      projectID,
      types: ["feedback", "user"],
    })
    return json(200, {
      rules: files.map((file) => ({
        scope: "space",
        space_id: deps.tenantID,
        project_id: file.projectID,
        path: file.path,
        memory_type: file.memoryType,
        content: file.content,
        version: file.version,
        updated_at: file.updatedAt,
      })),
    })
  }

  return undefined
}
