import { AttentionMcp } from "@bwf/core/attention/mcp"
import { Rbac } from "@bwf/core/policy/rbac"
import { Attention } from "@bwf/schema/attention"
import { Effect, Option, Schema } from "effect"
import {
  classifyForIngestion,
  fetchStoredTriageConfig,
  loadNearbyContext,
  loadStandingRules,
  resolveEffectiveTriageConfig,
} from "../triage-routes.js"
import { asRecord, mcpErr, mcpOk, resolveSpaceScope } from "./context.js"
import type { JsonObject, McpArgs, McpContext } from "./context.js"

const decodeUrgency = Schema.decodeUnknownOption(Attention.UrgencyLevel)
const decodeBucket = Schema.decodeUnknownOption(Attention.Bucket)
const decodeOptions = Schema.decodeUnknownOption(Schema.Array(Attention.DecisionOption))
const decodeDoneSteps = Schema.decodeUnknownOption(Schema.Array(Attention.DoneStep))
const decodePersonalDecision = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    dedup_key: Schema.String,
    status: Schema.String,
    expires_at: Schema.Number,
  }),
)
const decodeUpsertedItem = Schema.decodeUnknownOption(
  Schema.Struct({
    item: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  }),
)
const decodePersonalMemoryFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    files: Schema.optionalKey(Schema.Array(Attention.PersonalMemoryFile)),
  }),
)
const decodeSpaceRules = Schema.decodeUnknownOption(
  Schema.Struct({
    rules: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
  }),
)
const decodePollDecisionRecord = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    dedup_key: Schema.String,
    status: Schema.String,
    expires_at: Schema.Number,
    card_digest: Schema.String,
    selected_option_id: Schema.NullOr(Schema.String),
    approved_by_user_id: Schema.NullOr(Schema.String),
    resolved_at: Schema.NullOr(Schema.Number),
    resolution_digest: Schema.NullOr(Schema.String),
    signature: Schema.NullOr(Schema.String),
  }),
)

export async function handleAttentionTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
): Promise<Response | undefined> {
  if (toolName === "post_decision") return handlePostDecision(ctx, args)
  if (toolName === "update_checklist") return handleUpdateChecklist(ctx, args)
  if (toolName === "read_standing_preferences") return handleReadStandingPreferences(ctx, args)
  if (toolName === "poll_decision") return handlePollDecision(ctx, args)
  return undefined
}

