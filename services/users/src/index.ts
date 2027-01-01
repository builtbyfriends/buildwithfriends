import { AttentionMcp } from "@bwf/core/attention/mcp"
import { AttentionMemory } from "@bwf/core/attention/memory"
import { HubEngine } from "@bwf/core/hub/engine"
import { SearchEngine } from "@bwf/core/search/engine"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Attention } from "@bwf/schema/attention"
import { Hub } from "@bwf/schema/hub"
import { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"
import { greet, handleMessage, publish } from "./protocol.js"
import type { HubHost, HubSocket } from "./protocol.js"

export interface UserHubEnv {
  readonly MCP_SIGNING_SECRET?: string
}

interface DurableObjectContext {
  readonly storage: {
    readonly sql: SocialEngine.SqlStorageAdapter
    readonly transactionSync?: <T>(fn: () => T) => T
    readonly setAlarm?: (scheduledTime: number | Date) => Promise<void>
    readonly deleteAlarm?: () => Promise<void>
  }
  blockConcurrencyWhile(callback: () => Promise<void>): Promise<void>
  acceptWebSocket(ws: HubSocket): void
  getWebSockets(): Array<HubSocket>
  setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void
}

const decodePublish = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ payloads: Schema.Array(Hub.Payload) })),
)
const decodeSpacePoke = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tenantID: Tenant.ID,
      channelID: Schema.optional(Schema.String),
      epoch: Schema.optional(Schema.String),
      head: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      mention: Schema.optional(Schema.Boolean),
    }),
  ),
)
const decodeUpsert = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.UpsertInput))
const decodeAction = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.ActionInput))
const decodeReorder = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.ReorderInput))
const decodeWipeSpace = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.WipeSpaceInput))
const InvalidRequestBody = Schema.TaggedStruct("Bwf.InvalidRequestError", {
  message: Schema.String,
})
const NotFoundBody = Schema.TaggedStruct("Bwf.NotFoundError", {
  message: Schema.String,
})
const ServiceUnavailableBody = Schema.TaggedStruct("Bwf.ServiceUnavailableError", {
  message: Schema.String,
})
const ConflictBody = Schema.TaggedStruct("Bwf.ConflictError", {
  message: Schema.String,
})
const MemoryConflictBody = Schema.TaggedStruct("Bwf.ConflictError", {
  conflict: Schema.Literal(true),
  message: Schema.String,
  current: Schema.NullOr(Attention.PersonalMemoryFile),
})

const decodeString = Schema.decodeUnknownOption(Schema.String)
const decodeNumber = Schema.decodeUnknownOption(Schema.Number)
const decodeBoolean = Schema.decodeUnknownOption(Schema.Boolean)
const decodePersonalMemoryType = Schema.decodeUnknownOption(Attention.PersonalMemoryType)
const SearchKindSchema = Schema.Literals([
  "channel",
  "project",
  "issue",
  "decision",
  "memory",
  "member",
  "attention",
  "message",
  "room_message",
  "issue_comment",
  "media",
  "thread",
])
const decodeSearchQuery = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      kinds: Schema.optional(Schema.Array(SearchKindSchema)),
      scopeID: Schema.optional(Schema.String),
      author: Schema.optional(Schema.String),
      after: Schema.optional(Schema.Number),
      before: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
      offset: Schema.optional(Schema.Number),
      searchID: Schema.optional(Schema.String),
      now: Schema.optional(Schema.Number),
    }),
  ),
)

type OutboundAuditResult = {
  dispatched: boolean
  executed_at: number
  actor_user_id: string
  action_kind: string
  target_provider: string | null
  status?: number
  error?: string
}

type SpacePokePayload = {
  type: "space.poke"
  tenantID: Tenant.ID
  channelID?: string
  epoch?: string
  head?: number
  mention?: boolean
}

type TeachMemoryDelta = NonNullable<
  Extract<ReturnType<typeof AttentionMemory.resolveTeachRule>, { readonly ok: true }>["delta"]
