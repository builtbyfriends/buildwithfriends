export * as HubEngine from "./engine.js"

import { Attention } from "@bwf/schema/attention"
import { Hub } from "@bwf/schema/hub"
import { Identifier } from "@bwf/schema/identifier"
import { Option, Schema } from "effect"
import { AttentionMemory } from "../attention/memory.js"
import { AttentionRank } from "../attention/rank.js"
import { runSqlTransaction } from "../social/engine.js"
import type { SqlStorageAdapter } from "../social/engine.js"

/**
 * One user's log in their hub Durable Object's SQLite: every payload gets the next `seq`, and a
 * client resumes from the last `seq` it applied, as Discord's gateway Resume does. The epoch names
 * this log, so a cursor from a log that was reset can never resume into it.
 */

interface EventRow extends Record<string, unknown> {
  readonly seq: number
  readonly id: string
  readonly at: number
  readonly payload: string
}

interface AttentionRow extends Record<string, unknown> {
  readonly id: string
  readonly dedup_key: string
  readonly source_kind: Attention.SourceKind
  readonly source_provider: string | null
  readonly space_id: string | null
  readonly project_id: string | null
  readonly thread_id: string | null
  readonly decision_id: string | null
  readonly bucket: Attention.Bucket
  readonly urgency: Attention.UrgencyLevel
  readonly human_urgency_override: number
  readonly placed_score: number | null
  readonly snoozed_until: number | null
  readonly claimed_by_user_id: string | null
  readonly claimed_by_name: string | null
  readonly title: string
  readonly sender_name: string | null
  readonly summary_context: string
  readonly summary_done_json: string
  readonly options_json: string
  readonly draft_text: string | null
  readonly hidden: number
  readonly hidden_reason: string | null
  readonly human_visibility_override: number
  readonly autonomy_mode: Attention.AutonomyMode
  readonly agent_epoch: number
  readonly expires_at: number | null
  readonly updated_at: number
}

const encodePayload = Schema.encodeSync(Schema.fromJsonString(Hub.Payload))
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Hub.Payload))

const ATTENTION_COLUMNS = `
  id, dedup_key, source_kind, source_provider, space_id, project_id, thread_id, decision_id,
  bucket, urgency, human_urgency_override, placed_score, snoozed_until,
  claimed_by_user_id, claimed_by_name, title, sender_name, summary_context,
  summary_done_json, options_json, draft_text, hidden, hidden_reason,
  human_visibility_override, autonomy_mode, agent_epoch, expires_at, updated_at
`

const decodeSourceKind = Schema.decodeUnknownOption(Attention.SourceKind)
const decodeBucket = Schema.decodeUnknownOption(Attention.Bucket)
const decodeUrgency = Schema.decodeUnknownOption(Attention.UrgencyLevel)
const decodeAutonomyMode = Schema.decodeUnknownOption(Attention.AutonomyMode)
const decodePersonalMemoryType = Schema.decodeUnknownOption(Attention.PersonalMemoryType)
const decodeHubOutboundStatus = Schema.decodeUnknownOption(
  Schema.Literals(["pending", "processing", "cancelled", "executed"]),
)
const decodeOptionEntries = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String) }))),
)

function parseMcpDecisionStatus(value: string): HubMcpDecisionStatus {
  if (value === "open" || value === "answered" || value === "closed" || value === "expired") return value
  return "open"
}

function copyAttentionItem(
  item: Attention.Item,
  patch: Partial<{
    readonly bucket: Attention.Bucket
    readonly urgency: Attention.UrgencyLevel
    readonly human_urgency_override: boolean
    readonly placed_score: number
    readonly snoozed_until: number | null
    readonly autonomy_mode: Attention.AutonomyMode
    readonly draft_text: string | null
    readonly claimed_by_user_id: string | null
    readonly claimed_by_name: string | null
    readonly hidden: boolean
    readonly hidden_reason: string | null
    readonly human_visibility_override: boolean
    readonly updated_at: number
  }>,
): Attention.Item {
  return new Attention.Item({
    id: item.id,
    dedup_key: item.dedup_key,
    source_kind: item.source_kind,
    source_provider: item.source_provider,
    space_id: item.space_id,
    project_id: item.project_id,
    thread_id: item.thread_id,
    decision_id: item.decision_id,
    bucket: patch.bucket ?? item.bucket,
    urgency: patch.urgency ?? item.urgency,
    human_urgency_override: patch.human_urgency_override ?? item.human_urgency_override,
    placed_score: patch.placed_score ?? item.placed_score,
    snoozed_until: "snoozed_until" in patch ? (patch.snoozed_until ?? null) : item.snoozed_until,
    claimed_by_user_id: "claimed_by_user_id" in patch ? (patch.claimed_by_user_id ?? null) : item.claimed_by_user_id,
    claimed_by_name: "claimed_by_name" in patch ? (patch.claimed_by_name ?? null) : item.claimed_by_name,
    title: item.title,
    sender_name: item.sender_name,
    summary_context: item.summary_context,
    summary_done_json: item.summary_done_json,
    options_json: item.options_json,
    draft_text: "draft_text" in patch ? (patch.draft_text ?? null) : item.draft_text,
    hidden: patch.hidden ?? item.hidden,
    hidden_reason: "hidden_reason" in patch ? (patch.hidden_reason ?? null) : item.hidden_reason,
    human_visibility_override: patch.human_visibility_override ?? item.human_visibility_override,
    autonomy_mode: patch.autonomy_mode ?? item.autonomy_mode,
    agent_epoch: item.agent_epoch,
    expires_at: item.expires_at,
    updated_at: patch.updated_at ?? item.updated_at,
  })
}

function rowToAttentionItem(row: AttentionRow): Attention.Item {
  return new Attention.Item({
    id: row.id,
    dedup_key: row.dedup_key,
    source_kind: Option.getOrElse(decodeSourceKind(row.source_kind), () => "thread" as const),
    source_provider: row.source_provider,
    space_id: row.space_id,
    project_id: row.project_id,
    thread_id: row.thread_id,
    decision_id: row.decision_id,
    bucket: Option.getOrElse(decodeBucket(row.bucket), () => "needs_you" as const),
    urgency: Option.getOrElse(decodeUrgency(row.urgency), () => 5 as const),
    human_urgency_override: row.human_urgency_override === 1,
    placed_score: row.placed_score,
    snoozed_until: row.snoozed_until,
    claimed_by_user_id: row.claimed_by_user_id,
    claimed_by_name: row.claimed_by_name,
    title: row.title,
    sender_name: row.sender_name,
    summary_context: row.summary_context,
    summary_done_json: row.summary_done_json,
    options_json: row.options_json,
    draft_text: row.draft_text,
    hidden: row.hidden === 1,
    hidden_reason: row.hidden_reason,
    human_visibility_override: row.human_visibility_override === 1,
    autonomy_mode: Option.getOrElse(decodeAutonomyMode(row.autonomy_mode), () => "review_when_done" as const),
    agent_epoch: row.agent_epoch,
    expires_at: row.expires_at,
    updated_at: row.updated_at,
  })
}

