export * as ProjectStore from "./store.js"

import { Identifier } from "@bwf/schema/identifier"
import { Match, Option, Schema } from "effect"
import { FractionalIndex } from "../issue/fractional-index.js"
import type { Project } from "@bwf/schema/project"
import { AttentionMemory } from "../attention/memory.js"
import type { SocialEngine } from "../social/engine.js"

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

const decodeCardStatus = Schema.decodeUnknownOption(
  Schema.Literals(["needs_you", "working", "queued", "done", "blocked"]),
)
const decodeMemoryType = Schema.decodeUnknownOption(Schema.Literals(["user", "feedback", "project", "reference"]))
const decodeDecisionStatus = Schema.decodeUnknownOption(Schema.Literals(["open", "answered", "closed", "expired"]))
const decodeRoomMessageKind = Schema.decodeUnknownOption(Schema.Literals(["message", "status"]))
const decodeRoomStatusKind = Schema.decodeUnknownOption(
  Schema.Literals(["active", "waiting_on_user", "blocked", "completed", "snoozed"]),
)
const decodeOutboundStatus = Schema.decodeUnknownOption(
  Schema.Literals(["pending", "processing", "cancelled", "executed"]),
)
const decodeReactions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.String))),
)
const decodeScopes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeJsonArray = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const decodeDecisionOption = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    description: Schema.optionalKey(Schema.String),
  }),
)

export type CardStatus = "needs_you" | "working" | "queued" | "done" | "blocked"
export type MemoryType = "user" | "feedback" | "project" | "reference"
export type DecisionStatus = "open" | "answered" | "closed" | "expired"
export type RoomMessageKind = "message" | "status"
export type RoomStatusKind = "active" | "waiting_on_user" | "blocked" | "completed" | "snoozed"
export type OutboundStatus = "pending" | "processing" | "cancelled" | "executed"

export const OUTBOUND_UNDO_WINDOW_MS = 10_000

export interface PendingOutboundAction {
  readonly id: string
  readonly tenantID: string
  readonly actorUserID: string
  readonly actionKind: string
  readonly targetProvider?: string
  readonly attentionID?: string
  readonly threadID?: string
  readonly decisionID?: string
  readonly status: OutboundStatus
  readonly payloadJSON: string
  readonly draftSnapshot?: string
  readonly executeAt: number
  readonly createdAt: number
  readonly claimedAt?: number
  readonly executedAt?: number
  readonly cancelledAt?: number
  readonly auditResultJSON?: string
}

export type CancelOutboundOutcome =
  | { readonly ok: true; readonly alreadyCancelled: boolean; readonly action: PendingOutboundAction }
  | { readonly ok: false; readonly reason: "not_found" }
  | {
      readonly ok: false
      readonly reason: "already_executed" | "window_elapsed"
      readonly action: PendingOutboundAction
    }

export interface RoomMessage {
  readonly id: string
  readonly projectID: string
  readonly sessionID: string
  readonly threadID?: string
  readonly kind: RoomMessageKind
  readonly body: string
  readonly reactions: Readonly<Record<string, ReadonlyArray<string>>>
  readonly createdAt: number
  readonly updatedAt: number
}

export interface RoomStatus {
  readonly projectID: string
  readonly sessionID: string
  readonly status: RoomStatusKind
  readonly summary: string
  readonly updatedAt: number
}

export interface DecisionOption {
  readonly id: string
  readonly label: string
  readonly description?: string
}

export interface ProjectDecision {
  readonly id: string
  readonly projectID: string
  readonly sessionID: string
  readonly threadID?: string
  readonly question: string
  readonly options: ReadonlyArray<DecisionOption>
  readonly status: DecisionStatus
  readonly selectedOptionID?: string
  readonly resolution?: string
  readonly approvedByUserID?: string
  readonly approvedByName?: string
  readonly expiresAt?: number
  readonly createdAt: number
  readonly resolvedAt?: number
}