>

type TeachMemoryUnsavedResponse = {
  ok: true
  saved: false
  remembered: false
  trigger: Attention.TeachMemoryInput["trigger"]
  rule: string
  rule_line: string
  delta?: TeachMemoryDelta
  file: null
}

type TeachMemorySavedResponse = {
  ok: true
  saved: true
  remembered: true
  trigger: Attention.TeachMemoryInput["trigger"]
  rule: string
  rule_line: string
  delta?: TeachMemoryDelta
  version: number
  path: string
  file: Attention.PersonalMemoryFile
}

/** An answer to an outside agent is signed, so without a secret nobody may ask. */
const SIGNING_UNAVAILABLE = ServiceUnavailableBody.make({ message: "MCP_SIGNING_SECRET is not configured." })

const decodePersonalMemoryUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      content: Schema.String,
      memory_type: Schema.optional(Attention.PersonalMemoryType),
      memoryType: Schema.optional(Attention.PersonalMemoryType),
      expected_version: Schema.optional(Schema.Number),
      expectedVersion: Schema.optional(Schema.Number),
      updated_by: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
    }),
  ),
)
const decodeTeachMemory = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.TeachMemoryInput))
const decodeViewPreference = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.ViewPreference))
const decodeSpotlightsSeen = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.SpotlightsSeen))
const decodePersonalMcpDecision = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dedup_key: Schema.String.check(Schema.isNonEmpty()),
      agent_token_id: Schema.String.check(Schema.isNonEmpty()),
      owner_user_id: Schema.String.check(Schema.isNonEmpty()),
      title: Schema.String.check(Schema.isNonEmpty()),
      context: Schema.String,
      options_json: Schema.String,
      urgency: Attention.UrgencyLevel,
      card_digest: Schema.String.check(Schema.isNonEmpty()),
      expires_at: Schema.Number,
    }),
  ),
)
const decodeResolveMcpDecision = Schema.decodeUnknownOption(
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
const decodeScheduleOutbound = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      actor_user_id: Schema.String.check(Schema.isNonEmpty()),
      action_kind: Schema.String.check(Schema.isNonEmpty()),
      target_provider: Schema.optional(Schema.NullOr(Schema.String)),
      attention_id: Schema.optional(Schema.NullOr(Schema.String)),
      payload: Schema.optional(Schema.Unknown),
      draft_snapshot: Schema.optional(Schema.NullOr(Schema.String)),
      undo_window_ms: Schema.optional(Schema.Number),
    }),
  ),
)
const decodeTriageConfigUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      api_key: Schema.optional(Schema.NullOr(Schema.String)),
      base_url: Schema.optional(Schema.NullOr(Schema.String)),
      model: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)

/**
 * One per account, named by user ID. Every signed-in device keeps a socket here whichever tenant
 * it has open; the edge gateway authenticates the socket and publishes control-plane changes.
 */
export class UserHubDO {
  readonly ctx: DurableObjectContext
  readonly env: UserHubEnv
  readonly host: HubHost

  constructor(ctx: DurableObjectContext, env: UserHubEnv = {}) {
    this.ctx = ctx
    this.env = env
    const storage = ctx.storage
    const sql: SocialEngine.SqlStorageAdapter = storage.transactionSync
      ? {
          exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
          transactionSync: (fn) => (storage.transactionSync ? storage.transactionSync(fn) : fn()),
        }
      : storage.sql
    this.host = { sql, getSockets: () => ctx.getWebSockets(), now: () => Date.now() }
    // Heartbeats are answered without waking the object from hibernation.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'))
    void ctx.blockConcurrencyWhile(async () => {
      HubEngine.migrate(sql)
      SearchEngine.migrateSearchSchema(sql, "hub")
    })
  }

  private signingSecret(): string | undefined {
    return this.env.MCP_SIGNING_SECRET?.trim() || undefined
  }