function writeAttentionItem(sql: SqlStorageAdapter, item: Attention.Item): void {
  sql.exec(
    `INSERT INTO attention_item (
      id, dedup_key, source_kind, source_provider, space_id, project_id, thread_id, decision_id,
      bucket, urgency, human_urgency_override, placed_score, snoozed_until,
      claimed_by_user_id, claimed_by_name, title, sender_name, summary_context,
      summary_done_json, options_json, draft_text, hidden, hidden_reason,
      human_visibility_override, autonomy_mode, agent_epoch, expires_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedup_key) DO UPDATE SET
      source_kind = excluded.source_kind,
      source_provider = excluded.source_provider,
      space_id = excluded.space_id,
      project_id = excluded.project_id,
      thread_id = excluded.thread_id,
      decision_id = excluded.decision_id,
      bucket = excluded.bucket,
      urgency = excluded.urgency,
      human_urgency_override = excluded.human_urgency_override,
      placed_score = excluded.placed_score,
      snoozed_until = excluded.snoozed_until,
      claimed_by_user_id = excluded.claimed_by_user_id,
      claimed_by_name = excluded.claimed_by_name,
      title = excluded.title,
      sender_name = excluded.sender_name,
      summary_context = excluded.summary_context,
      summary_done_json = excluded.summary_done_json,
      options_json = excluded.options_json,
      draft_text = excluded.draft_text,
      hidden = excluded.hidden,
      hidden_reason = excluded.hidden_reason,
      human_visibility_override = excluded.human_visibility_override,
      autonomy_mode = excluded.autonomy_mode,
      agent_epoch = excluded.agent_epoch,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at`,
    item.id,
    item.dedup_key,
    item.source_kind,
    item.source_provider,
    item.space_id,
    item.project_id,
    item.thread_id,
    item.decision_id,
    item.bucket,
    item.urgency,
    item.human_urgency_override ? 1 : 0,
    item.placed_score,
    item.snoozed_until,
    item.claimed_by_user_id,
    item.claimed_by_name,
    item.title,
    item.sender_name,
    item.summary_context,
    item.summary_done_json,
    item.options_json,
    item.draft_text,
    item.hidden ? 1 : 0,
    item.hidden_reason,
    item.human_visibility_override ? 1 : 0,
    item.autonomy_mode,
    item.agent_epoch,
    item.expires_at,
    item.updated_at,
  )
}

export function migrate(sql: SqlStorageAdapter): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      payload TEXT NOT NULL
    )
  `)
  sql.exec(`INSERT OR IGNORE INTO hub_meta (key, value) VALUES ('epoch', ?)`, `ep_${Identifier.ascending()}`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS attention_item (
      id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      source_kind TEXT NOT NULL,
      source_provider TEXT,
      space_id TEXT,
      project_id TEXT,
      thread_id TEXT,
      decision_id TEXT,
      bucket TEXT NOT NULL,
      urgency INTEGER NOT NULL,
      human_urgency_override INTEGER NOT NULL DEFAULT 0,
      placed_score REAL,
      snoozed_until INTEGER,
      claimed_by_user_id TEXT,
      claimed_by_name TEXT,
      title TEXT NOT NULL,
      sender_name TEXT,
      summary_context TEXT NOT NULL DEFAULT '',
      summary_done_json TEXT NOT NULL DEFAULT '[]',
      options_json TEXT NOT NULL DEFAULT '[]',
      draft_text TEXT,
      hidden INTEGER NOT NULL DEFAULT 0,
      hidden_reason TEXT,
      human_visibility_override INTEGER NOT NULL DEFAULT 0,
      autonomy_mode TEXT NOT NULL DEFAULT 'review_when_done',
      agent_epoch INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS attention_item_space_idx ON attention_item (space_id)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS attention_item_bucket_idx ON attention_item (bucket, hidden, updated_at DESC)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_personal_memory (
      path TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      memory_type TEXT NOT NULL DEFAULT 'feedback',
      version INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_mcp_decision_queue (
      id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      agent_token_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      context TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      done_steps_json TEXT NOT NULL DEFAULT '[]',
      urgency INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'open',
      selected_option_id TEXT,
      approved_by_user_id TEXT,
      approved_by_name TEXT,
      card_digest TEXT NOT NULL,
      resolution_digest TEXT,
      signature TEXT,
      trust_tier INTEGER NOT NULL DEFAULT 3,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS hub_mcp_decision_status_expires_idx
    ON hub_mcp_decision_queue (status, expires_at)
    WHERE status = 'open'
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_pending_outbound_action (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_provider TEXT,
      attention_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      payload_json TEXT NOT NULL,
      draft_snapshot TEXT,
      execute_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      executed_at INTEGER,
      cancelled_at INTEGER,
      audit_result_json TEXT
    )
  `)
  const outboundColumns = new Set(
    sql
      .exec<{ readonly name: string }>(`SELECT name FROM pragma_table_info('hub_pending_outbound_action')`)
      .toArray()
      .map((column) => column.name),
  )
  if (!outboundColumns.has("claimed_at")) {
    sql.exec(`ALTER TABLE hub_pending_outbound_action ADD COLUMN claimed_at INTEGER`)
  }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS hub_pending_outbound_status_execute_idx
    ON hub_pending_outbound_action (status, execute_at)
    WHERE status = 'pending'
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS hub_pending_outbound_created_idx
    ON hub_pending_outbound_action (created_at DESC, id DESC)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_triage_config (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      api_key TEXT,
      base_url TEXT,
      model TEXT,
      updated_at INTEGER NOT NULL
    )
  `)
}

export function epoch(sql: SqlStorageAdapter): string {
  const row = sql.exec<{ value: string }>(`SELECT value FROM hub_meta WHERE key = 'epoch'`).toArray()[0]
  if (!row) throw new Error("Hub log is not migrated.")
  return row.value
}

export function head(sql: SqlStorageAdapter): number {
  return sql.exec<{ head: number | null }>(`SELECT MAX(seq) AS head FROM hub_event`).toArray()[0]?.head ?? 0
}

/** Logs the payloads in order and returns them as events, each with its `seq`. */
export function append(sql: SqlStorageAdapter, payloads: ReadonlyArray<Hub.Payload>, now: number): Array<Hub.Event> {
  return runSqlTransaction(sql, () =>
    payloads.map((payload) => {
      const id = `hev_${Identifier.ascending()}`
      sql.exec(`INSERT INTO hub_event (id, at, payload) VALUES (?, ?, ?)`, id, now, encodePayload(payload))
      return { seq: head(sql), id, at: now, payload }
    }),
  )
}

/**
 * Coalesces duplicate contentless space pokes at the head of the log so bursty background
 * spaces never spam duplicate frames for the same `(tenantID, channelID, epoch, head)`.
 */
export function shouldAppendSpacePoke(
  sql: SqlStorageAdapter,
  poke: Extract<Hub.Payload, { readonly type: "space.poke" }>,
): boolean {
  const latest = sql.exec<EventRow>(`SELECT seq, id, at, payload FROM hub_event ORDER BY seq DESC LIMIT 1`).toArray()[0]
  if (!latest) return true
  const prev = decodePayload(latest.payload)
  if (prev.type !== "space.poke") return true
  if (prev.tenantID !== poke.tenantID || prev.channelID !== poke.channelID) return true
  if (prev.epoch !== poke.epoch || prev.head !== poke.head) return true
  if (poke.mention && !prev.mention) return true
  return false
}

export type Replay =
  | { readonly kind: "events"; readonly events: Array<Hub.Event> }
  | { readonly kind: "resync"; readonly epoch: string; readonly head: number }

const DEFAULT_REPLAY_LIMIT = 1000
const DEFAULT_ATTENTION_LIMIT = 500
const MAX_HUB_LIST_LIMIT = 1000

/**
 * Every event after `after`, in order, or `resync` when the cursor cannot be resumed: no epoch (the
 * client never loaded a snapshot), another epoch, or a `seq` this log never reached.
 */
export function replay(
  sql: SqlStorageAdapter,
  cursor: { readonly epoch?: string; readonly after: number },
  limit = DEFAULT_REPLAY_LIMIT,
): Replay {
  const current = epoch(sql)
  const latest = head(sql)
  if (cursor.epoch !== current || cursor.after > latest) return { kind: "resync", epoch: current, head: latest }
  const cappedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_HUB_LIST_LIMIT))
  const rows = sql
    .exec<EventRow>(
      `SELECT seq, id, at, payload FROM hub_event WHERE seq > ? ORDER BY seq LIMIT ?`,
      cursor.after,
      cappedLimit,
    )
    .toArray()
  return {
    kind: "events",
    events: rows.map((row) => ({ seq: row.seq, id: row.id, at: row.at, payload: decodePayload(row.payload) })),
  }
}

export function getAttention(sql: SqlStorageAdapter, id: string): Attention.Item | undefined {
  const row = sql
    .exec<AttentionRow>(`SELECT ${ATTENTION_COLUMNS} FROM attention_item WHERE id = ? LIMIT 1`, id)
    .toArray()[0]
  return row ? rowToAttentionItem(row) : undefined
}

export function getAttentionByDedupKey(sql: SqlStorageAdapter, dedupKey: string): Attention.Item | undefined {
  const row = sql
    .exec<AttentionRow>(`SELECT ${ATTENTION_COLUMNS} FROM attention_item WHERE dedup_key = ? LIMIT 1`, dedupKey)
    .toArray()[0]
  return row ? rowToAttentionItem(row) : undefined
}

export function listAttention(
  sql: SqlStorageAdapter,
  filter?: {
    readonly bucket?: Attention.Bucket
    readonly source?: Attention.SourceKind
    readonly includeHidden?: boolean
    readonly limit?: number
  },
): Array<Attention.Item> {
  const clauses: Array<string> = []
  const bindings: Array<unknown> = []
  if (filter?.bucket) {
    clauses.push("bucket = ?")
    bindings.push(filter.bucket)
  }
  if (filter?.source) {
    clauses.push("source_kind = ?")
    bindings.push(filter.source)
  }
  if (!filter?.includeHidden) {
    clauses.push("hidden = 0")
  }
  const cappedLimit = Math.max(1, Math.min(Math.floor(filter?.limit ?? DEFAULT_ATTENTION_LIMIT), MAX_HUB_LIST_LIMIT))
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
  const rows = sql
    .exec<AttentionRow>(
      `SELECT ${ATTENTION_COLUMNS} FROM attention_item ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...bindings,
      cappedLimit,
    )
    .toArray()
  return AttentionRank.sortItems(rows.map(rowToAttentionItem))
}