export interface BoardCard {
  readonly id: string
  readonly projectID: string
  readonly key: string
  readonly title: string
  readonly description: string
  readonly status: CardStatus
  readonly assigneeID?: string
  readonly linkedThreadID?: string
  readonly branch?: string
  readonly prURL?: string
  readonly touchedScopes: ReadonlyArray<string>
  readonly parentCardID?: string
  readonly rank?: string
  readonly version: number
  readonly statusVersion?: number
  readonly titleVersion?: number
  readonly rankVersion?: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface MemoryFile {
  readonly projectID: string
  readonly path: string
  readonly content: string
  readonly memoryType: MemoryType
  readonly version: number
  readonly updatedBy: string
  readonly updatedAt: number
}

export interface ProjectThreadSummary {
  readonly threadID: string
  readonly sessionID: string
  readonly title: string
  readonly mode: "coding" | "readonly"
  readonly branch?: string
  readonly checklist?: string
  readonly updatedAt: number
}

export interface ThreadChecklist {
  readonly projectID: string
  readonly threadID: string
  readonly sessionID: string
  readonly checklist: string
  readonly updatedAt: number
}

interface CardRow extends Record<string, unknown> {
  readonly id: string
  readonly project_id: string
  readonly key: string
  readonly title: string
  readonly description: string
  readonly status: string
  readonly assignee_id: string | null
  readonly linked_thread_id: string | null
  readonly branch: string | null
  readonly pr_url: string | null
  readonly touched_scopes: string
  readonly parent_card_id: string | null
  readonly rank?: string | null
  readonly version: number
  readonly status_version?: number | null
  readonly title_version?: number | null
  readonly rank_version?: number | null
  readonly created_at: number
  readonly updated_at: number
}

interface MemoryRow extends Record<string, unknown> {
  readonly project_id: string
  readonly path: string
  readonly content: string
  readonly memory_type: string
  readonly version: number
  readonly updated_by: string
  readonly updated_at: number
}

interface ChecklistRow extends Record<string, unknown> {
  readonly project_id: string
  readonly thread_id: string
  readonly session_id: string
  readonly checklist: string
  readonly updated_at: number
}

interface DecisionRow extends Record<string, unknown> {
  readonly id: string
  readonly project_id: string
  readonly session_id: string
  readonly thread_id: string | null
  readonly question: string
  readonly options_json: string
  readonly status: string
  readonly selected_option_id: string | null
  readonly resolution: string | null
  readonly approved_by_user_id: string | null
  readonly approved_by_name: string | null
  readonly expires_at: number | null
  readonly created_at: number
  readonly resolved_at: number | null
}

interface RoomMessageRow extends Record<string, unknown> {
  readonly id: string
  readonly project_id: string
  readonly session_id: string
  readonly thread_id: string | null
  readonly kind: string
  readonly body: string
  readonly reactions_json: string
  readonly created_at: number
  readonly updated_at: number
}

interface RoomStatusRow extends Record<string, unknown> {
  readonly project_id: string
  readonly session_id: string
  readonly status: string
  readonly summary: string
  readonly updated_at: number
}

interface OutboundActionRow extends Record<string, unknown> {
  readonly id: string
  readonly tenant_id: string
  readonly actor_user_id: string
  readonly action_kind: string
  readonly target_provider: string | null
  readonly attention_id: string | null
  readonly thread_id: string | null
  readonly decision_id: string | null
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

/**
 * Initializes Project Board, Project Memory (CAS), and Thread Checklist tables inside
 * `TenantSocialDO` SQLite. Runs idempotently inside `blockConcurrencyWhile`.
 */
export function migrateProjectSchema(sql: SocialEngine.SqlStorageAdapter): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_board_card (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      assignee_id TEXT,
      linked_thread_id TEXT,
      branch TEXT,
      pr_url TEXT,
      touched_scopes TEXT NOT NULL DEFAULT '[]',
      parent_card_id TEXT,
      rank TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      status_version INTEGER NOT NULL DEFAULT 1,
      title_version INTEGER NOT NULL DEFAULT 1,
      rank_version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  const cardColumns = new Set(
    sql
      .exec<{ readonly name: string }>(`SELECT name FROM pragma_table_info('project_board_card')`)
      .toArray()
      .map((column) => column.name),
  )
  if (!cardColumns.has("rank")) {
    sql.exec(`ALTER TABLE project_board_card ADD COLUMN rank TEXT NOT NULL DEFAULT ''`)
  }
  if (!cardColumns.has("status_version")) {
    sql.exec(`ALTER TABLE project_board_card ADD COLUMN status_version INTEGER NOT NULL DEFAULT 1`)
  }
  if (!cardColumns.has("title_version")) {
    sql.exec(`ALTER TABLE project_board_card ADD COLUMN title_version INTEGER NOT NULL DEFAULT 1`)
  }
  if (!cardColumns.has("rank_version")) {
    sql.exec(`ALTER TABLE project_board_card ADD COLUMN rank_version INTEGER NOT NULL DEFAULT 1`)
  }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS project_board_card_project_idx
    ON project_board_card (project_id, status, updated_at)
  `)
  sql.exec(`
    UPDATE project_board_card
    SET key = key || '-' || substr(id, 1, 6)
    WHERE rowid NOT IN (
      SELECT MIN(rowid)
      FROM project_board_card
      GROUP BY project_id, key
    )
  `)
  sql.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS project_board_card_project_key_idx
    ON project_board_card (project_id, key)
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS project_board_card_project_status_rank_idx
    ON project_board_card (project_id, status, rank DESC)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_file (
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      memory_type TEXT NOT NULL DEFAULT 'project',
      version INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, path)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_thread_checklist (
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      checklist TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, thread_id)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_decision (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      selected_option_id TEXT,
      resolution TEXT,
      approved_by_user_id TEXT,
      approved_by_name TEXT,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS project_decision_project_status_idx
    ON project_decision (project_id, status, created_at)
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS project_decision_expiry_idx
    ON project_decision (status, expires_at)
    WHERE status = 'open' AND expires_at IS NOT NULL
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_room_message (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT,
      kind TEXT NOT NULL DEFAULT 'message',
      body TEXT NOT NULL,
      reactions_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS project_room_message_project_idx
    ON project_room_message (project_id, created_at)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS project_room_status (
      project_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS pending_outbound_action (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_provider TEXT,
      attention_id TEXT,
      thread_id TEXT,
      decision_id TEXT,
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
      .exec<{ readonly name: string }>(`SELECT name FROM pragma_table_info('pending_outbound_action')`)
      .toArray()
      .map((column) => column.name),
  )
  if (!outboundColumns.has("claimed_at")) {
    sql.exec(`ALTER TABLE pending_outbound_action ADD COLUMN claimed_at INTEGER`)
  }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS pending_outbound_action_status_execute_idx
    ON pending_outbound_action (status, execute_at)
    WHERE status = 'pending'
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS pending_outbound_action_created_idx
    ON pending_outbound_action (created_at DESC, id DESC)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS mcp_decision_queue (
      id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      agent_token_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      space_id TEXT NOT NULL,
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
    CREATE INDEX IF NOT EXISTS mcp_decision_queue_status_expires_idx
    ON mcp_decision_queue (status, expires_at)
    WHERE status = 'open'
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS space_triage_config (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      api_key TEXT,
      base_url TEXT,
      model TEXT,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
}

export function listCards(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: Project.ID | string,
): ReadonlyArray<BoardCard> {
  return Array.from(cards(sql, projectID))
}

// Sync reads stop at the byte budget. Keep the original list APIs for callers
// that need all rows. Durable Object SQLite cursors are iterable.
function* rows<T>(cursor: SocialEngine.SqlRows<T>) {
  const iterator = cursor[Symbol.iterator]?.() ?? cursor.toArray()[Symbol.iterator]()
  for (let row = iterator.next(); !row.done; row = iterator.next()) yield row.value
}

const CARD_SELECT_COLUMNS =
  "id, project_id, key, title, description, status, assignee_id, linked_thread_id, branch, pr_url, touched_scopes, parent_card_id, rank, version, status_version, title_version, rank_version, created_at, updated_at"

export function* cards(sql: SocialEngine.SqlStorageAdapter, projectID: string) {
  const cursor = sql.exec<CardRow>(
    `SELECT ${CARD_SELECT_COLUMNS}
       FROM project_board_card
       WHERE project_id = ?
       ORDER BY CASE WHEN rank = '' THEN 1 ELSE 0 END ASC, rank ASC, created_at ASC, id ASC`,
    projectID,
  )
  for (const row of rows(cursor)) yield rowToCard(row)
}

export function getCard(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: Project.ID | string,
  cardID: string,
): BoardCard | undefined {
  const row = sql
    .exec<CardRow>(
      `SELECT ${CARD_SELECT_COLUMNS}
       FROM project_board_card
       WHERE project_id = ? AND (id = ? OR key = ?)
       LIMIT 1`,
      projectID,
      cardID,
      cardID,
    )
    .toArray()[0]
  return row ? rowToCard(row) : undefined
}

export function nextCardRank(sql: SocialEngine.SqlStorageAdapter, projectID: string, status: CardStatus): string {
  const last = sql
    .exec<{ readonly rank: string }>(
      `SELECT rank FROM project_board_card WHERE project_id = ? AND status = ? AND rank != '' ORDER BY rank DESC LIMIT 1`,
      projectID,
      status,
    )
    .toArray()[0]
  return FractionalIndex.generateKeyBetween(last?.rank || null, null)
}

export type PatchCardFieldsResult =
  | { readonly ok: true; readonly card: BoardCard; readonly merged: boolean }
  | {
      readonly ok: false
      readonly reason: "not_found" | "conflict"
      readonly conflictField?: "status" | "title" | "rank"
      readonly current?: BoardCard
    }

/**
 * Field-level LWW merge for Kanban cards: concurrent updates to disjoint fields (for example
 * title vs status/rank) merge cleanly, while true same-field collisions return `conflict` with
 * the conflicting field name so the client can quarantine the rejected draft.
 */
export function patchCardFields(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly id: string
    readonly expectedVersion: number
    readonly status?: CardStatus
    readonly title?: string
    readonly description?: string
    readonly rank?: string
    readonly assigneeID?: string | null
    readonly now?: number
  },
): PatchCardFieldsResult {
  const existing = getCard(sql, input.projectID, input.id)
  if (!existing) return { ok: false, reason: "not_found" }
  const currentStatusVer = existing.statusVersion ?? existing.version
  const currentTitleVer = existing.titleVersion ?? existing.version
  const currentRankVer = existing.rankVersion ?? existing.version

  if (input.status !== undefined && input.status !== existing.status && currentStatusVer > input.expectedVersion) {
    return { ok: false, reason: "conflict", conflictField: "status", current: existing }
  }
  if (input.title !== undefined && input.title !== existing.title && currentTitleVer > input.expectedVersion) {
    return { ok: false, reason: "conflict", conflictField: "title", current: existing }
  }
  if (input.rank !== undefined && input.rank !== existing.rank && currentRankVer > input.expectedVersion) {
    return { ok: false, reason: "conflict", conflictField: "rank", current: existing }
  }

  const now = input.now ?? Date.now()
  const nextVersion = existing.version + 1
  const nextStatus = input.status ?? existing.status
  const nextTitle = input.title ?? existing.title
  const nextDesc = input.description ?? existing.description
  const nextAssignee = input.assigneeID === undefined ? existing.assigneeID : (input.assigneeID ?? undefined)
  const nextRank =
    input.rank !== undefined
      ? input.rank
      : input.status !== undefined && input.status !== existing.status
        ? nextCardRank(sql, input.projectID, input.status)
        : (existing.rank ?? "")
  const nextStatusVer = input.status !== undefined && input.status !== existing.status ? nextVersion : currentStatusVer
  const nextTitleVer = input.title !== undefined && input.title !== existing.title ? nextVersion : currentTitleVer
  const nextRankVer = nextRank !== (existing.rank ?? "") ? nextVersion : currentRankVer

  sql.exec(
    `UPDATE project_board_card
     SET title = ?, description = ?, status = ?, assignee_id = ?, rank = ?,
         version = ?, status_version = ?, title_version = ?, rank_version = ?, updated_at = ?
     WHERE project_id = ? AND id = ?`,
    nextTitle,
    nextDesc,
    nextStatus,
    nextAssignee ?? null,
    nextRank,
    nextVersion,
    nextStatusVer,
    nextTitleVer,
    nextRankVer,
    now,
    input.projectID,
    existing.id,
  )

  return {
    ok: true,
    merged: existing.version > input.expectedVersion,
    card: {
      ...existing,
      title: nextTitle,
      description: nextDesc,
      status: nextStatus,
      assigneeID: nextAssignee,
      rank: nextRank || undefined,
      version: nextVersion,
      statusVersion: nextStatusVer,
      titleVersion: nextTitleVer,
      rankVersion: nextRankVer,
      updatedAt: now,
    },
  }
}

export function upsertCard(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly id?: string
    readonly projectID: string
    readonly keyPrefix?: string
    readonly title: string
    readonly description?: string
    readonly status?: CardStatus
    readonly assigneeID?: string | null
    readonly linkedThreadID?: string | null
    readonly branch?: string | null
    readonly prURL?: string | null
    readonly touchedScopes?: ReadonlyArray<string>
    readonly parentCardID?: string | null
    readonly rank?: string
    readonly now?: number
  },
): BoardCard {
  const now = input.now ?? Date.now()
  const existing = input.id ? getCard(sql, input.projectID, input.id) : undefined

  if (existing) {
    const nextVersion = existing.version + 1
    const nextScopes = input.touchedScopes ?? existing.touchedScopes
    const nextStatus = input.status ?? existing.status
    const nextDesc = input.description ?? existing.description
    const nextAssignee = input.assigneeID === undefined ? existing.assigneeID : (input.assigneeID ?? undefined)
    const nextThread =
      input.linkedThreadID === undefined ? existing.linkedThreadID : (input.linkedThreadID ?? undefined)
    const nextBranch = input.branch === undefined ? existing.branch : (input.branch ?? undefined)
    const nextPr = input.prURL === undefined ? existing.prURL : (input.prURL ?? undefined)
    const nextParent = input.parentCardID === undefined ? existing.parentCardID : (input.parentCardID ?? undefined)
    const nextRank =
      input.rank !== undefined ? input.rank : existing.rank || nextCardRank(sql, input.projectID, nextStatus)
    const nextStatusVer = nextStatus !== existing.status ? nextVersion : (existing.statusVersion ?? existing.version)
    const nextTitleVer = input.title !== existing.title ? nextVersion : (existing.titleVersion ?? existing.version)
    const nextRankVer = nextRank !== (existing.rank ?? "") ? nextVersion : (existing.rankVersion ?? existing.version)

    sql.exec(
      `UPDATE project_board_card
       SET title = ?, description = ?, status = ?, assignee_id = ?, linked_thread_id = ?, branch = ?, pr_url = ?, touched_scopes = ?, parent_card_id = ?, rank = ?, version = ?, status_version = ?, title_version = ?, rank_version = ?, updated_at = ?
       WHERE project_id = ? AND id = ?`,
      input.title,
      nextDesc,
      nextStatus,
      nextAssignee ?? null,
      nextThread ?? null,
      nextBranch ?? null,
      nextPr ?? null,
      JSON.stringify(nextScopes),
      nextParent ?? null,
      nextRank,
      nextVersion,
      nextStatusVer,
      nextTitleVer,
      nextRankVer,
      now,
      input.projectID,
      existing.id,
    )
    return {
      ...existing,
      title: input.title,
      description: nextDesc,
      status: nextStatus,
      assigneeID: nextAssignee,
      linkedThreadID: nextThread,
      branch: nextBranch,
      prURL: nextPr,
      touchedScopes: nextScopes,
      parentCardID: nextParent,
      rank: nextRank,
      version: nextVersion,
      statusVersion: nextStatusVer,
      titleVersion: nextTitleVer,
      rankVersion: nextRankVer,
      updatedAt: now,
    }
  }

  const maxRow = sql
    .exec<{
      readonly max_num: number | null
    }>(
      `SELECT MAX(CAST(substr(key, instr(key, '-') + 1) AS INTEGER)) AS max_num
       FROM project_board_card
       WHERE project_id = ?`,
      input.projectID,
    )
    .toArray()[0]
  const nextNumber = (maxRow?.max_num ?? 0) + 1
  const prefix = (input.keyPrefix ?? "PRJ").toUpperCase().replaceAll(/[^A-Z0-9]/gu, "") || "PRJ"
  const key = `${prefix}-${nextNumber}`
  const id = input.id ?? `crd_${Identifier.ascending()}`
  const scopes = input.touchedScopes ?? []
  const status: CardStatus = input.status ?? "queued"
  const description = input.description ?? ""
  const rank = input.rank ?? nextCardRank(sql, input.projectID, status)

  sql.exec(
    `INSERT INTO project_board_card (id, project_id, key, title, description, status, assignee_id, linked_thread_id, branch, pr_url, touched_scopes, parent_card_id, rank, version, status_version, title_version, rank_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?)`,
    id,
    input.projectID,
    key,
    input.title,
    description,
    status,
    input.assigneeID ?? null,
    input.linkedThreadID ?? null,
    input.branch ?? null,
    input.prURL ?? null,
    JSON.stringify(scopes),
    input.parentCardID ?? null,
    rank,
    now,
    now,
  )

  return {
    id,
    projectID: input.projectID,
    key,
    title: input.title,
    description,
    status,
    assigneeID: input.assigneeID ?? undefined,
    linkedThreadID: input.linkedThreadID ?? undefined,
    branch: input.branch ?? undefined,
    prURL: input.prURL ?? undefined,
    touchedScopes: scopes,
    parentCardID: input.parentCardID ?? undefined,
    rank,
    version: 1,
    statusVersion: 1,
    titleVersion: 1,
    rankVersion: 1,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Finds active (`working` or `needs_you`) cards in the project whose `touchedScopes` overlap
 * with any requested scope (exact match or directory prefix match).
 */
export function findOverlappingCards(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  requestedScopes: ReadonlyArray<string>,
  excludeCardID?: string,
): ReadonlyArray<{ readonly card: BoardCard; readonly overlappingScopes: ReadonlyArray<string> }> {
  if (requestedScopes.length === 0) return []
  const normalizedRequested = requestedScopes.flatMap((scope) => {
    const normalized = normalizeScope(scope)
    return normalized.length > 0 ? [normalized] : []
  })
  if (normalizedRequested.length === 0) return []

  const activeRows = excludeCardID
    ? sql
        .exec<CardRow>(
          `SELECT ${CARD_SELECT_COLUMNS}
           FROM project_board_card
           WHERE project_id = ? AND status IN ('working', 'needs_you') AND id != ?
           ORDER BY CASE WHEN rank = '' THEN 1 ELSE 0 END ASC, rank ASC, created_at ASC, id ASC`,
          projectID,
          excludeCardID,
        )
        .toArray()
    : sql
        .exec<CardRow>(
          `SELECT ${CARD_SELECT_COLUMNS}
           FROM project_board_card
           WHERE project_id = ? AND status IN ('working', 'needs_you')
           ORDER BY CASE WHEN rank = '' THEN 1 ELSE 0 END ASC, rank ASC, created_at ASC, id ASC`,
          projectID,
        )
        .toArray()
  const active = activeRows.map(rowToCard)

  return active.flatMap((card) => {
    const overlapping = card.touchedScopes.filter((scope) => {
      const a = normalizeScope(scope)
      return normalizedRequested.some((b) => scopesOverlap(a, b))
    })
    return overlapping.length > 0 ? [{ card, overlappingScopes: overlapping }] : []
  })
}

export function listMemoryFiles(sql: SocialEngine.SqlStorageAdapter, projectID: string): ReadonlyArray<MemoryFile> {
  return Array.from(memoryFiles(sql, projectID))
}

export function* memoryFiles(sql: SocialEngine.SqlStorageAdapter, projectID: string) {
  const cursor = sql.exec<MemoryRow>(
    `SELECT project_id, path, content, memory_type, version, updated_by, updated_at
       FROM project_memory_file
       WHERE project_id = ?
       ORDER BY CASE WHEN path = 'MEMORY.md' THEN 0 ELSE 1 END, path ASC`,
    projectID,
  )
  for (const row of rows(cursor)) yield rowToMemory(row)
}

export function readMemory(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  path: string,
): MemoryFile | undefined {
  const row = sql
    .exec<MemoryRow>(
      `SELECT project_id, path, content, memory_type, version, updated_by, updated_at
       FROM project_memory_file
       WHERE project_id = ? AND path = ?
       LIMIT 1`,
      projectID,
      path,
    )
    .toArray()[0]
  return row ? rowToMemory(row) : undefined
}

/**
 * Compare-and-swap (CAS) write for project memory.
 * Two concurrent writes to the same version never silently overwrite each other:
 * the second write is refused with `{ ok: false, current }` so it must re-read first.
 */
export function updateMemory(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly path: string
    readonly content: string
    readonly memoryType?: MemoryType
    readonly expectedVersion: number
    readonly updatedBy: string
    readonly now?: number
  },
): { readonly ok: true; readonly file: MemoryFile } | { readonly ok: false; readonly current: MemoryFile | undefined } {
  const now = input.now ?? Date.now()
  const existing = readMemory(sql, input.projectID, input.path)

  if (!existing) {
    if (input.expectedVersion !== 0) {
      return { ok: false, current: undefined }
    }
    const memoryType: MemoryType = input.memoryType ?? "project"
    sql.exec(
      `INSERT INTO project_memory_file (project_id, path, content, memory_type, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      input.projectID,
      input.path,
      input.content,
      memoryType,
      input.updatedBy,
      now,
    )
    return {
      ok: true,
      file: {
        projectID: input.projectID,
        path: input.path,
        content: input.content,
        memoryType,
        version: 1,
        updatedBy: input.updatedBy,
        updatedAt: now,
      },
    }
  }