async function handlePostDecision(ctx: McpContext, args: McpArgs): Promise<Response> {
  const rawDedupKey = typeof args.dedup_key === "string" ? args.dedup_key.trim() : ""
  const rawTitle = typeof args.title === "string" ? args.title : ""
  const rawContext = typeof args.context === "string" ? args.context : ""
  const parsedOptions = decodeOptions(args.options)
  if (!rawDedupKey || !rawTitle.trim() || Option.isNone(parsedOptions) || parsedOptions.value.length === 0) {
    return mcpErr(ctx.rpcID, -32602, "post_decision requires dedup_key, title, context, and non-empty options[].")
  }

  const spaceResult = await resolveSpaceScope(ctx, args.target_space_id ?? args.space_id)
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID

  const cleanTitle = AttentionMcp.sanitizeTier3Text(rawTitle) || "External Decision"
  const sanitizedContext = AttentionMcp.sanitizeTier3Text(rawContext)
  const cleanContext = AttentionMcp.clampContextWords(sanitizedContext)
  const cleanOptions = AttentionMcp.sanitizeDecisionOptions(parsedOptions.value)
  const urgencyOpt = decodeUrgency(args.urgency)
  if (args.urgency !== undefined && Option.isNone(urgencyOpt)) {
    return mcpErr(ctx.rpcID, -32602, "Invalid urgency. Valid values: 2, 5, 7, 9.")
  }
  const callerUrgency: Attention.UrgencyLevel = Option.isSome(urgencyOpt) ? urgencyOpt.value : 5
  const rawExpiresInS =
    typeof args.expires_in_s === "number" && Number.isFinite(args.expires_in_s)
      ? Math.max(1, Math.min(args.expires_in_s, AttentionMcp.MCP_MAX_EXPIRES_IN_S))
      : AttentionMcp.MCP_DEFAULT_EXPIRES_IN_S
  const expiresAt = ctx.now + Math.round(rawExpiresInS * 1000)

  const triageScope: Attention.TriageScope = spaceID ? "space" : "personal"
  const storedTriage = await fetchStoredTriageConfig({
    targets: ctx.targets,
    scope: triageScope,
    userID: ctx.tokenRecord.userID,
    spaceID: spaceID ?? undefined,
  })
  const effectiveTriage = resolveEffectiveTriageConfig(storedTriage, ctx.triage)
  const standingRules = await loadStandingRules({
    targets: ctx.targets,
    scope: triageScope,
    userID: ctx.tokenRecord.userID,
    spaceID: spaceID ?? undefined,
  })
  const threadID = typeof args.thread_id === "string" && args.thread_id.trim().length > 0 ? args.thread_id.trim() : null
  const nearbyContext = await loadNearbyContext({
    targets: ctx.targets,
    userID: ctx.tokenRecord.userID,
    scope: triageScope,
    spaceID: spaceID ?? null,
    threadID,
    sourceProvider: "mcp",
  })
  const triaged = await classifyForIngestion({
    config: effectiveTriage,
    sender: "External Agent (MCP)",
    subject: cleanTitle,
    body: sanitizedContext,
    nearbyContext,
    standingRules,
    fallbackUrgency: callerUrgency,
  })
  const urgency: Attention.UrgencyLevel = triaged.fail_open
    ? callerUrgency
    : Option.isSome(urgencyOpt)
      ? urgencyOpt.value >= triaged.urgency
        ? urgencyOpt.value
        : triaged.urgency
      : triaged.urgency
  const hidden = triaged.hide
  const hiddenReason = triaged.hide ? triaged.reason : null

  if (spaceID) {
    const res = await ctx.targets.forwardSocial(
      spaceID,
      new Request("https://social.internal/__bwf_internal__/mcp/decision", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bwf-tenant-id": spaceID,
        },
        body: JSON.stringify({
          dedup_key: rawDedupKey,
          agent_token_id: ctx.tokenRecord.id,
          owner_user_id: ctx.tokenRecord.userID,
          title: cleanTitle,
          context: cleanContext,
          options: cleanOptions,
          urgency,
          expires_at: expiresAt,
          hidden,
          hidden_reason: hiddenReason,
        }),
      }),
    )
    if (!res.ok) {
      return mcpErr(ctx.rpcID, -32000, `Failed to enqueue space decision (${res.status}).`)
    }
    const result = asRecord(await res.json()) ?? {}
    return mcpOk(ctx.rpcID, AttentionMcp.tagUntrustedExternal(result))
  }

  const cardDigest = await AttentionMcp.computeCardDigest({
    dedupKey: rawDedupKey,
    title: cleanTitle,
    context: cleanContext,
    options: cleanOptions,
  })
  const decisionRes = await ctx.targets.forwardUserHub(
    ctx.tokenRecord.userID,
    new Request("https://hub.internal/internal/mcp/decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dedup_key: rawDedupKey,
        agent_token_id: ctx.tokenRecord.id,
        owner_user_id: ctx.tokenRecord.userID,
        title: cleanTitle,
        context: cleanContext,
        options_json: JSON.stringify(cleanOptions),
        urgency,
        card_digest: cardDigest,
        expires_at: expiresAt,
      }),
    }),
  )
  if (!decisionRes.ok) {
    return mcpErr(ctx.rpcID, -32000, `Failed to enqueue personal decision (${decisionRes.status}).`)
  }
  const decisionOpt = decodePersonalDecision(await decisionRes.json())
  if (Option.isNone(decisionOpt)) {
    return mcpErr(ctx.rpcID, -32000, "Invalid decision response from user hub.")
  }
  const decision = decisionOpt.value
  const upsertRes = await ctx.targets.forwardUserHub(
    ctx.tokenRecord.userID,
    new Request("https://hub.internal/internal/attention/upsert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actor: "agent",
        epoch: ctx.now,
        item: {
          dedup_key: decision.dedup_key,
          source_kind: "decision",
          source_provider: "mcp",
          space_id: null,
          decision_id: decision.id,
          bucket: decision.status === "answered" ? "done" : "needs_you",
          urgency,
          title: cleanTitle,
          sender_name: "External Agent (MCP)",
          summary_context: cleanContext,
          options_json: JSON.stringify(cleanOptions),
          hidden,
          hidden_reason: hiddenReason,
          expires_at: decision.expires_at,
          updated_at: ctx.now,
        },
      }),
    }),
  )
  const upserted = upsertRes.ok ? Option.getOrUndefined(decodeUpsertedItem(await upsertRes.json())) : undefined
  return mcpOk(
    ctx.rpcID,
    AttentionMcp.tagUntrustedExternal({
      handle: decision.id,
      decision_id: decision.id,
      item_id: upserted?.item?.id ?? decision.id,
      dedup_key: decision.dedup_key,
      status: decision.status === "open" ? "pending" : decision.status,
      expires_at: decision.expires_at,
    }),
  )
}