export type UpsertAttentionResult =
  | { readonly applied: true; readonly item: Attention.Item }
  | { readonly applied: false; readonly item: Attention.Item; readonly reason: "stale_epoch" | "space_mismatch" }
  | { readonly applied: false; readonly reason: "unknown_item" }

/**
 * Idempotently upserts an attention item by `dedup_key`.
 * Enforces space ownership isolation, monotonic `agent_epoch` fencing for agent writes, and
 * preserves human authority over urgency, visibility, and manual placement.
 */
export function upsertAttention(
  sql: SqlStorageAdapter,
  input: Attention.UpsertInput,
  now = Date.now(),
): UpsertAttentionResult {
  const existing = getAttentionByDedupKey(sql, input.item.dedup_key)
  if (existing && input.item.space_id !== undefined && existing.space_id !== input.item.space_id) {
    return { item: existing, applied: false as const, reason: "space_mismatch" as const }
  }

  // Changes that go to the whole space, such as a claim, also reach people who never had the item.
  if (
    !existing &&
    input.item.title === undefined &&
    input.item.summary_context === undefined &&
    input.item.summary_done_json === undefined
  ) {
    return { applied: false, reason: "unknown_item" }
  }

  const incomingEpoch = input.epoch ?? 0

  if (existing && input.actor === "agent" && incomingEpoch < existing.agent_epoch) {
    return { item: existing, applied: false, reason: "stale_epoch" }
  }

  const incomingUrgency = input.item.urgency ?? existing?.urgency ?? AttentionRank.URGENCY.medium
  const resolvedUrgency =
    input.actor === "human"
      ? input.item.urgency !== undefined
        ? AttentionRank.resolveUrgency(existing, input.item.urgency, "human")
        : {
            urgency: existing?.urgency ?? AttentionRank.URGENCY.medium,
            human_urgency_override: input.item.human_urgency_override ?? existing?.human_urgency_override ?? false,
          }
      : AttentionRank.resolveUrgency(existing, incomingUrgency, "agent", input.teammate_boost ?? false)

  const hidden =
    input.actor === "human"
      ? (input.item.hidden ?? existing?.hidden ?? false)
      : existing?.human_visibility_override
        ? existing.hidden
        : (input.item.hidden ?? existing?.hidden ?? false)

  const hiddenReason =
    input.actor === "human"
      ? input.item.hidden_reason !== undefined
        ? input.item.hidden_reason
        : (existing?.hidden_reason ?? null)
      : existing?.human_visibility_override
        ? existing.hidden_reason
        : input.item.hidden_reason !== undefined
          ? input.item.hidden_reason
          : (existing?.hidden_reason ?? null)

  const humanVisibilityOverride =
    input.actor === "human"
      ? (input.item.human_visibility_override ??
        (input.item.hidden !== undefined ? true : (existing?.human_visibility_override ?? false)))
      : (existing?.human_visibility_override ?? false)

  const placedScore =
    input.actor === "human"
      ? input.item.placed_score !== undefined
        ? input.item.placed_score
        : (existing?.placed_score ?? null)
      : existing?.placed_score !== undefined && existing.placed_score !== null
        ? existing.placed_score
        : (input.item.placed_score ?? null)

  const item = new Attention.Item({
    id: existing?.id ?? input.item.id ?? `att_${Identifier.ascending()}`,
    dedup_key: input.item.dedup_key,
    source_kind: input.item.source_kind ?? existing?.source_kind ?? "decision",
    source_provider:
      input.item.source_provider !== undefined ? input.item.source_provider : (existing?.source_provider ?? null),
    space_id: input.item.space_id !== undefined ? input.item.space_id : (existing?.space_id ?? null),
    project_id: input.item.project_id !== undefined ? input.item.project_id : (existing?.project_id ?? null),
    thread_id: input.item.thread_id !== undefined ? input.item.thread_id : (existing?.thread_id ?? null),
    decision_id: input.item.decision_id !== undefined ? input.item.decision_id : (existing?.decision_id ?? null),
    bucket: input.item.bucket ?? existing?.bucket ?? "needs_you",
    urgency: resolvedUrgency.urgency,
    human_urgency_override: resolvedUrgency.human_urgency_override,
    placed_score: placedScore,
    snoozed_until:
      input.item.snoozed_until !== undefined ? input.item.snoozed_until : (existing?.snoozed_until ?? null),
    claimed_by_user_id:
      input.item.claimed_by_user_id !== undefined
        ? input.item.claimed_by_user_id
        : (existing?.claimed_by_user_id ?? null),
    claimed_by_name:
      input.item.claimed_by_name !== undefined ? input.item.claimed_by_name : (existing?.claimed_by_name ?? null),
    title: input.item.title ?? existing?.title ?? input.item.dedup_key,
    sender_name: input.item.sender_name !== undefined ? input.item.sender_name : (existing?.sender_name ?? null),
    summary_context: clampSummaryContext(input.item.summary_context ?? existing?.summary_context ?? ""),
    summary_done_json: clampSummaryDoneJson(input.item.summary_done_json ?? existing?.summary_done_json ?? "[]"),
    options_json: input.item.options_json ?? existing?.options_json ?? "[]",
    draft_text: input.item.draft_text !== undefined ? input.item.draft_text : (existing?.draft_text ?? null),
    hidden,
    hidden_reason: hiddenReason,
    human_visibility_override: humanVisibilityOverride,
    autonomy_mode: input.item.autonomy_mode ?? existing?.autonomy_mode ?? "review_when_done",
    agent_epoch:
      input.actor === "agent" ? Math.max(existing?.agent_epoch ?? 0, incomingEpoch) : (existing?.agent_epoch ?? 0),
    expires_at: input.item.expires_at !== undefined ? input.item.expires_at : (existing?.expires_at ?? null),
    updated_at: input.item.updated_at ?? now,
  })

  writeAttentionItem(sql, item)
  return { item, applied: true }
}