  if (existing.version !== input.expectedVersion) {
    return { ok: false, current: existing }
  }

  const nextVersion = existing.version + 1
  const memoryType: MemoryType = input.memoryType ?? existing.memoryType
  sql.exec(
    `UPDATE project_memory_file
     SET content = ?, memory_type = ?, version = ?, updated_by = ?, updated_at = ?
     WHERE project_id = ? AND path = ? AND version = ?`,
    input.content,
    memoryType,
    nextVersion,
    input.updatedBy,
    now,
    input.projectID,
    input.path,
    input.expectedVersion,
  )

  return {
    ok: true,
    file: {
      projectID: input.projectID,
      path: input.path,
      content: input.content,
      memoryType,
      version: nextVersion,
      updatedBy: input.updatedBy,
      updatedAt: now,
    },
  }
}

export function upsertThreadChecklist(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly threadID: string
    readonly sessionID: string
    readonly checklist: string
    readonly now?: number
  },
): ThreadChecklist {
  const now = input.now ?? Date.now()
  sql.exec(
    `INSERT INTO project_thread_checklist (project_id, thread_id, session_id, checklist, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, thread_id) DO UPDATE SET
       session_id = excluded.session_id,
       checklist = excluded.checklist,
       updated_at = excluded.updated_at`,
    input.projectID,
    input.threadID,
    input.sessionID,
    input.checklist,
    now,
  )
  return {
    projectID: input.projectID,
    threadID: input.threadID,
    sessionID: input.sessionID,
    checklist: input.checklist,
    updatedAt: now,
  }
}