async function handleUpdateChecklist(ctx: McpContext, args: McpArgs): Promise<Response> {
  const rawDedupKey = typeof args.dedup_key === "string" ? args.dedup_key.trim() : ""
  const rawContext = typeof args.context === "string" ? args.context : ""
  const parsedSteps = decodeDoneSteps(args.done_steps)
  if (!rawDedupKey || Option.isNone(parsedSteps)) {
    return mcpErr(ctx.rpcID, -32602, "update_checklist requires dedup_key, context, and done_steps[].")
  }
  const spaceResult = await resolveSpaceScope(ctx, args.target_space_id ?? args.space_id)
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID

  const cleanContext = AttentionMcp.clampContextWords(AttentionMcp.sanitizeTier3Text(rawContext))
  const cleanSteps = AttentionMcp.clampDoneSteps(parsedSteps.value)
  const cleanTitle =
    typeof args.title === "string" && args.title.trim().length > 0
      ? AttentionMcp.sanitizeTier3Text(args.title)
      : undefined
  const statusOpt = decodeBucket(args.status)
  if (args.status !== undefined && Option.isNone(statusOpt)) {
    return mcpErr(ctx.rpcID, -32602, "Invalid status. Valid values: needs_you, in_progress, later, done.")
  }
  const bucket: Attention.Bucket = Option.isSome(statusOpt) ? statusOpt.value : "in_progress"

  if (spaceID) {
    const res = await ctx.targets.forwardSocial(
      spaceID,
      new Request("https://social.internal/__bwf_internal__/mcp/checklist", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bwf-tenant-id": spaceID,
        },
        body: JSON.stringify({
          dedup_key: rawDedupKey,
          owner_user_id: ctx.tokenRecord.userID,
          ...(cleanTitle ? { title: cleanTitle } : null),
          context: cleanContext,
          done_steps: cleanSteps,
          status: bucket,
        }),
      }),
    )
    if (!res.ok) {
      return mcpErr(ctx.rpcID, -32000, `Failed to update space checklist (${res.status}).`)
    }
    const result = asRecord(await res.json()) ?? {}
    return mcpOk(ctx.rpcID, AttentionMcp.tagUntrustedExternal(result))
  }

  const upsertRes = await ctx.targets.forwardUserHub(
    ctx.tokenRecord.userID,
    new Request("https://hub.internal/internal/attention/upsert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actor: "agent",
        epoch: ctx.now,
        item: {
          dedup_key: rawDedupKey,
          source_kind: "thread",
          source_provider: "mcp",
          space_id: null,
          bucket,
          urgency: 5,
          ...(cleanTitle ? { title: cleanTitle } : null),
          sender_name: "External Agent (MCP)",
          summary_context: cleanContext,
          summary_done_json: JSON.stringify(cleanSteps),
          hidden: false,
          updated_at: ctx.now,
        },
      }),
    }),
  )
  if (!upsertRes.ok) {
    return mcpErr(ctx.rpcID, -32000, `Failed to update personal checklist (${upsertRes.status}).`)
  }
  const upserted = Option.getOrUndefined(decodeUpsertedItem(await upsertRes.json()))
  return mcpOk(
    ctx.rpcID,
    AttentionMcp.tagUntrustedExternal({
      ok: true,
      item_id: upserted?.item?.id ?? rawDedupKey,
      dedup_key: rawDedupKey,
      bucket,
      steps: cleanSteps.length,
    }),
  )
}