function clampSummaryContext(text: string): string {
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (words.length <= 45) return text.trim()
  return `${words.slice(0, 45).join(" ")}…`
}

function clampSummaryDoneJson(raw: string): string {
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(raw)
  if (Option.isSome(parsed) && Array.isArray(parsed.value) && parsed.value.length > 6) {
    return JSON.stringify(parsed.value.slice(0, 6))
  }
  return raw
}

const decodeString = Schema.decodeUnknownOption(Schema.String)
const decodeNumber = Schema.decodeUnknownOption(Schema.Number)
const decodeNullableString = Schema.decodeUnknownOption(Schema.NullOr(Schema.String))

export type AttentionActionResult =
  | { readonly kind: "upserted"; readonly item: Attention.Item }
  | { readonly kind: "removed"; readonly id: string; readonly space_id: string | null }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "not_found" }

export function resolveChosenOptionID(
  input: Pick<Attention.ActionInput, "option_id" | "payload">,
  optionsJson: string,
): string | undefined {
  const direct = input.option_id ?? Option.getOrUndefined(decodeString(input.payload?.option_id))
  if (direct && direct.trim().length > 0) return direct.trim()
  const optionIndex = Option.getOrUndefined(decodeNumber(input.payload?.option_index))
  if (optionIndex === undefined || !Number.isInteger(optionIndex) || optionIndex < 0) return undefined
  const parsed = decodeOptionEntries(optionsJson)
  if (Option.isNone(parsed)) return undefined
  const id = parsed.value[optionIndex]?.id
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined
}

export function applyAttentionAction(
  sql: SqlStorageAdapter,
  id: string,
  input: Attention.ActionInput,
  now = Date.now(),
): AttentionActionResult {
  const existing = getAttention(sql, id)
  if (!existing) return { kind: "not_found" }

  if (input.action === "remove") {
    sql.exec(`DELETE FROM attention_item WHERE id = ?`, existing.id)
    return { kind: "removed", id: existing.id, space_id: existing.space_id }
  }

  let bucket = existing.bucket
  let urgency = existing.urgency
  let humanUrgencyOverride = existing.human_urgency_override
  let snoozedUntil = existing.snoozed_until
  let autonomyMode = existing.autonomy_mode
  let draftText = existing.draft_text
  let claimedByUserID = existing.claimed_by_user_id
  let claimedByName = existing.claimed_by_name
  let hidden = existing.hidden
  let hiddenReason = existing.hidden_reason
  let humanVisibilityOverride = existing.human_visibility_override

  if (input.action === "archive") {
    bucket = "done"
    snoozedUntil = null
  } else if (input.action === "undo" || input.action === "reopen") {
    bucket = "needs_you"
    snoozedUntil = null
  } else if (input.action === "choose_option") {
    const optionID = input.option_id ?? Option.getOrUndefined(decodeString(input.payload?.option_id))
    const optionIndex = Option.getOrUndefined(decodeNumber(input.payload?.option_index))
    const parsedOptions = Option.getOrElse(decodeOptionEntries(existing.options_json), () => [])
    if (optionIndex !== undefined) {
      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= parsedOptions.length) {
        return { kind: "invalid", message: "Option index out of range." }
      }
    }
    if (optionID !== undefined && parsedOptions.length > 0) {
      const matched = parsedOptions.some((opt) => opt.id === optionID)
      if (!matched) {
        return { kind: "invalid", message: "Option ID not found on attention item." }
      }
    }
    bucket = "done"
    snoozedUntil = null
  } else if (input.action === "global_allow" || input.action === "global_deny") {
    bucket = "done"
    snoozedUntil = null
  } else if (input.action === "snooze") {
    bucket = "later"
    const nestedSnoozed = Option.getOrUndefined(decodeNumber(input.payload?.snoozed_until))
    snoozedUntil = input.snoozed_until ?? nestedSnoozed ?? now + 3_600_000
  } else if (input.action === "set_bucket") {
    const targetBucket = input.bucket ?? Option.getOrUndefined(decodeBucket(input.payload?.bucket))
    if (targetBucket) {
      bucket = targetBucket
      if (bucket !== "later") snoozedUntil = null
    }
  } else if (input.action === "set_urgency") {
    const targetUrgency =
      input.urgency !== undefined ? input.urgency : Option.getOrUndefined(decodeUrgency(input.payload?.urgency))
    if (targetUrgency !== undefined) {
      urgency = targetUrgency
      humanUrgencyOverride = true
    }
  } else if (input.action === "set_autonomy") {
    const targetAutonomy =
      input.autonomy_mode ?? Option.getOrUndefined(decodeAutonomyMode(input.payload?.autonomy_mode))
    if (targetAutonomy) {
      autonomyMode = targetAutonomy
    }
  } else if (input.action === "set_draft") {
    const nestedDraft = Option.getOrUndefined(decodeNullableString(input.payload?.draft_text))
    draftText = input.draft_text !== undefined ? input.draft_text : (nestedDraft ?? null)
  } else if (input.action === "claim") {
    const nestedUserID = Option.getOrUndefined(decodeString(input.payload?.claimed_by_user_id))
    const nestedName = Option.getOrUndefined(decodeString(input.payload?.claimed_by_name))
    claimedByUserID = input.claimed_by_user_id ?? nestedUserID ?? existing.claimed_by_user_id
    claimedByName = input.claimed_by_name ?? nestedName ?? existing.claimed_by_name
  } else if (input.action === "unclaim") {
    claimedByUserID = null
    claimedByName = null
  } else if (input.action === "hide" || input.action === "hide_and_remember") {
    hidden = true
    const nestedReason = Option.getOrUndefined(decodeString(input.payload?.reason))
    hiddenReason = input.hidden_reason !== undefined ? input.hidden_reason : (nestedReason ?? existing.hidden_reason)
    humanVisibilityOverride = true
  } else if (input.action === "unhide") {
    hidden = false
    hiddenReason = null
    humanVisibilityOverride = true
  } else if (input.action === "restore" || input.action === "restore_and_remember") {
    hidden = false
    hiddenReason = null
    humanVisibilityOverride = true
    if (bucket === "done") {
      bucket = "needs_you"
      snoozedUntil = null
    }
  }

  const next = copyAttentionItem(existing, {
    bucket,
    urgency,
    human_urgency_override: humanUrgencyOverride,
    snoozed_until: snoozedUntil,
    autonomy_mode: autonomyMode,
    draft_text: draftText,
    claimed_by_user_id: claimedByUserID,
    claimed_by_name: claimedByName,
    hidden,
    hidden_reason: hiddenReason,
    human_visibility_override: humanVisibilityOverride,
    updated_at: now,
  })
  writeAttentionItem(sql, next)
  return { kind: "upserted", item: next }
}