export function getThreadChecklist(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  threadID: string,
): ThreadChecklist | undefined {
  const row = sql
    .exec<ChecklistRow>(
      `SELECT project_id, thread_id, session_id, checklist, updated_at
       FROM project_thread_checklist
       WHERE project_id = ? AND thread_id = ?
       LIMIT 1`,
      projectID,
      threadID,
    )
    .toArray()[0]
  if (!row) return undefined
  return {
    projectID: row.project_id,
    threadID: row.thread_id,
    sessionID: row.session_id,
    checklist: row.checklist,
    updatedAt: row.updated_at,
  }
}

/**
 * Rewrites any stale in-progress (`✱`) steps in a thread's live checklist to their true terminal
 * marker (`✗` on failure, `○` on stop/interrupt) so stopped or failed threads never leave spinners.
 */
export function settleStaleThreadChecklist(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly threadID: string
    readonly outcome: "failed" | "stopped"
    readonly now?: number
  },
): ThreadChecklist | undefined {
  const existing = getThreadChecklist(sql, input.projectID, input.threadID)
  if (!existing || !existing.checklist.includes("✱")) return existing
  const replacement = input.outcome === "failed" ? "✗" : "○"
  const settled = existing.checklist.replaceAll("✱", replacement)
  return upsertThreadChecklist(sql, {
    projectID: existing.projectID,
    threadID: existing.threadID,
    sessionID: existing.sessionID,
    checklist: settled,
    now: input.now,
  })
}

export function listThreadChecklists(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
): ReadonlyArray<ThreadChecklist> {
  return Array.from(threadChecklists(sql, projectID))
}

export function* threadChecklists(sql: SocialEngine.SqlStorageAdapter, projectID: string) {
  const cursor = sql.exec<ChecklistRow>(
    `SELECT project_id, thread_id, session_id, checklist, updated_at
       FROM project_thread_checklist
       WHERE project_id = ?
       ORDER BY updated_at DESC`,
    projectID,
  )
  for (const row of rows(cursor)) {
    yield {
      projectID: row.project_id,
      threadID: row.thread_id,
      sessionID: row.session_id,
      checklist: row.checklist,
      updatedAt: row.updated_at,
    }
  }
}

export function createDecision(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly id?: string
    readonly projectID: string
    readonly sessionID: string
    readonly threadID?: string
    readonly question: string
    readonly options: ReadonlyArray<DecisionOption>
    readonly expiresAt?: number
    readonly now?: number
  },
): ProjectDecision {
  const now = input.now ?? Date.now()
  const id = input.id ?? `dec_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
  sql.exec(
    `INSERT INTO project_decision (id, project_id, session_id, thread_id, question, options_json, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    id,
    input.projectID,
    input.sessionID,
    input.threadID ?? null,
    input.question,
    JSON.stringify(input.options),
    input.expiresAt ?? null,
    now,
  )
  return {
    id,
    projectID: input.projectID,
    sessionID: input.sessionID,
    threadID: input.threadID,
    question: input.question,
    options: input.options,
    status: "open",
    expiresAt: input.expiresAt,
    createdAt: now,
  }
}

export function listDecisions(sql: SocialEngine.SqlStorageAdapter, projectID: string): ReadonlyArray<ProjectDecision> {
  return Array.from(decisions(sql, projectID))
}

export function* decisions(sql: SocialEngine.SqlStorageAdapter, projectID: string) {
  const cursor = sql.exec<DecisionRow>(
    `SELECT id, project_id, session_id, thread_id, question, options_json, status, selected_option_id, resolution, approved_by_user_id, approved_by_name, expires_at, created_at, resolved_at
       FROM project_decision
       WHERE project_id = ?
       ORDER BY created_at DESC, id DESC`,
    projectID,
  )
  for (const row of rows(cursor)) yield rowToDecision(row)
}

export function getDecision(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  decisionID: string,
): ProjectDecision | undefined {
  const row = sql
    .exec<DecisionRow>(
      `SELECT id, project_id, session_id, thread_id, question, options_json, status, selected_option_id, resolution, approved_by_user_id, approved_by_name, expires_at, created_at, resolved_at
       FROM project_decision
       WHERE project_id = ? AND id = ?
       LIMIT 1`,
      projectID,
      decisionID,
    )
    .toArray()[0]
  return row ? rowToDecision(row) : undefined
}

/**
 * Records a server-attested member answer to an open decision card.
 * Returns `{ ok: false }` if the decision is missing, already resolved, or the option ID is invalid.
 */