  private async syncAlarm(): Promise<void> {
    const nextAlarm = HubEngine.nextHubAlarmAt(this.host.sql)
    if (nextAlarm !== undefined && this.ctx.storage.setAlarm) {
      await this.ctx.storage.setAlarm(nextAlarm)
      return
    }
    if (nextAlarm === undefined && this.ctx.storage.deleteAlarm) {
      await this.ctx.storage.deleteAlarm()
    }
  }

  private async executeDueOutboundActions(now = Date.now()): Promise<void> {
    const due = HubEngine.claimDuePersonalOutboundActions(this.host.sql, now)
    for (const action of due) {
      const auditResult: OutboundAuditResult = {
        dispatched: true,
        executed_at: now,
        actor_user_id: action.actor_user_id,
        action_kind: action.action_kind,
        target_provider: action.target_provider,
      }
      HubEngine.recordPersonalOutboundAuditResult(
        this.host.sql,
        action.id,
        auditResult,
        action.claimed_at ?? undefined,
        now,
      )
    }
  }

  async alarm(): Promise<void> {
    const now = this.host.now()
    try {
      const expired = HubEngine.expireDuePersonalMcpDecisions(this.host.sql, now)
      for (const decision of expired) {
        const existing = HubEngine.getAttentionByDedupKey(this.host.sql, decision.dedup_key)
        if (existing) {
          const result = HubEngine.applyAttentionAction(this.host.sql, existing.id, { action: "archive" }, now)
          if (result.kind === "upserted") {
            publish(this.host, [{ type: "attention.upserted", item: result.item }])
          }
        }
      }
      await this.executeDueOutboundActions(now)
    } finally {
      await this.syncAlarm()
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      greet(this.host, pair[1])
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    if (request.method === "GET" && url.pathname === "/internal/head") {
      return json(200, { epoch: HubEngine.epoch(this.host.sql), head: HubEngine.head(this.host.sql) })
    }
    if (request.method === "GET" && url.pathname === "/internal/state") {
      return json(200, {
        epoch: HubEngine.epoch(this.host.sql),
        head: HubEngine.head(this.host.sql),
        attention: HubEngine.listAttention(this.host.sql, { includeHidden: true }),
      })
    }
    if (request.method === "GET" && url.pathname.startsWith("/internal/attention/")) {
      const rawID = url.pathname.slice("/internal/attention/".length)
      if (!rawID || rawID.includes("/")) {
        return json(404, NotFoundBody.make({ message: "Attention item not found." }))
      }
      const id = decodeURIComponent(rawID)
      const item = HubEngine.getAttention(this.host.sql, id) ?? HubEngine.getAttentionByDedupKey(this.host.sql, id)
      if (!item) {
        return json(404, NotFoundBody.make({ message: "Attention item not found." }))
      }
      return json(200, item)
    }
    if (request.method === "POST" && url.pathname === "/__bwf_internal__/search") {
      const parsed = decodeSearchQuery(await request.text())
      if (Option.isNone(parsed)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid search payload." }))
      }
      return json(200, SearchEngine.queryIndex(this.host.sql, "hub", parsed.value))
    }
    if (request.method === "POST" && url.pathname === "/internal/publish") {
      const body = decodePublish(await request.text())
      if (Option.isNone(body)) return json(400, InvalidRequestBody.make({ message: "Invalid hub payloads." }))
      return json(200, { head: publish(this.host, body.value.payloads) })
    }
    if (request.method === "POST" && url.pathname === "/internal/space/poke") {
      const body = decodeSpacePoke(await request.text())
      if (Option.isNone(body)) return json(400, InvalidRequestBody.make({ message: "Invalid space poke." }))
      const poke: SpacePokePayload = {
        type: "space.poke",
        tenantID: body.value.tenantID,
      }
      if (body.value.channelID !== undefined) poke.channelID = body.value.channelID
      if (body.value.epoch !== undefined) poke.epoch = body.value.epoch
      if (body.value.head !== undefined) poke.head = body.value.head
      if (body.value.mention !== undefined) poke.mention = body.value.mention
      if (!HubEngine.shouldAppendSpacePoke(this.host.sql, poke)) {
        return json(200, { head: HubEngine.head(this.host.sql), coalesced: true })
      }
      return json(200, { head: publish(this.host, [poke]), coalesced: false })
    }
    if (request.method === "POST" && url.pathname === "/internal/attention/upsert") {
      const body = decodeUpsert(await request.text())
      if (Option.isNone(body))
        return json(400, InvalidRequestBody.make({ message: "Invalid attention upsert payload." }))
      const result = HubEngine.upsertAttention(this.host.sql, body.value, this.host.now())
      if (result.applied) {
        publish(this.host, [{ type: "attention.upserted", item: result.item }])
      }
      return json(200, result)
    }
    if (request.method === "POST" && url.pathname === "/internal/attention/action") {
      const body = decodeAction(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid attention action payload." }))
      }
      const now = this.host.now()
      const action = body.value.action
      if (action === "reopen_toast") {
        const toastCreatedAt = Option.getOrUndefined(decodeNumber(body.value.payload?.toast_created_at))
        if (toastCreatedAt !== undefined && now - toastCreatedAt > 120_000) {
          return json(200, { ok: true, reopened: false, expired: true })
        }
        if (!body.value.id) {
          return json(200, { ok: true, reopened: false, expired: true })
        }
        const reopenResult = HubEngine.applyAttentionAction(
          this.host.sql,
          body.value.id,
          { ...body.value, action: "reopen" },
          now,
        )
        if (reopenResult.kind !== "upserted") {
          return json(200, { ok: true, reopened: false, expired: true })
        }
        publish(this.host, [{ type: "attention.upserted", item: reopenResult.item }])
        return json(200, reopenResult.item)
      }

      let targetID = body.value.id?.trim() ?? ""
      if (!targetID && (action === "global_allow" || action === "global_deny")) {
        const allowEmptyNoop = body.value.payload?.allow_empty_noop === true
        const openItems = HubEngine.listAttention(this.host.sql, { bucket: "needs_you", includeHidden: false })
        if (allowEmptyNoop || openItems.length === 0) {
          return json(200, { ok: true, noop: true })
        }
        targetID = openItems[0].id
      }
      if (!targetID) {
        return json(400, InvalidRequestBody.make({ message: "Invalid attention action payload." }))
      }

      const result = HubEngine.applyAttentionAction(this.host.sql, targetID, body.value, now)
      if (result.kind === "not_found") {
        return json(404, NotFoundBody.make({ message: "Attention item not found." }))
      }
      if (result.kind === "invalid") {
        return json(400, InvalidRequestBody.make({ message: result.message }))
      }
      if (result.kind === "removed") {
        publish(this.host, [{ type: "attention.removed", id: result.id, space_id: result.space_id }])
        return json(200, { removed: true, id: result.id })
      }
      const chosenOptionID = HubEngine.resolveChosenOptionID(body.value, result.item.options_json)
      if (
        body.value.action === "choose_option" &&
        chosenOptionID &&
        result.item.source_provider === "mcp" &&
        result.item.space_id === null
      ) {
        const decision = HubEngine.getPersonalMcpDecision(
          this.host.sql,
          result.item.decision_id ?? result.item.dedup_key,
        )
        const secret = this.signingSecret()
        if (decision && secret) {
          const answeredBy = request.headers.get("x-bwf-user-id") ?? decision.owner_user_id
          const signed = await AttentionMcp.signDecisionResolution(secret, {
            handle: decision.id,
            dedup_key: decision.dedup_key,
            card_digest: decision.card_digest,
            option_id: chosenOptionID,
            answered_by: answeredBy,
            answered_at: now,
          })
          HubEngine.resolvePersonalMcpDecision(this.host.sql, decision.id, {
            option_id: chosenOptionID,
            approved_by_user_id: answeredBy,
            approved_by_name: request.headers.get("x-bwf-user-name"),
            resolution_digest: signed.digest,
            signature: signed.signature,
            now,
          })
        }
      }
      if (body.value.action === "restore" || body.value.action === "restore_and_remember") {
        const nestedPayload = body.value.payload
        const nestedRemember = Option.getOrUndefined(decodeBoolean(nestedPayload?.remember))
        const remember = body.value.remember ?? nestedRemember ?? true
        const nestedScope =
          nestedPayload?.scope === "personal" || nestedPayload?.scope === "space" ? nestedPayload.scope : undefined
        const scope = body.value.scope ?? nestedScope
        const nestedRule = Option.getOrUndefined(
          Option.orElse(decodeString(nestedPayload?.rule_text), () => decodeString(nestedPayload?.rule)),
        )
        const ruleText = body.value.rule_text ?? body.value.rule ?? nestedRule
        const writePersonal =
          remember !== false && (scope === "personal" || (scope !== "space" && result.item.space_id === null))
        if (writePersonal) {
          const ruleLine = HubEngine.formatRestoreStandingRule(result.item, ruleText)
          HubEngine.appendPersonalStandingRule(this.host.sql, {
            ruleLine,
            updatedBy: request.headers.get("x-bwf-user-id") ?? "user",
            now,
          })
        }
      }
      if (
        body.value.action === "hide_and_remember" ||
        (body.value.action === "hide" && (body.value.remember === true || body.value.payload?.remember === true))
      ) {
        const nestedPayload = body.value.payload
        const nestedScope =
          nestedPayload?.scope === "personal" || nestedPayload?.scope === "space" ? nestedPayload.scope : undefined
        const scope = body.value.scope ?? nestedScope
        const writePersonal = scope === "personal" || (scope !== "space" && result.item.space_id === null)
        if (writePersonal) {
          const nestedRule = Option.getOrUndefined(
            Option.orElse(decodeString(nestedPayload?.rule_text), () => decodeString(nestedPayload?.rule)),
          )
          const explicitRule = body.value.rule_text ?? body.value.rule ?? nestedRule
          const sender = Option.getOrElse(decodeString(nestedPayload?.sender), () => result.item.sender_name)
          const subject = Option.getOrElse(decodeString(nestedPayload?.subject), () => result.item.title)
          const firstLine = Option.getOrElse(decodeString(nestedPayload?.first_line), () =>
            AttentionMemory.extractFirstLine(result.item.summary_context),
          )
          const reason =
            body.value.hidden_reason ??
            Option.getOrElse(decodeString(nestedPayload?.reason), () => result.item.hidden_reason)
          const ruleLine = explicitRule?.trim()
            ? explicitRule.trim().startsWith("- ")
              ? explicitRule.trim()
              : `- ${explicitRule.trim()}`
            : AttentionMemory.formatHideFingerprintRule({
                sender,
                subject,
                first_line: firstLine,
                reason,
                source_provider: result.item.source_provider,
              })
          HubEngine.appendPersonalStandingRule(this.host.sql, {
            ruleLine,
            updatedBy: request.headers.get("x-bwf-user-id") ?? "user",
            now,
          })
        }
      }
      publish(this.host, [{ type: "attention.upserted", item: result.item }])
      return json(200, result.item)
    }
    if (request.method === "POST" && url.pathname === "/internal/attention/reorder") {
      const body = decodeReorder(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid attention reorder payload." }))
      }
      const existing = HubEngine.getAttention(this.host.sql, body.value.id)
      if (!existing) {
        return json(404, NotFoundBody.make({ message: "Attention item not found." }))
      }
      const updated = HubEngine.reorderAttention(this.host.sql, body.value, this.host.now())
      if (updated.length > 0) {
        publish(
          this.host,
          updated.map((item) => ({ type: "attention.upserted" as const, item })),
        )
      }
      return json(200, { updated })
    }
    if (request.method === "POST" && url.pathname === "/internal/attention/wipe-space") {
      const body = decodeWipeSpace(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid wipe-space payload." }))
      }
      const wiped = HubEngine.wipeSpaceAttention(this.host.sql, body.value.space_id)
      publish(this.host, [{ type: "attention.space_wiped", space_id: body.value.space_id }])
      return json(200, { wiped })
    }

    // Personal Memory (standing preferences for read_standing_preferences & Teach the Inbox)
    if (request.method === "GET" && url.pathname === "/internal/memory/personal") {
      const typesParam = url.searchParams.get("types")
      const types = typesParam
        ? typesParam.split(",").flatMap((t) => {
            const decoded = decodePersonalMemoryType(t.trim())
            return Option.isSome(decoded) ? [decoded.value] : []
          })
        : undefined
      const path = url.searchParams.get("path")?.trim() || AttentionMemory.DEFAULT_STANDING_RULES_PATH
      const files = HubEngine.listPersonalMemory(this.host.sql, types)
      const primary = HubEngine.readPersonalMemory(this.host.sql, path)
      return json(200, {
        path,
        content: primary?.content ?? "",
        memory_type: primary?.memory_type ?? "feedback",
        version: primary?.version ?? 0,
        updated_by: primary?.updated_by ?? "",
        updated_at: primary?.updated_at ?? 0,
        files,
      })
    }
    if (request.method === "PUT" && url.pathname === "/internal/memory/personal") {
      const body = decodePersonalMemoryUpdate(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid personal memory payload." }))
      }
      const expectedVersion = body.value.expected_version ?? body.value.expectedVersion
      if (expectedVersion === undefined || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
        return json(400, InvalidRequestBody.make({ message: "expectedVersion must be a non-negative integer." }))
      }
      const path = body.value.path ?? AttentionMemory.DEFAULT_STANDING_RULES_PATH
      const memoryType = body.value.memory_type ?? body.value.memoryType ?? "feedback"
      const updatedBy = body.value.updated_by ?? request.headers.get("x-bwf-user-id") ?? "user"
      const result = HubEngine.updatePersonalMemory(this.host.sql, {
        path,
        content: body.value.content,
        memoryType,
        expectedVersion,
        updatedBy,
        now: this.host.now(),
      })
      if (!result.ok) {
        return json(
          409,
          MemoryConflictBody.make({
            conflict: true,
            message: "Memory version conflict.",
            current: result.current ?? null,
          }),
        )
      }
      return json(200, result.file)
    }
    if (request.method === "POST" && url.pathname === "/internal/memory/teach") {
      const body = decodeTeachMemory(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid teach memory payload." }))
      }
      const input = body.value
      const resolved = AttentionMemory.resolveTeachRule(input)
      if (!resolved.ok) {
        return json(400, InvalidRequestBody.make({ message: resolved.message }))
      }
      const ruleLine = resolved.ruleLine
      const delta = resolved.delta
      if (input.remember === false) {
        const unsaved: TeachMemoryUnsavedResponse = {
          ok: true,
          saved: false,
          remembered: false,
          trigger: input.trigger,
          rule: ruleLine,
          rule_line: ruleLine,
          file: null,
        }
        if (delta) unsaved.delta = delta
        return json(200, unsaved)
      }
      const path = input.path ?? AttentionMemory.DEFAULT_STANDING_RULES_PATH
      const existing = HubEngine.readPersonalMemory(this.host.sql, path)
      const explicitExpected = input.expectedVersion ?? input.expected_version
      const expectedVersion = explicitExpected ?? existing?.version ?? 0
      const merged = AttentionMemory.mergeStandingRuleMarkdown({
        existingContent: existing?.content,
        ruleLine,
        heading: "# Standing Preference Rules",
      })
      const updatedBy = request.headers.get("x-bwf-user-id") ?? "user"
      const result = HubEngine.updatePersonalMemory(this.host.sql, {
        path,
        content: merged.content,
        memoryType: "feedback",
        expectedVersion,
        updatedBy,
        now: this.host.now(),
      })
      if (!result.ok) {
        return json(
          409,
          MemoryConflictBody.make({
            conflict: true,
            message: "Memory version conflict.",
            current: result.current ?? null,
          }),
        )
      }
      const saved: TeachMemorySavedResponse = {
        ok: true,
        saved: true,
        remembered: true,
        trigger: input.trigger,
        rule: ruleLine,
        rule_line: ruleLine,
        version: result.file.version,
        path: result.file.path,
        file: result.file,
      }
      if (delta) saved.delta = delta
      return json(200, saved)
    }

    // Per-User Attention View Preference (inbox | board | digest)
    if (request.method === "GET" && url.pathname === "/internal/preferences/view") {
      return json(200, { view: HubEngine.getViewPreference(this.host.sql) })
    }
    if (request.method === "PUT" && url.pathname === "/internal/preferences/view") {
      const body = decodeViewPreference(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid view mode. Expected inbox, board, or digest." }))
      }
      const saved = HubEngine.setViewPreference(this.host.sql, body.value.view)
      return json(200, { view: saved })
    }

    // Which spotlights the person has seen
    if (request.method === "GET" && url.pathname === "/internal/preferences/spotlights") {
      return json(200, { seen: HubEngine.getSpotlightsSeen(this.host.sql) })
    }
    if (request.method === "POST" && url.pathname === "/internal/preferences/spotlights") {
      const body = decodeSpotlightsSeen(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid spotlights. Expected a list of ids in seen." }))
      }
      return json(200, { seen: HubEngine.addSpotlightsSeen(this.host.sql, body.value.seen) })
    }

    // Personal Triage Configuration (BYO key stored in user-scoped DO SQLite)
    if (request.method === "GET" && url.pathname === "/internal/triage/config") {
      const config = HubEngine.getTriageConfig(this.host.sql) ?? {
        enabled: true,
        api_key: null,
        base_url: null,
        model: null,
        updated_at: 0,
      }
      return json(200, config)
    }
    if (request.method === "PUT" && url.pathname === "/internal/triage/config") {
      const body = decodeTriageConfigUpdate(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid triage config payload." }))
      }
      const saved = HubEngine.upsertTriageConfig(this.host.sql, body.value, this.host.now())
      return json(200, saved)
    }

    // Personal MCP Durable Decision Queue
    if (request.method === "POST" && url.pathname === "/internal/mcp/decision") {
      if (!this.signingSecret()) return json(503, SIGNING_UNAVAILABLE)
      const body = decodePersonalMcpDecision(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid MCP decision payload." }))
      }
      const record = HubEngine.upsertPersonalMcpDecision(this.host.sql, body.value, this.host.now())
      await this.syncAlarm()
      return json(200, record)
    }
    if (request.method === "GET" && url.pathname === "/internal/mcp/decision") {
      const lookup = url.searchParams.get("handle") ?? url.searchParams.get("dedup_key")
      if (!lookup) {
        return json(400, InvalidRequestBody.make({ message: "handle or dedup_key is required." }))
      }
      const record = HubEngine.getPersonalMcpDecision(this.host.sql, lookup)
      if (!record) return json(404, NotFoundBody.make({ message: "MCP decision not found." }))
      return json(200, record)
    }
    if (request.method === "POST" && url.pathname === "/internal/mcp/decision/resolve") {
      const secret = this.signingSecret()
      if (!secret) return json(503, SIGNING_UNAVAILABLE)
      const body = decodeResolveMcpDecision(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid MCP resolution payload." }))
      }
      const lookup = body.value.handle ?? body.value.dedup_key
      if (!lookup) {
        return json(400, InvalidRequestBody.make({ message: "handle or dedup_key is required." }))
      }
      const existing = HubEngine.getPersonalMcpDecision(this.host.sql, lookup)
      if (!existing) return json(404, NotFoundBody.make({ message: "MCP decision not found." }))
      const now = this.host.now()
      const signed = await AttentionMcp.signDecisionResolution(secret, {
        handle: existing.id,
        dedup_key: existing.dedup_key,
        card_digest: existing.card_digest,
        option_id: body.value.option_id,
        answered_by: body.value.approved_by_user_id,
        answered_at: now,
      })
      const resolved = HubEngine.resolvePersonalMcpDecision(this.host.sql, existing.id, {
        option_id: body.value.option_id,
        approved_by_user_id: body.value.approved_by_user_id,
        approved_by_name: body.value.approved_by_name,
        resolution_digest: signed.digest,
        signature: signed.signature,
        now,
      })
      if (!resolved) {
        return json(409, ConflictBody.make({ message: `MCP decision is already ${existing.status}.` }))
      }
      await this.syncAlarm()
      return json(200, resolved)
    }

    // Personal 10-Second Outbound Undo Queue
    if (request.method === "POST" && url.pathname === "/internal/outbound") {
      const body = decodeScheduleOutbound(await request.text())
      if (Option.isNone(body)) {
        return json(400, InvalidRequestBody.make({ message: "Invalid outbound payload." }))
      }
      const action = HubEngine.schedulePersonalOutboundAction(this.host.sql, {
        actor_user_id: body.value.actor_user_id,
        action_kind: body.value.action_kind,
        target_provider: body.value.target_provider,
        attention_id: body.value.attention_id,
        payload: body.value.payload ?? {},
        draft_snapshot: body.value.draft_snapshot,
        undoWindowMs: body.value.undo_window_ms,
        now: this.host.now(),
      })
      await this.syncAlarm()
      return json(201, action)
    }
    if (request.method === "GET" && url.pathname === "/internal/outbound") {
      return json(200, { actions: HubEngine.listPersonalOutboundActions(this.host.sql) })
    }
    if (url.pathname.startsWith("/internal/outbound/")) {
      const cancelMatch = /^\/internal\/outbound\/([^/]+)\/cancel$/u.exec(url.pathname)
      if (request.method === "POST" && cancelMatch?.[1]) {
        const id = decodeURIComponent(cancelMatch[1])
        const result = HubEngine.cancelPersonalOutboundAction(this.host.sql, id, this.host.now())
        if (!result.ok) {
          if (result.reason === "not_found") {
            return json(404, NotFoundBody.make({ message: "Outbound action not found." }))
          }
          return json(409, ConflictBody.make({ message: `Cannot cancel outbound action (${result.reason}).` }))
        }
        await this.syncAlarm()
        return json(200, {
          id: result.action.id,
          status: "cancelled",
          restored_draft: result.action.draft_snapshot,
          cancelled_at: result.action.cancelled_at ?? this.host.now(),
        })
      }
      const idMatch = /^\/internal\/outbound\/([^/]+)$/u.exec(url.pathname)
      if (request.method === "GET" && idMatch?.[1]) {
        const id = decodeURIComponent(idMatch[1])
        const action = HubEngine.getPersonalOutboundAction(this.host.sql, id)
        if (!action) return json(404, NotFoundBody.make({ message: "Outbound action not found." }))
        return json(200, action)
      }
    }

    return json(404, NotFoundBody.make({ message: "Hub route not found." }))
  }

  webSocketMessage(ws: HubSocket, message: string | ArrayBuffer): void {
    handleMessage(this.host, ws, message instanceof ArrayBuffer ? new TextDecoder().decode(message) : message)
  }
}

function json<T>(status: number, body: T): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export default {
  fetch(): Response {
    return json(200, { service: "bwf-user-hub", ok: true })
  },
}