export function reorderAttention(
  sql: SqlStorageAdapter,
  input: Attention.ReorderInput,
  now = Date.now(),
): Array<Attention.Item> {
  return runSqlTransaction(sql, () => {
    const target = getAttention(sql, input.id)
    if (!target) return []
    const items = listAttention(sql, { bucket: target.bucket, includeHidden: true })
    const updates = AttentionRank.dropPlaces(items, input.id, input.before_id, input.after_id)
    const byID = new Map(items.map((entry) => [entry.id, entry]))
    const updated: Array<Attention.Item> = []

    for (const patch of updates) {
      const current = byID.get(patch.id)
      if (!current) continue
      const next = copyAttentionItem(current, {
        placed_score: patch.placed_score,
        updated_at: now,
      })
      writeAttentionItem(sql, next)
      updated.push(next)
    }

    return updated
  })
}

/** Atomically removes all attention items belonging to a space (called on `tenant.left` / revocation). */
export function wipeSpaceAttention(sql: SqlStorageAdapter, spaceID: string): number {
  const count =
    sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM attention_item WHERE space_id = ?`, spaceID).toArray()[0]
      ?.count ?? 0
  sql.exec(`DELETE FROM attention_item WHERE space_id = ?`, spaceID)
  return count
}

interface PersonalMemoryRow extends Record<string, unknown> {
  readonly path: string
  readonly content: string
  readonly memory_type: Attention.PersonalMemoryType
  readonly version: number
  readonly updated_by: string
  readonly updated_at: number
}

function rowToPersonalMemory(row: PersonalMemoryRow): Attention.PersonalMemoryFile {
  return {
    path: row.path,
    content: row.content,
    memory_type: Option.getOrElse(decodePersonalMemoryType(row.memory_type), () => "user" as const),
    version: row.version,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  }
}

export function listPersonalMemory(
  sql: SqlStorageAdapter,
  types?: ReadonlyArray<Attention.PersonalMemoryType>,
): Array<Attention.PersonalMemoryFile> {
  if (!types || types.length === 0) {
    return sql
      .exec<PersonalMemoryRow>(
        `SELECT path, content, memory_type, version, updated_by, updated_at
         FROM hub_personal_memory ORDER BY path ASC`,
      )
      .toArray()
      .map(rowToPersonalMemory)
  }
  const placeholders = types.map(() => "?").join(", ")
  return sql
    .exec<PersonalMemoryRow>(
      `SELECT path, content, memory_type, version, updated_by, updated_at
       FROM hub_personal_memory
       WHERE memory_type IN (${placeholders})
       ORDER BY path ASC`,
      ...types,
    )
    .toArray()
    .map(rowToPersonalMemory)
}

export function readPersonalMemory(sql: SqlStorageAdapter, path: string): Attention.PersonalMemoryFile | undefined {
  const row = sql
    .exec<PersonalMemoryRow>(
      `SELECT path, content, memory_type, version, updated_by, updated_at
       FROM hub_personal_memory WHERE path = ?`,
      path,
    )
    .toArray()[0]
  return row ? rowToPersonalMemory(row) : undefined
}

export function updatePersonalMemory(
  sql: SqlStorageAdapter,
  input: {
    readonly path: string
    readonly content: string
    readonly memoryType?: Attention.PersonalMemoryType
    readonly expectedVersion: number
    readonly updatedBy: string
    readonly now?: number
  },
):
  | { readonly ok: true; readonly file: Attention.PersonalMemoryFile }
  | { readonly ok: false; readonly current: Attention.PersonalMemoryFile | undefined } {
  const now = input.now ?? Date.now()
  const existing = readPersonalMemory(sql, input.path)
  const currentVersion = existing?.version ?? 0
  if (currentVersion !== input.expectedVersion) {
    return { ok: false, current: existing }
  }
  const nextVersion = currentVersion + 1
  const memoryType = input.memoryType ?? existing?.memory_type ?? "feedback"
  sql.exec(
    `INSERT INTO hub_personal_memory (path, content, memory_type, version, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       content = excluded.content,
       memory_type = excluded.memory_type,
       version = excluded.version,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    input.path,
    input.content,
    memoryType,
    nextVersion,
    input.updatedBy,
    now,
  )
  return {
    ok: true,
    file: {
      path: input.path,
      content: input.content,
      memory_type: memoryType,
      version: nextVersion,
      updated_by: input.updatedBy,
      updated_at: now,
    },
  }
}