export function answerDecision(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly decisionID: string
    /** Without an option, `text` has the member's own words. */
    readonly optionID?: string
    readonly text?: string
    readonly userID: string
    readonly userName: string
    readonly now?: number
  },
): { readonly ok: true; readonly decision: ProjectDecision } | { readonly ok: false; readonly reason: string } {
  const existing = getDecision(sql, input.projectID, input.decisionID)
  if (!existing) return { ok: false, reason: "Decision not found." }
  if (existing.status !== "open") return { ok: false, reason: `Decision is already ${existing.status}.` }
  const option = existing.options.find((item) => item.id === input.optionID)
  const resolution = option?.label ?? (input.optionID === undefined ? input.text?.trim() : undefined)
  if (!resolution) return { ok: false, reason: "Unknown decision option." }

  const now = input.now ?? Date.now()
  sql.exec(
    `UPDATE project_decision
     SET status = 'answered', selected_option_id = ?, resolution = ?, approved_by_user_id = ?, approved_by_name = ?, resolved_at = ?
     WHERE project_id = ? AND id = ? AND status = 'open'`,
    option?.id ?? null,
    resolution,
    input.userID,
    input.userName,
    now,
    input.projectID,
    existing.id,
  )
  return {
    ok: true,
    decision: {
      ...existing,
      status: "answered",
      selectedOptionID: option?.id,
      resolution,
      approvedByUserID: input.userID,
      approvedByName: input.userName,
      resolvedAt: now,
    },
  }
}

export function closeDecision(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly decisionID: string
    readonly resolution?: string
    readonly now?: number
  },
): ProjectDecision | undefined {
  const existing = getDecision(sql, input.projectID, input.decisionID)
  if (!existing || existing.status !== "open") return existing
  const now = input.now ?? Date.now()
  sql.exec(
    `UPDATE project_decision
     SET status = 'closed', resolution = ?, resolved_at = ?
     WHERE project_id = ? AND id = ? AND status = 'open'`,
    input.resolution ?? null,
    now,
    input.projectID,
    existing.id,
  )
  return {
    ...existing,
    status: "closed",
    resolution: input.resolution,
    resolvedAt: now,
  }
}

/** Expires all open decisions whose `expires_at <= now` (called by `TenantSocialDO.alarm()`). */
export function expireDueDecisions(
  sql: SocialEngine.SqlStorageAdapter,
  now = Date.now(),
): ReadonlyArray<ProjectDecision> {
  const due = sql
    .exec<DecisionRow>(
      `SELECT id, project_id, session_id, thread_id, question, options_json, status, selected_option_id, resolution, approved_by_user_id, approved_by_name, expires_at, created_at, resolved_at
       FROM project_decision
       WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?`,
      now,
    )
    .toArray()
    .map(rowToDecision)

  if (due.length === 0) return []
  sql.exec(
    `UPDATE project_decision
     SET status = 'expired', resolved_at = ?
     WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?`,
    now,
    now,
  )
  return due.map((decision) => ({ ...decision, status: "expired", resolvedAt: now }))
}

/** Earliest `expires_at` among open decisions, used to arm `TenantSocialDO.alarm()`. */
export function nextDecisionExpiry(sql: SocialEngine.SqlStorageAdapter): number | undefined {
  const row = sql
    .exec<{
      readonly next_expiry: number | null
    }>(`SELECT MIN(expires_at) AS next_expiry FROM project_decision WHERE status = 'open' AND expires_at IS NOT NULL`)
    .toArray()[0]
  return row?.next_expiry ?? undefined
}

export function findDecisionByID(sql: SocialEngine.SqlStorageAdapter, decisionID: string): ProjectDecision | undefined {
  const row = sql
    .exec<DecisionRow>(
      `SELECT id, project_id, session_id, thread_id, question, options_json, status, selected_option_id, resolution, approved_by_user_id, approved_by_name, expires_at, created_at, resolved_at
       FROM project_decision
       WHERE id = ?
       LIMIT 1`,
      decisionID,
    )
    .toArray()[0]
  return row ? rowToDecision(row) : undefined
}

export function findCardByID(sql: SocialEngine.SqlStorageAdapter, cardID: string): BoardCard | undefined {
  const row = sql
    .exec<CardRow>(
      `SELECT ${CARD_SELECT_COLUMNS}
       FROM project_board_card
       WHERE id = ?
       LIMIT 1`,
      cardID,
    )
    .toArray()[0]
  return row ? rowToCard(row) : undefined
}