async function handleReadStandingPreferences(ctx: McpContext, args: McpArgs): Promise<Response> {
  if (args.scope !== undefined && args.scope !== "space" && args.scope !== "personal" && args.scope !== "all") {
    return mcpErr(ctx.rpcID, -32602, "Invalid scope. Valid values: space, personal, all.")
  }
  const scope = args.scope === "space" || args.scope === "personal" || args.scope === "all" ? args.scope : "all"
  if (ctx.tokenRecord.tenantID && scope === "personal") {
    return mcpErr(ctx.rpcID, -32003, "Space-scoped agent token cannot read personal standing preferences.")
  }
  const rules: Array<JsonObject> = []

  if (!ctx.tokenRecord.tenantID && (scope === "personal" || scope === "all")) {
    const personalRes = await ctx.targets.forwardUserHub(
      ctx.tokenRecord.userID,
      new Request("https://hub.internal/internal/memory/personal?types=feedback,user", { method: "GET" }),
    )
    if (personalRes.ok) {
      const data = Option.getOrUndefined(decodePersonalMemoryFiles(await personalRes.json()))
      for (const file of data?.files ?? []) {
        rules.push({
          scope: "personal",
          path: file.path,
          memory_type: file.memory_type,
          content: file.content,
          version: file.version,
          updated_at: file.updated_at,
        })
      }
    }
  }

  if (scope === "space" || scope === "all") {
    const spaceResult = await resolveSpaceScope(ctx, args.space_id ?? args.target_space_id)
    if (!spaceResult.ok) return spaceResult.response
    if (spaceResult.spaceID) {
      const projectParam =
        typeof args.project_id === "string" && args.project_id.trim().length > 0
          ? `?project_id=${encodeURIComponent(args.project_id.trim())}`
          : ""
      const spaceRes = await ctx.targets.forwardSocial(
        spaceResult.spaceID,
        new Request(`https://social.internal/__bwf_internal__/mcp/preferences${projectParam}`, {
          method: "GET",
          headers: { "x-bwf-tenant-id": spaceResult.spaceID },
        }),
      )
      if (spaceRes.ok) {
        const data = Option.getOrUndefined(decodeSpaceRules(await spaceRes.json()))
        for (const rule of data?.rules ?? []) {
          rules.push(rule)
        }
      }
    }
  }

  return mcpOk(ctx.rpcID, { scope, rules })
}

async function handlePollDecision(ctx: McpContext, args: McpArgs): Promise<Response> {
  const handle = typeof args.handle === "string" && args.handle.trim().length > 0 ? args.handle.trim() : undefined
  const dedupKey =
    typeof args.dedup_key === "string" && args.dedup_key.trim().length > 0 ? args.dedup_key.trim() : undefined
  const query = handle
    ? `handle=${encodeURIComponent(handle)}`
    : dedupKey
      ? `dedup_key=${encodeURIComponent(dedupKey)}`
      : undefined
  if (!query) {
    return mcpErr(ctx.rpcID, -32602, "poll_decision requires handle or dedup_key.")
  }

  const spaceResult = await resolveSpaceScope(ctx, args.target_space_id ?? args.space_id)
  if (!spaceResult.ok) return spaceResult.response

  if (spaceResult.spaceID) {
    const spaceRes = await ctx.targets.forwardSocial(
      spaceResult.spaceID,
      new Request(`https://social.internal/__bwf_internal__/mcp/decision?${query}`, {
        method: "GET",
        headers: { "x-bwf-tenant-id": spaceResult.spaceID },
      }),
    )
    if (spaceRes.ok) {
      return mcpOk(ctx.rpcID, await spaceRes.json())
    }
    return mcpErr(ctx.rpcID, -32004, "Decision not found.")
  }

  if (ctx.tokenRecord.tenantID) {
    return mcpErr(ctx.rpcID, -32004, "Decision not found.")
  }

  const personalRes = await ctx.targets.forwardUserHub(
    ctx.tokenRecord.userID,
    new Request(`https://hub.internal/internal/mcp/decision?${query}`, { method: "GET" }),
  )
  if (personalRes.ok) {
    const recordOpt = decodePollDecisionRecord(await personalRes.json())
    if (Option.isNone(recordOpt)) {
      return mcpErr(ctx.rpcID, -32000, "Invalid decision record from user hub.")
    }
    const record = recordOpt.value
    return mcpOk(ctx.rpcID, {
      handle: record.id,
      decision_id: record.id,
      dedup_key: record.dedup_key,
      status: record.status === "open" ? "pending" : record.status,
      expires_at: record.expires_at,
      card_digest: record.card_digest,
      ...(record.status === "answered"
        ? {
            option_id: record.selected_option_id,
            answered_by: record.approved_by_user_id,
            answered_by_user_id: record.approved_by_user_id,
            answered_at: record.resolved_at,
            digest: record.resolution_digest,
            signature: record.signature,
          }
        : null),
    })
  }

  const userTenants = await Effect.runPromise(ctx.store.listTenantsForUser(ctx.tokenRecord.userID))
  for (const summary of userTenants) {
    if (!Rbac.allows(summary.role, "channel.write")) continue
    const spaceRes = await ctx.targets.forwardSocial(
      summary.id,
      new Request(`https://social.internal/__bwf_internal__/mcp/decision?${query}`, {
        method: "GET",
        headers: { "x-bwf-tenant-id": summary.id },
      }),
    )
    if (spaceRes.ok) {
      return mcpOk(ctx.rpcID, await spaceRes.json())
    }
  }

  return mcpErr(ctx.rpcID, -32004, "Decision not found.")
}