export type HubMcpDecisionStatus = "open" | "answered" | "closed" | "expired"

export interface HubMcpDecisionRecord {
  readonly id: string
  readonly dedup_key: string
  readonly agent_token_id: string
  readonly owner_user_id: string
  readonly title: string
  readonly context: string
  readonly options_json: string
  readonly done_steps_json: string
  readonly urgency: Attention.UrgencyLevel
  readonly status: HubMcpDecisionStatus
  readonly selected_option_id: string | null
  readonly approved_by_user_id: string | null
  readonly approved_by_name: string | null
  readonly card_digest: string
  readonly resolution_digest: string | null
  readonly signature: string | null
  readonly trust_tier: number
  readonly created_at: number
  readonly updated_at: number
  readonly resolved_at: number | null
  readonly expires_at: number
}

interface HubMcpDecisionRow extends Record<string, unknown> {
  readonly id: string
  readonly dedup_key: string
  readonly agent_token_id: string
  readonly owner_user_id: string
  readonly title: string
  readonly context: string
  readonly options_json: string
  readonly done_steps_json: string
  readonly urgency: Attention.UrgencyLevel
  readonly status: HubMcpDecisionStatus
  readonly selected_option_id: string | null
  readonly approved_by_user_id: string | null
  readonly approved_by_name: string | null
  readonly card_digest: string
  readonly resolution_digest: string | null
  readonly signature: string | null
  readonly trust_tier: number
  readonly created_at: number
  readonly updated_at: number
  readonly resolved_at: number | null
  readonly expires_at: number
}

function rowToHubMcpDecision(row: HubMcpDecisionRow): HubMcpDecisionRecord {
  return {
    id: row.id,
    dedup_key: row.dedup_key,
    agent_token_id: row.agent_token_id,
    owner_user_id: row.owner_user_id,
    title: row.title,
    context: row.context,
    options_json: row.options_json,
    done_steps_json: row.done_steps_json,
    urgency: Option.getOrElse(decodeUrgency(row.urgency), () => 5 as const),
    status: parseMcpDecisionStatus(row.status),
    selected_option_id: row.selected_option_id,
    approved_by_user_id: row.approved_by_user_id,
    approved_by_name: row.approved_by_name,
    card_digest: row.card_digest,
    resolution_digest: row.resolution_digest,
    signature: row.signature,
    trust_tier: row.trust_tier,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at,
    expires_at: row.expires_at,
  }
}

export function getPersonalMcpDecision(
  sql: SqlStorageAdapter,
  handleOrDedupKey: string,
): HubMcpDecisionRecord | undefined {
  const row = sql
    .exec<HubMcpDecisionRow>(
      `SELECT id, dedup_key, agent_token_id, owner_user_id, title, context, options_json, done_steps_json,
              urgency, status, selected_option_id, approved_by_user_id, approved_by_name, card_digest,
              resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at
       FROM hub_mcp_decision_queue
       WHERE id = ? OR dedup_key = ?
       LIMIT 1`,
      handleOrDedupKey,
      handleOrDedupKey,
    )
    .toArray()[0]
  return row ? rowToHubMcpDecision(row) : undefined
}

export function upsertPersonalMcpDecision(
  sql: SqlStorageAdapter,
  input: {
    readonly id?: string
    readonly dedup_key: string
    readonly agent_token_id: string
    readonly owner_user_id: string
    readonly title: string
    readonly context: string
    readonly options_json: string
    readonly urgency: Attention.UrgencyLevel
    readonly card_digest: string
    readonly expires_at: number
  },
  now = Date.now(),
): HubMcpDecisionRecord {
  const existing = getPersonalMcpDecision(sql, input.dedup_key)
  const id = existing?.id ?? input.id ?? `mcpd_${Identifier.ascending()}`
  const createdAt = existing?.created_at ?? now
  const status: HubMcpDecisionStatus = existing?.status === "answered" ? "answered" : "open"
  const doneSteps = existing?.done_steps_json ?? "[]"
  sql.exec(
    `INSERT INTO hub_mcp_decision_queue (
      id, dedup_key, agent_token_id, owner_user_id, title, context, options_json, done_steps_json,
      urgency, status, selected_option_id, approved_by_user_id, approved_by_name, card_digest,
      resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, ?, ?, ?, ?)
    ON CONFLICT(dedup_key) DO UPDATE SET
      title = excluded.title,
      context = excluded.context,
      options_json = excluded.options_json,
      urgency = excluded.urgency,
      card_digest = excluded.card_digest,
      updated_at = excluded.updated_at,
      expires_at = excluded.expires_at
    WHERE status = 'open'`,
    id,
    input.dedup_key,
    input.agent_token_id,
    input.owner_user_id,
    input.title,
    input.context,
    input.options_json,
    doneSteps,
    input.urgency,
    status,
    existing?.selected_option_id ?? null,
    existing?.approved_by_user_id ?? null,
    existing?.approved_by_name ?? null,
    input.card_digest,
    existing?.resolution_digest ?? null,
    existing?.signature ?? null,
    createdAt,
    now,
    existing?.resolved_at ?? null,
    input.expires_at,
  )
  const saved = getPersonalMcpDecision(sql, input.dedup_key)
  if (!saved) throw new Error(`Expected personal MCP decision ${input.dedup_key} after upsert.`)
  return saved
}

export function resolvePersonalMcpDecision(
  sql: SqlStorageAdapter,
  handleOrDedupKey: string,
  input: {
    readonly option_id: string
    readonly approved_by_user_id: string
    readonly approved_by_name?: string | null
    readonly resolution_digest: string
    readonly signature: string
    readonly now?: number
  },
): HubMcpDecisionRecord | undefined {
  const existing = getPersonalMcpDecision(sql, handleOrDedupKey)
  if (!existing || existing.status !== "open") return undefined
  const now = input.now ?? Date.now()
  const row = sql
    .exec<HubMcpDecisionRow>(
      `UPDATE hub_mcp_decision_queue
       SET status = 'answered',
           selected_option_id = ?,
           approved_by_user_id = ?,
           approved_by_name = ?,
           resolution_digest = ?,
           signature = ?,
           resolved_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'open'
       RETURNING id, dedup_key, agent_token_id, owner_user_id, title, context, options_json, done_steps_json,
                 urgency, status, selected_option_id, approved_by_user_id, approved_by_name, card_digest,
                 resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at`,
      input.option_id,
      input.approved_by_user_id,
      input.approved_by_name ?? null,
      input.resolution_digest,
      input.signature,
      now,
      now,
      existing.id,
    )
    .toArray()[0]
  return row ? rowToHubMcpDecision(row) : undefined
}