export function scheduleOutboundAction(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly tenantID: string
    readonly actorUserID: string
    readonly actionKind: string
    readonly targetProvider?: string | null
    readonly attentionID?: string | null
    readonly threadID?: string | null
    readonly decisionID?: string | null
    readonly payload?: unknown
    readonly draftSnapshot?: string | null
    readonly now?: number
  },
): PendingOutboundAction {
  const now = input.now ?? Date.now()
  const executeAt = now + OUTBOUND_UNDO_WINDOW_MS
  const id = `out_${now.toString(36)}_${crypto.randomUUID().slice(0, 8)}`
  const payloadJSON = JSON.stringify(input.payload ?? {})
  sql.exec(
    `INSERT INTO pending_outbound_action (
       id, tenant_id, actor_user_id, action_kind, target_provider, attention_id, thread_id, decision_id,
       status, payload_json, draft_snapshot, execute_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    id,
    input.tenantID,
    input.actorUserID,
    input.actionKind,
    input.targetProvider ?? null,
    input.attentionID ?? null,
    input.threadID ?? null,
    input.decisionID ?? null,
    payloadJSON,
    input.draftSnapshot ?? null,
    executeAt,
    now,
  )
  const action: Mutable<PendingOutboundAction> = {
    id,
    tenantID: input.tenantID,
    actorUserID: input.actorUserID,
    actionKind: input.actionKind,
    status: "pending",
    payloadJSON,
    executeAt,
    createdAt: now,
  }
  if (input.targetProvider) action.targetProvider = input.targetProvider
  if (input.attentionID) action.attentionID = input.attentionID
  if (input.threadID) action.threadID = input.threadID
  if (input.decisionID) action.decisionID = input.decisionID
  if (input.draftSnapshot !== undefined && input.draftSnapshot !== null) action.draftSnapshot = input.draftSnapshot
  return action
}

export function getOutboundAction(sql: SocialEngine.SqlStorageAdapter, id: string): PendingOutboundAction | undefined {
  const row = sql
    .exec<OutboundActionRow>(
      `SELECT id, tenant_id, actor_user_id, action_kind, target_provider, attention_id, thread_id, decision_id,
              status, payload_json, draft_snapshot, execute_at, created_at, claimed_at, executed_at, cancelled_at, audit_result_json
       FROM pending_outbound_action
       WHERE id = ?
       LIMIT 1`,
      id,
    )
    .toArray()[0]
  return row ? rowToOutboundAction(row) : undefined
}

const DEFAULT_PROJECT_LIST_LIMIT = 500
const MAX_PROJECT_LIST_LIMIT = 1000

export function listOutboundActions(
  sql: SocialEngine.SqlStorageAdapter,
  status?: OutboundStatus,
  limit = DEFAULT_PROJECT_LIST_LIMIT,
): ReadonlyArray<PendingOutboundAction> {
  const cappedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_PROJECT_LIST_LIMIT))
  if (status) {
    return sql
      .exec<OutboundActionRow>(
        `SELECT id, tenant_id, actor_user_id, action_kind, target_provider, attention_id, thread_id, decision_id,
                status, payload_json, draft_snapshot, execute_at, created_at, claimed_at, executed_at, cancelled_at, audit_result_json
         FROM pending_outbound_action
         WHERE status = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        status,
        cappedLimit,
      )
      .toArray()
      .map(rowToOutboundAction)
  }
  return sql
    .exec<OutboundActionRow>(
      `SELECT id, tenant_id, actor_user_id, action_kind, target_provider, attention_id, thread_id, decision_id,
              status, payload_json, draft_snapshot, execute_at, created_at, claimed_at, executed_at, cancelled_at, audit_result_json
       FROM pending_outbound_action
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      cappedLimit,
    )
    .toArray()
    .map(rowToOutboundAction)
}

export function cancelOutboundAction(
  sql: SocialEngine.SqlStorageAdapter,
  id: string,
  now = Date.now(),
): CancelOutboundOutcome {
  const existing = getOutboundAction(sql, id)
  if (!existing) return { ok: false, reason: "not_found" }
  if (existing.status === "cancelled") {
    return { ok: true, alreadyCancelled: true, action: existing }
  }
  if (existing.status === "executed" || existing.status === "processing") {
    return { ok: false, reason: "already_executed", action: existing }
  }
  if (now >= existing.executeAt) {
    return { ok: false, reason: "window_elapsed", action: existing }
  }
  const updatedRows = sql
    .exec<{ readonly id: string }>(
      `UPDATE pending_outbound_action
       SET status = 'cancelled', cancelled_at = ?
       WHERE id = ? AND status = 'pending'
       RETURNING id`,
      now,
      id,
    )
    .toArray()
  if (updatedRows.length === 0) {
    return { ok: false, reason: "already_executed", action: getOutboundAction(sql, id) ?? existing }
  }
  return {
    ok: true,
    alreadyCancelled: false,
    action: {
      ...existing,
      status: "cancelled",
      cancelledAt: now,
    },
  }
}

/**
 * Synchronously claims all due pending outbound actions before any `await` so duplicate or
 * re-entrant `alarm()` invocations can never double-execute an outbound action.
 */
export function claimDueOutboundActions(
  sql: SocialEngine.SqlStorageAdapter,
  now = Date.now(),
  leaseMs = 60_000,
): ReadonlyArray<PendingOutboundAction> {
  return sql
    .exec<OutboundActionRow>(
      `UPDATE pending_outbound_action
       SET status = 'processing', claimed_at = ?
       WHERE id IN (
         SELECT id FROM pending_outbound_action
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
    .map(rowToOutboundAction)
}

export function recordOutboundAuditResult(
  sql: SocialEngine.SqlStorageAdapter,
  id: string,
  auditResult: object,
  claimedAt?: number,
  now = Date.now(),
): string | null {
  const serialized = JSON.stringify(auditResult)
  const rows =
    claimedAt !== undefined
      ? sql
          .exec<{ readonly id: string }>(
            `UPDATE pending_outbound_action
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
            `UPDATE pending_outbound_action
             SET status = 'executed', executed_at = ?, audit_result_json = ?
             WHERE id = ? AND status = 'processing'
             RETURNING id`,
            now,
            serialized,
            id,
          )
          .toArray()
  return rows.length > 0 ? serialized : null
}

/** Earliest `execute_at` among pending outbound actions, used to arm `TenantSocialDO.alarm()`. */
export function nextOutboundExecuteAt(sql: SocialEngine.SqlStorageAdapter): number | undefined {
  const row = sql
    .exec<{
      readonly next_execute_at: number | null
    }>(`SELECT MIN(execute_at) AS next_execute_at FROM pending_outbound_action WHERE status = 'pending'`)
    .toArray()[0]
  return row?.next_execute_at ?? undefined
}

/** Single-alarm scheduler target across open project decisions, MCP decisions, and pending outbound actions. */
export function nextScheduledAlarmAt(sql: SocialEngine.SqlStorageAdapter): number | undefined {
  const candidates = [nextDecisionExpiry(sql), nextOutboundExecuteAt(sql), nextMcpDecisionExpiry(sql)].filter(
    (value): value is number => value !== undefined,
  )
  if (candidates.length === 0) return undefined
  return Math.min(...candidates)
}

/**
 * Syncs a GitHub Pull Request event onto any matching Board card in the project (matched by
 * `branch` or `prURL`), updating its `prURL` and `status` (`merged` -> `done`, `open` -> `needs_you`,
 * `draft` -> `working`).
 */
export function syncCardPullRequest(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly branch: string
    readonly prURL: string
    readonly prState: "open" | "draft" | "merged" | "closed"
    readonly now?: number
  },
): BoardCard | undefined {
  const matchRow = sql
    .exec<CardRow>(
      `SELECT ${CARD_SELECT_COLUMNS}
       FROM project_board_card
       WHERE project_id = ? AND (branch = ? OR pr_url = ?)
       ORDER BY CASE WHEN rank = '' THEN 1 ELSE 0 END ASC, rank ASC, created_at ASC, id ASC
       LIMIT 1`,
      input.projectID,
      input.branch,
      input.prURL,
    )
    .toArray()[0]
  if (!matchRow) return undefined
  const match = rowToCard(matchRow)
  const nextStatus: CardStatus = Match.value(input.prState).pipe(
    Match.when("merged", () => "done" as const),
    Match.when("open", () => "needs_you" as const),
    Match.when("draft", () => "working" as const),
    Match.orElse(() => match.status),
  )
  return upsertCard(sql, {
    id: match.id,
    projectID: input.projectID,
    title: match.title,
    status: nextStatus,
    branch: input.branch,
    prURL: input.prURL,
    now: input.now,
  })
}

export function postRoomMessage(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly id?: string
    readonly projectID: string
    readonly sessionID: string
    readonly threadID?: string
    readonly kind?: RoomMessageKind
    readonly message: string
    readonly now?: number
  },
): RoomMessage {
  const now = input.now ?? Date.now()
  const id = input.id ?? `rms_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const kind: RoomMessageKind = input.kind ?? "message"
  sql.exec(
    `INSERT INTO project_room_message (id, project_id, session_id, thread_id, kind, body, reactions_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
    id,
    input.projectID,
    input.sessionID,
    input.threadID ?? null,
    kind,
    input.message,
    now,
    now,
  )
  return {
    id,
    projectID: input.projectID,
    sessionID: input.sessionID,
    threadID: input.threadID,
    kind,
    body: input.message,
    reactions: {},
    createdAt: now,
    updatedAt: now,
  }
}

export function updateRoomMessage(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly messageID: string
    readonly message: string
    readonly now?: number
  },
): RoomMessage | undefined {
  const existing = getRoomMessage(sql, input.projectID, input.messageID)
  if (!existing) return undefined
  const now = input.now ?? Date.now()
  sql.exec(
    `UPDATE project_room_message SET body = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
    input.message,
    now,
    input.projectID,
    existing.id,
  )
  return { ...existing, body: input.message, updatedAt: now }
}

export function reactRoomMessage(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly messageID: string
    readonly emoji: string
    readonly actorID: string
    readonly remove?: boolean
    readonly now?: number
  },
): RoomMessage | undefined {
  const existing = getRoomMessage(sql, input.projectID, input.messageID)
  if (!existing) return undefined
  const current = new Set(existing.reactions[input.emoji] ?? [])
  if (input.remove) {
    current.delete(input.actorID)
  } else {
    current.add(input.actorID)
  }
  const reactionMap = new Map(Object.entries(existing.reactions))
  if (current.size === 0) {
    reactionMap.delete(input.emoji)
  } else {
    reactionMap.set(input.emoji, Array.from(current))
  }
  const nextReactions = Object.fromEntries(reactionMap)
  const now = input.now ?? Date.now()
  sql.exec(
    `UPDATE project_room_message SET reactions_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
    JSON.stringify(nextReactions),
    now,
    input.projectID,
    existing.id,
  )
  return { ...existing, reactions: nextReactions, updatedAt: now }
}

export function listRoomMessages(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  limit = DEFAULT_PROJECT_LIST_LIMIT,
): ReadonlyArray<RoomMessage> {
  const cappedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_PROJECT_LIST_LIMIT))
  return sql
    .exec<RoomMessageRow>(
      `SELECT id, project_id, session_id, thread_id, kind, body, reactions_json, created_at, updated_at
       FROM project_room_message
       WHERE project_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      projectID,
      cappedLimit,
    )
    .toArray()
    .reverse()
    .map(rowToRoomMessage)
}

export function setRoomStatus(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly sessionID: string
    readonly status: RoomStatusKind
    readonly summary: string
    readonly now?: number
  },
): RoomStatus {
  const now = input.now ?? Date.now()
  sql.exec(
    `INSERT INTO project_room_status (project_id, session_id, status, summary, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       session_id = excluded.session_id,
       status = excluded.status,
       summary = excluded.summary,
       updated_at = excluded.updated_at`,
    input.projectID,
    input.sessionID,
    input.status,
    input.summary,
    now,
  )
  return {
    projectID: input.projectID,
    sessionID: input.sessionID,
    status: input.status,
    summary: input.summary,
    updatedAt: now,
  }
}