export function expireDuePersonalMcpDecisions(sql: SqlStorageAdapter, now = Date.now()): Array<HubMcpDecisionRecord> {
  return sql
    .exec<HubMcpDecisionRow>(
      `UPDATE hub_mcp_decision_queue
       SET status = 'expired', updated_at = ?
       WHERE status = 'open' AND expires_at <= ?
       RETURNING id, dedup_key, agent_token_id, owner_user_id, title, context, options_json, done_steps_json,
                 urgency, status, selected_option_id, approved_by_user_id, approved_by_name, card_digest,
                 resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at`,
      now,
      now,
    )
    .toArray()
    .map(rowToHubMcpDecision)
}

export function nextPersonalMcpDecisionExpiry(sql: SqlStorageAdapter): number | undefined {
  const row = sql
    .exec<{
      readonly next_expires_at: number | null
    }>(`SELECT MIN(expires_at) AS next_expires_at FROM hub_mcp_decision_queue WHERE status = 'open'`)
    .toArray()[0]
  return row?.next_expires_at ?? undefined
}

export const HUB_OUTBOUND_UNDO_WINDOW_MS = 10_000

export type HubOutboundStatus = Attention.OutboundStatus | "processing"

export interface HubPendingOutboundAction {
  readonly id: string
  readonly actor_user_id: string
  readonly action_kind: string
  readonly target_provider: string | null
  readonly attention_id: string | null
  readonly status: HubOutboundStatus
  readonly payload_json: string
  readonly draft_snapshot: string | null
  readonly execute_at: number
  readonly created_at: number
  readonly claimed_at?: number | null
  readonly executed_at: number | null
  readonly cancelled_at: number | null
  readonly audit_result_json: string | null
}

interface HubOutboundRow extends Record<string, unknown> {
  readonly id: string
  readonly actor_user_id: string
  readonly action_kind: string
  readonly target_provider: string | null
  readonly attention_id: string | null
  readonly status: string
  readonly payload_json: string
  readonly draft_snapshot: string | null
  readonly execute_at: number
  readonly created_at: number
  readonly claimed_at?: number | null
  readonly executed_at: number | null
  readonly cancelled_at: number | null
  readonly audit_result_json: string | null
}

function rowToHubOutbound(row: HubOutboundRow): HubPendingOutboundAction {
  return {
    id: row.id,
    actor_user_id: row.actor_user_id,
    action_kind: row.action_kind,
    target_provider: row.target_provider,
    attention_id: row.attention_id,
    status: Option.getOrElse(decodeHubOutboundStatus(row.status), (): HubOutboundStatus => "pending"),
    payload_json: row.payload_json,
    draft_snapshot: row.draft_snapshot,
    execute_at: row.execute_at,
    created_at: row.created_at,
    claimed_at: row.claimed_at ?? null,
    executed_at: row.executed_at,
    cancelled_at: row.cancelled_at,
    audit_result_json: row.audit_result_json,
  }
}

export function schedulePersonalOutboundAction(
  sql: SqlStorageAdapter,
  input: {
    readonly actor_user_id: string
    readonly action_kind: string
    readonly target_provider?: string | null
    readonly attention_id?: string | null
    readonly payload: unknown
    readonly draft_snapshot?: string | null
    readonly undoWindowMs?: number
    readonly now?: number
  },
): HubPendingOutboundAction {
  const now = input.now ?? Date.now()
  const id = `out_${Identifier.ascending()}`
  const executeAt = now + (input.undoWindowMs ?? HUB_OUTBOUND_UNDO_WINDOW_MS)
  const payloadJson = JSON.stringify(input.payload ?? {})
  sql.exec(
    `INSERT INTO hub_pending_outbound_action (
      id, actor_user_id, action_kind, target_provider, attention_id, status,
      payload_json, draft_snapshot, execute_at, created_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    id,
    input.actor_user_id,
    input.action_kind,
    input.target_provider ?? null,
    input.attention_id ?? null,
    payloadJson,
    input.draft_snapshot ?? null,
    executeAt,
    now,
  )
  const saved = getPersonalOutboundAction(sql, id)
  if (!saved) throw new Error(`Expected personal outbound action ${id} after insert.`)
  return saved
}

export function getPersonalOutboundAction(sql: SqlStorageAdapter, id: string): HubPendingOutboundAction | undefined {
  const row = sql
    .exec<HubOutboundRow>(
      `SELECT id, actor_user_id, action_kind, target_provider, attention_id, status,
              payload_json, draft_snapshot, execute_at, created_at, claimed_at, executed_at, cancelled_at, audit_result_json
       FROM hub_pending_outbound_action WHERE id = ?`,
      id,
    )
    .toArray()[0]
  return row ? rowToHubOutbound(row) : undefined
}

export function listPersonalOutboundActions(sql: SqlStorageAdapter, limit = 500): Array<HubPendingOutboundAction> {
  const cappedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_HUB_LIST_LIMIT))
  return sql
    .exec<HubOutboundRow>(
      `SELECT id, actor_user_id, action_kind, target_provider, attention_id, status,
              payload_json, draft_snapshot, execute_at, created_at, claimed_at, executed_at, cancelled_at, audit_result_json
       FROM hub_pending_outbound_action ORDER BY created_at DESC, id DESC LIMIT ?`,
      cappedLimit,
    )
    .toArray()
    .map(rowToHubOutbound)
}

export function cancelPersonalOutboundAction(
  sql: SqlStorageAdapter,
  id: string,
  now = Date.now(),
):
  | { readonly ok: true; readonly alreadyCancelled: boolean; readonly action: HubPendingOutboundAction }
  | { readonly ok: false; readonly reason: "not_found" | "already_executed" | "window_elapsed" } {
  const existing = getPersonalOutboundAction(sql, id)
  if (!existing) return { ok: false, reason: "not_found" }
  if (existing.status === "cancelled") return { ok: true, alreadyCancelled: true, action: existing }
  if (existing.status === "executed" || existing.status === "processing") {
    return { ok: false, reason: "already_executed" }
  }
  if (now >= existing.execute_at) return { ok: false, reason: "window_elapsed" }
  const updatedRows = sql
    .exec<{ readonly id: string }>(
      `UPDATE hub_pending_outbound_action SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending' RETURNING id`,
      now,
      id,
    )
    .toArray()
  if (updatedRows.length === 0) return { ok: false, reason: "already_executed" }
  const updated = getPersonalOutboundAction(sql, id)
  if (!updated) throw new Error(`Expected personal outbound action ${id} after cancel.`)
  return { ok: true, alreadyCancelled: false, action: updated }
}

export function claimDuePersonalOutboundActions(
  sql: SqlStorageAdapter,
  now = Date.now(),
  leaseMs = 60_000,
): Array<HubPendingOutboundAction> {
  return sql
    .exec<HubOutboundRow>(
      `UPDATE hub_pending_outbound_action
       SET status = 'processing', claimed_at = ?
       WHERE id IN (
         SELECT id FROM hub_pending_outbound_action
         WHERE (status = 'pending' AND execute_at <= ?)
            OR (status = 'processing' AND claimed_at IS NOT NULL AND claimed_at <= ?)
         ORDER BY execute_at ASC
         LIMIT 50
       )
       RETURNING *`,
      now,
      now,
      now - leaseMs,
    )
    .toArray()
    .map(rowToHubOutbound)
}

export function recordPersonalOutboundAuditResult(
  sql: SqlStorageAdapter,
  id: string,
  auditResult: object,
  claimedAt?: number,
  now = Date.now(),
): boolean {
  const serialized = JSON.stringify(auditResult)
  const rows =
    claimedAt !== undefined
      ? sql
          .exec<{ readonly id: string }>(
            `UPDATE hub_pending_outbound_action
             SET status = 'executed', executed_at = ?, audit_result_json = ?
             WHERE id = ? AND status = 'processing' AND claimed_at = ?
             RETURNING id`,
            now,
            serialized,
            id,
            claimedAt,
          )
          .toArray()
      : sql
          .exec<{ readonly id: string }>(
            `UPDATE hub_pending_outbound_action
             SET status = 'executed', executed_at = ?, audit_result_json = ?
             WHERE id = ? AND status = 'processing'
             RETURNING id`,
            now,
            serialized,
            id,
          )
          .toArray()
  return rows.length > 0
}

export function nextPersonalOutboundExecuteAt(sql: SqlStorageAdapter): number | undefined {
  const row = sql
    .exec<{
      readonly next_execute_at: number | null
    }>(`SELECT MIN(execute_at) AS next_execute_at FROM hub_pending_outbound_action WHERE status = 'pending'`)
    .toArray()[0]
  return row?.next_execute_at ?? undefined
}

export function nextHubAlarmAt(sql: SqlStorageAdapter): number | undefined {
  const mcpAt = nextPersonalMcpDecisionExpiry(sql)
  const outboundAt = nextPersonalOutboundExecuteAt(sql)
  if (mcpAt === undefined) return outboundAt
  if (outboundAt === undefined) return mcpAt
  return Math.min(mcpAt, outboundAt)
}

export interface HubTriageConfig {
  readonly enabled: boolean
  readonly api_key: string | null
  readonly base_url: string | null
  readonly model: string | null
  readonly updated_at: number
}

type HubTriageConfigRow = {
  readonly id: string
  readonly enabled: number
  readonly api_key: string | null
  readonly base_url: string | null
  readonly model: string | null
  readonly updated_at: number
}

function normalizeOptionalSecret(incoming: string | null | undefined, existing: string | null): string | null {
  if (incoming === undefined) return existing
  if (incoming === null) return null
  const trimmed = incoming.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function getTriageConfig(sql: SqlStorageAdapter): HubTriageConfig | undefined {
  const row = sql
    .exec<HubTriageConfigRow>(
      `SELECT id, enabled, api_key, base_url, model, updated_at FROM hub_triage_config WHERE id = 'default' LIMIT 1`,
    )
    .toArray()[0]
  if (!row) return undefined
  return {
    enabled: row.enabled !== 0,
    api_key: row.api_key,
    base_url: row.base_url,
    model: row.model,
    updated_at: row.updated_at,
  }
}

export function upsertTriageConfig(
  sql: SqlStorageAdapter,
  input: {
    readonly enabled?: boolean
    readonly api_key?: string | null
    readonly base_url?: string | null
    readonly model?: string | null
  },
  now = Date.now(),
): HubTriageConfig {
  const existing = getTriageConfig(sql)
  const enabled = input.enabled ?? existing?.enabled ?? true
  const apiKey = normalizeOptionalSecret(input.api_key, existing?.api_key ?? null)
  const baseURL = normalizeOptionalSecret(input.base_url, existing?.base_url ?? null)
  const model = normalizeOptionalSecret(input.model, existing?.model ?? null)
  sql.exec(
    `INSERT INTO hub_triage_config (id, enabled, api_key, base_url, model, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled,
       api_key = excluded.api_key,
       base_url = excluded.base_url,
       model = excluded.model,
       updated_at = excluded.updated_at`,
    enabled ? 1 : 0,
    apiKey,
    baseURL,
    model,
    now,
  )
  return {
    enabled,
    api_key: apiKey,
    base_url: baseURL,
    model,
    updated_at: now,
  }
}

export function formatRestoreStandingRule(
  item: Pick<Attention.Item, "sender_name" | "title" | "source_provider" | "source_kind">,
  customRuleText?: string,
): string {
  return AttentionMemory.formatRestoreStandingRule(item, customRuleText)
}

export function appendPersonalStandingRule(
  sql: SqlStorageAdapter,
  input: {
    readonly path?: string
    readonly ruleLine: string
    readonly updatedBy: string
    readonly now?: number
  },
): Attention.PersonalMemoryFile {
  const path = input.path ?? AttentionMemory.DEFAULT_STANDING_RULES_PATH
  const now = input.now ?? Date.now()
  const existing = readPersonalMemory(sql, path)
  const merged = AttentionMemory.mergeStandingRuleMarkdown({
    existingContent: existing?.content,
    ruleLine: input.ruleLine,
    heading: "# Triage Standing Preference Rules",
  })
  if (!merged.added && existing) {
    return existing
  }
  const result = updatePersonalMemory(sql, {
    path,
    content: merged.content,
    memoryType: "feedback",
    expectedVersion: existing?.version ?? 0,
    updatedBy: input.updatedBy,
    now,
  })
  if (result.ok) return result.file
  return (
    result.current ?? {
      path,
      content: merged.content,
      memory_type: "feedback",
      version: (existing?.version ?? 0) + 1,
      updated_by: input.updatedBy,
      updated_at: now,
    }
  )
}

export function getViewPreference(sql: SqlStorageAdapter): Attention.ViewMode {
  const row = sql
    .exec<{ readonly value: string }>(`SELECT value FROM hub_meta WHERE key = 'attention_view'`)
    .toArray()[0]
  if (row?.value === "board" || row?.value === "digest" || row?.value === "inbox") {
    return row.value
  }
  return "inbox"
}

const SPOTLIGHTS_KEPT = 200

export function getSpotlightsSeen(sql: SqlStorageAdapter): readonly string[] {
  const row = sql
    .exec<{ readonly value: string }>(`SELECT value FROM hub_meta WHERE key = 'spotlights_seen'`)
    .toArray()[0]
  return row ? row.value.split("\n").filter(Boolean) : []
}

/** Adds to what was seen on other computers. The oldest ones go first when there are too many. */
export function addSpotlightsSeen(sql: SqlStorageAdapter, seen: readonly string[]): readonly string[] {
  const all = [...new Set([...getSpotlightsSeen(sql), ...seen.map((id) => id.replaceAll("\n", " "))])].slice(
    -SPOTLIGHTS_KEPT,
  )
  sql.exec(
    `INSERT INTO hub_meta (key, value) VALUES ('spotlights_seen', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    all.join("\n"),
  )
  return all
}

export function setViewPreference(sql: SqlStorageAdapter, view: Attention.ViewMode): Attention.ViewMode {
  sql.exec(
    `INSERT INTO hub_meta (key, value) VALUES ('attention_view', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    view,
  )
  return view
}