export function getRoomStatus(sql: SocialEngine.SqlStorageAdapter, projectID: string): RoomStatus | undefined {
  const row = sql
    .exec<RoomStatusRow>(
      `SELECT project_id, session_id, status, summary, updated_at
       FROM project_room_status
       WHERE project_id = ?
       LIMIT 1`,
      projectID,
    )
    .toArray()[0]
  if (!row) return undefined
  return {
    projectID: row.project_id,
    sessionID: row.session_id,
    status: Option.getOrElse(decodeRoomStatusKind(row.status), (): RoomStatusKind => "active"),
    summary: row.summary,
    updatedAt: row.updated_at,
  }
}

function getRoomMessage(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  messageID: string,
): RoomMessage | undefined {
  const row = sql
    .exec<RoomMessageRow>(
      `SELECT id, project_id, session_id, thread_id, kind, body, reactions_json, created_at, updated_at
       FROM project_room_message
       WHERE project_id = ? AND id = ?
       LIMIT 1`,
      projectID,
      messageID,
    )
    .toArray()[0]
  return row ? rowToRoomMessage(row) : undefined
}

function rowToRoomMessage(row: RoomMessageRow): RoomMessage {
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    threadID: row.thread_id ?? undefined,
    kind: Option.getOrElse(decodeRoomMessageKind(row.kind), (): RoomMessageKind => "message"),
    body: row.body,
    reactions: parseReactions(row.reactions_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function parseReactions(raw: string): Readonly<Record<string, ReadonlyArray<string>>> {
  return Option.getOrElse(decodeReactions(raw), () => ({}))
}

function rowToCard(row: CardRow): BoardCard {
  const card: Mutable<BoardCard> = {
    id: row.id,
    projectID: row.project_id,
    key: row.key,
    title: row.title,
    description: row.description,
    status: Option.getOrElse(decodeCardStatus(row.status), (): CardStatus => "queued"),
    assigneeID: row.assignee_id ?? undefined,
    linkedThreadID: row.linked_thread_id ?? undefined,
    branch: row.branch ?? undefined,
    prURL: row.pr_url ?? undefined,
    touchedScopes: parseScopes(row.touched_scopes),
    parentCardID: row.parent_card_id ?? undefined,
    version: row.version,
    statusVersion: row.status_version ?? row.version,
    titleVersion: row.title_version ?? row.version,
    rankVersion: row.rank_version ?? row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.rank) card.rank = row.rank
  return card
}

function rowToMemory(row: MemoryRow): MemoryFile {
  return {
    projectID: row.project_id,
    path: row.path,
    content: row.content,
    memoryType: Option.getOrElse(decodeMemoryType(row.memory_type), (): MemoryType => "project"),
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

function rowToDecision(row: DecisionRow): ProjectDecision {
  return {
    id: row.id,
    projectID: row.project_id,
    sessionID: row.session_id,
    threadID: row.thread_id ?? undefined,
    question: row.question,
    options: parseDecisionOptions(row.options_json),
    status: Option.getOrElse(decodeDecisionStatus(row.status), (): DecisionStatus => "open"),
    selectedOptionID: row.selected_option_id ?? undefined,
    resolution: row.resolution ?? undefined,
    approvedByUserID: row.approved_by_user_id ?? undefined,
    approvedByName: row.approved_by_name ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  }
}

function parseDecisionOptions(raw: string): ReadonlyArray<DecisionOption> {
  const entries = Option.getOrElse(decodeJsonArray(raw), () => [])
  return entries.flatMap((entry) => {
    const decoded = decodeDecisionOption(entry)
    return Option.isSome(decoded) ? [decoded.value] : []
  })
}

function parseScopes(raw: string): ReadonlyArray<string> {
  return Option.getOrElse(decodeScopes(raw), () => [])
}

function normalizeScope(scope: string): string {
  return scope.trim().replace(/^\/+/u, "").replace(/\/+$/u, "")
}

function scopesOverlap(a: string, b: string): boolean {
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function rowToOutboundAction(row: OutboundActionRow): PendingOutboundAction {
  return {
    id: row.id,
    tenantID: row.tenant_id,
    actorUserID: row.actor_user_id,
    actionKind: row.action_kind,
    targetProvider: row.target_provider ?? undefined,
    attentionID: row.attention_id ?? undefined,
    threadID: row.thread_id ?? undefined,
    decisionID: row.decision_id ?? undefined,
    status: Option.getOrElse(decodeOutboundStatus(row.status), (): OutboundStatus => "pending"),
    payloadJSON: row.payload_json,
    draftSnapshot: row.draft_snapshot ?? undefined,
    executeAt: row.execute_at,
    createdAt: row.created_at,
    claimedAt: row.claimed_at ?? undefined,
    executedAt: row.executed_at ?? undefined,
    cancelledAt: row.cancelled_at ?? undefined,
    auditResultJSON: row.audit_result_json ?? undefined,
  }
}

export function listStandingPreferences(
  sql: SocialEngine.SqlStorageAdapter,
  options?: { readonly projectID?: string; readonly types?: ReadonlyArray<MemoryType> },
): ReadonlyArray<MemoryFile> {
  const types = options?.types ?? ["feedback", "user"]
  if (types.length === 0) return []
  const typePlaceholders = types.map(() => "?").join(", ")
  const rows = options?.projectID
    ? sql
        .exec<MemoryRow>(
          `SELECT project_id, path, content, memory_type, version, updated_by, updated_at
           FROM project_memory_file
           WHERE project_id IN (?, ?) AND memory_type IN (${typePlaceholders})
           ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, path ASC`,
          options.projectID,
          AttentionMemory.SPACE_TRIAGE_PROJECT_ID,
          ...types,
          options.projectID,
        )
        .toArray()
    : sql
        .exec<MemoryRow>(
          `SELECT project_id, path, content, memory_type, version, updated_by, updated_at
           FROM project_memory_file
           WHERE memory_type IN (${typePlaceholders})
           ORDER BY project_id ASC, path ASC`,
          ...types,
        )
        .toArray()
  return rows.map(rowToMemory)
}

export type McpDecisionStatus = "open" | "answered" | "closed" | "expired"

export interface McpDecisionRecord {
  readonly id: string
  readonly dedupKey: string
  readonly agentTokenID: string
  readonly ownerUserID: string
  readonly spaceID: string
  readonly title: string
  readonly context: string
  readonly optionsJSON: string
  readonly doneStepsJSON: string
  readonly urgency: number
  readonly status: McpDecisionStatus
  readonly selectedOptionID: string | null
  readonly approvedByUserID: string | null
  readonly approvedByName: string | null
  readonly cardDigest: string
  readonly resolutionDigest: string | null
  readonly signature: string | null
  readonly trustTier: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly resolvedAt: number | null
  readonly expiresAt: number
}

interface McpDecisionRow extends Record<string, unknown> {
  readonly id: string
  readonly dedup_key: string
  readonly agent_token_id: string
  readonly owner_user_id: string
  readonly space_id: string
  readonly title: string
  readonly context: string
  readonly options_json: string
  readonly done_steps_json: string
  readonly urgency: number
  readonly status: string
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

function rowToMcpDecision(row: McpDecisionRow): McpDecisionRecord {
  return {
    id: row.id,
    dedupKey: row.dedup_key,
    agentTokenID: row.agent_token_id,
    ownerUserID: row.owner_user_id,
    spaceID: row.space_id,
    title: row.title,
    context: row.context,
    optionsJSON: row.options_json,
    doneStepsJSON: row.done_steps_json,
    urgency: row.urgency,
    status: Option.getOrElse(decodeDecisionStatus(row.status), (): McpDecisionStatus => "open"),
    selectedOptionID: row.selected_option_id,
    approvedByUserID: row.approved_by_user_id,
    approvedByName: row.approved_by_name,
    cardDigest: row.card_digest,
    resolutionDigest: row.resolution_digest,
    signature: row.signature,
    trustTier: row.trust_tier,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    expiresAt: row.expires_at,
  }
}

export function getMcpDecision(
  sql: SocialEngine.SqlStorageAdapter,
  handleOrDedupKey: string,
): McpDecisionRecord | undefined {
  const row = sql
    .exec<McpDecisionRow>(
      `SELECT id, dedup_key, agent_token_id, owner_user_id, space_id, title, context, options_json,
              done_steps_json, urgency, status, selected_option_id, approved_by_user_id, approved_by_name,
              card_digest, resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at
       FROM mcp_decision_queue
       WHERE id = ? OR dedup_key = ?
       LIMIT 1`,
      handleOrDedupKey,
      handleOrDedupKey,
    )
    .toArray()[0]
  return row ? rowToMcpDecision(row) : undefined
}

export function upsertMcpDecision(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly id?: string
    readonly dedupKey: string
    readonly agentTokenID: string
    readonly ownerUserID: string
    readonly spaceID: string
    readonly title: string
    readonly context: string
    readonly optionsJSON: string
    readonly urgency: number
    readonly cardDigest: string
    readonly expiresAt: number
    readonly now?: number
  },
): McpDecisionRecord {
  const now = input.now ?? Date.now()
  const existing = getMcpDecision(sql, input.dedupKey)
  const id = existing?.id ?? input.id ?? `mcpd_${Identifier.ascending()}`
  const createdAt = existing?.createdAt ?? now
  const status: McpDecisionStatus = existing?.status === "answered" ? "answered" : "open"
  const doneStepsJSON = existing?.doneStepsJSON ?? "[]"
  sql.exec(
    `INSERT INTO mcp_decision_queue (
      id, dedup_key, agent_token_id, owner_user_id, space_id, title, context, options_json,
      done_steps_json, urgency, status, selected_option_id, approved_by_user_id, approved_by_name,
      card_digest, resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, ?, ?, ?, ?)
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
    input.dedupKey,
    input.agentTokenID,
    input.ownerUserID,
    input.spaceID,
    input.title,
    input.context,
    input.optionsJSON,
    doneStepsJSON,
    input.urgency,
    status,
    existing?.selectedOptionID ?? null,
    existing?.approvedByUserID ?? null,
    existing?.approvedByName ?? null,
    input.cardDigest,
    existing?.resolutionDigest ?? null,
    existing?.signature ?? null,
    createdAt,
    now,
    existing?.resolvedAt ?? null,
    input.expiresAt,
  )
  const saved = getMcpDecision(sql, input.dedupKey)
  if (!saved) throw new Error(`Expected MCP decision ${input.dedupKey} after upsert.`)
  return saved
}

export function resolveMcpDecision(
  sql: SocialEngine.SqlStorageAdapter,
  handleOrDedupKey: string,
  input: {
    readonly optionID: string
    readonly approvedByUserID: string
    readonly approvedByName?: string | null
    readonly resolutionDigest: string
    readonly signature: string
    readonly now?: number
  },
): McpDecisionRecord | undefined {
  const existing = getMcpDecision(sql, handleOrDedupKey)
  if (!existing || existing.status !== "open") return undefined
  const now = input.now ?? Date.now()
  const row = sql
    .exec<McpDecisionRow>(
      `UPDATE mcp_decision_queue
       SET status = 'answered',
           selected_option_id = ?,
           approved_by_user_id = ?,
           approved_by_name = ?,
           resolution_digest = ?,
           signature = ?,
           resolved_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'open'
       RETURNING id, dedup_key, agent_token_id, owner_user_id, space_id, title, context, options_json,
                 done_steps_json, urgency, status, selected_option_id, approved_by_user_id, approved_by_name,
                 card_digest, resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at`,
      input.optionID,
      input.approvedByUserID,
      input.approvedByName ?? null,
      input.resolutionDigest,
      input.signature,
      now,
      now,
      existing.id,
    )
    .toArray()[0]
  return row ? rowToMcpDecision(row) : undefined
}

export function expireDueMcpDecisions(
  sql: SocialEngine.SqlStorageAdapter,
  now = Date.now(),
): ReadonlyArray<McpDecisionRecord> {
  return sql
    .exec<McpDecisionRow>(
      `UPDATE mcp_decision_queue
       SET status = 'expired', updated_at = ?
       WHERE status = 'open' AND expires_at <= ?
       RETURNING id, dedup_key, agent_token_id, owner_user_id, space_id, title, context, options_json,
                 done_steps_json, urgency, status, selected_option_id, approved_by_user_id, approved_by_name,
                 card_digest, resolution_digest, signature, trust_tier, created_at, updated_at, resolved_at, expires_at`,
      now,
      now,
    )
    .toArray()
    .map(rowToMcpDecision)
}

export function nextMcpDecisionExpiry(sql: SocialEngine.SqlStorageAdapter): number | undefined {
  const row = sql
    .exec<{
      readonly next_expires_at: number | null
    }>(`SELECT MIN(expires_at) AS next_expires_at FROM mcp_decision_queue WHERE status = 'open'`)
    .toArray()[0]
  return row?.next_expires_at ?? undefined
}

export interface SpaceTriageConfig {
  readonly tenantID: string
  readonly enabled: boolean
  readonly apiKey: string | null
  readonly baseURL: string | null
  readonly model: string | null
  readonly updatedBy: string
  readonly updatedAt: number
}

type SpaceTriageConfigRow = {
  readonly id: string
  readonly tenant_id: string
  readonly enabled: number
  readonly api_key: string | null
  readonly base_url: string | null
  readonly model: string | null
  readonly updated_by: string
  readonly updated_at: number
}

function normalizeOptionalValue(incoming: string | null | undefined, existing: string | null): string | null {
  if (incoming === undefined) return existing
  if (incoming === null) return null
  const trimmed = incoming.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function getSpaceTriageConfig(sql: SocialEngine.SqlStorageAdapter): SpaceTriageConfig | undefined {
  const row = sql
    .exec<SpaceTriageConfigRow>(
      `SELECT id, tenant_id, enabled, api_key, base_url, model, updated_by, updated_at
       FROM space_triage_config WHERE id = 'default' LIMIT 1`,
    )
    .toArray()[0]
  if (!row) return undefined
  return {
    tenantID: row.tenant_id,
    enabled: row.enabled !== 0,
    apiKey: row.api_key,
    baseURL: row.base_url,
    model: row.model,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

export function upsertSpaceTriageConfig(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly tenantID: string
    readonly enabled?: boolean
    readonly apiKey?: string | null
    readonly baseURL?: string | null
    readonly model?: string | null
    readonly updatedBy: string
    readonly now?: number
  },
): SpaceTriageConfig {
  const now = input.now ?? Date.now()
  const existing = getSpaceTriageConfig(sql)
  const enabled = input.enabled ?? existing?.enabled ?? true
  const apiKey = normalizeOptionalValue(input.apiKey, existing?.apiKey ?? null)
  const baseURL = normalizeOptionalValue(input.baseURL, existing?.baseURL ?? null)
  const model = normalizeOptionalValue(input.model, existing?.model ?? null)
  sql.exec(
    `INSERT INTO space_triage_config (id, tenant_id, enabled, api_key, base_url, model, updated_by, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       tenant_id = excluded.tenant_id,
       enabled = excluded.enabled,
       api_key = excluded.api_key,
       base_url = excluded.base_url,
       model = excluded.model,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    input.tenantID,
    enabled ? 1 : 0,
    apiKey,
    baseURL,
    model,
    input.updatedBy,
    now,
  )
  return {
    tenantID: input.tenantID,
    enabled,
    apiKey,
    baseURL,
    model,
    updatedBy: input.updatedBy,
    updatedAt: now,
  }
}

export function appendStandingPreferenceRule(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly path?: string
    readonly ruleLine: string
    readonly updatedBy: string
    readonly now?: number
  },
): MemoryFile {
  const path = input.path ?? AttentionMemory.DEFAULT_STANDING_RULES_PATH
  const now = input.now ?? Date.now()
  const existing = readMemory(sql, input.projectID, path)
  const merged = AttentionMemory.mergeStandingRuleMarkdown({
    existingContent: existing?.content,
    ruleLine: input.ruleLine,
    heading: "# Space Triage Standing Preference Rules",
  })
  if (!merged.added && existing) {
    return existing
  }
  const result = updateMemory(sql, {
    projectID: input.projectID,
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
      projectID: input.projectID,
      path,
      content: merged.content,
      memoryType: "feedback",
      version: (existing?.version ?? 0) + 1,
      updatedBy: input.updatedBy,
      updatedAt: now,
    }
  )
}
