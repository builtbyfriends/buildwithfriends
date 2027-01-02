export * as IssueStore from "./store.js"

import { Issue } from "@bwf/schema/issue"
import { Option, Schema } from "effect"
import type { SocialEngine } from "@bwf/core/social/engine"
import { FractionalIndex } from "@bwf/core/issue/fractional-index"

export interface IssueConflict {
  readonly error: "version_conflict"
  readonly message: string
  readonly expectedVersion: number
  readonly currentVersion: number
  readonly conflictField?: string
  readonly latest: Issue.Info
}

export type IssueWriteResult =
  | { readonly ok: true; readonly issue: Issue.Info; readonly action: "created" | "updated" }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string }
  | { readonly ok: false; readonly status: 409; readonly conflict: IssueConflict }

export interface IssueDetail {
  readonly issue: Issue.Info
  readonly subIssues: ReadonlyArray<Issue.Info>
  readonly comments: ReadonlyArray<Issue.Comment>
}

export interface IssueListResult {
  readonly headSeq: number
  readonly issues: ReadonlyArray<Issue.Info>
  readonly deletedIDs?: ReadonlyArray<string>
  readonly labels: ReadonlyArray<Issue.Label>
  readonly labelGroups: ReadonlyArray<Issue.LabelGroup>
  readonly totalCount: number
}

export interface DeleteLabelResult {
  readonly deleted: boolean
  readonly syncSeq: number
}

export interface DeleteCommentResult {
  readonly deleted: boolean
  readonly forbidden?: boolean
  readonly issueID?: string
  readonly syncSeq: number
}

type TransactionalSql = SocialEngine.SqlStorageAdapter & {
  readonly transactionSync?: <T>(fn: () => T) => T
}

function withTransaction<T>(sql: SocialEngine.SqlStorageAdapter, fn: () => T): T {
  const txSql = sql as TransactionalSql
  return txSql.transactionSync ? txSql.transactionSync(fn) : fn()
}

const DEFAULT_LIST_LIMIT = 200
const MAX_LIST_LIMIT = 500

export interface UnassignProjectIssuesResult {
  readonly unassignedCount: number
  readonly syncSeq: number
}

interface IssueRow extends Record<string, unknown> {
  readonly id: string
  readonly project_id: string | null
  readonly key: string
  readonly title: string
  readonly description: string
  readonly status: string
  readonly priority: number
  readonly assignee_id: string | null
  readonly parent_issue_id: string | null
  readonly linked_thread_id: string | null
  readonly branch: string | null
  readonly pr_url: string | null
  readonly linear_url: string | null
  readonly touched_scopes: string
  readonly sort_order: string
  readonly version: number
  readonly sync_seq: number
  readonly archived_at: number | null
  readonly created_at: number
  readonly updated_at: number
}

interface LabelGroupRow extends Record<string, unknown> {
  readonly id: string
  readonly name: string
  readonly exclusive: number
  readonly created_at: number
}

interface LabelRow extends Record<string, unknown> {
  readonly id: string
  readonly name: string
  readonly color: string
  readonly group_id: string | null
  readonly created_at: number
}

interface LabelLinkRow extends Record<string, unknown> {
  readonly issue_id: string
  readonly label_id: string
}

interface CommentRow extends Record<string, unknown> {
  readonly id: string
  readonly issue_id: string
  readonly author_id: string
  readonly author_role: string
  readonly author_name: string | null
  readonly body: string
  readonly created_at: number
  readonly updated_at: number
}

const decodeIssueStatus = Schema.decodeUnknownOption(Issue.Status)
const decodeScopes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeFieldVersions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)),
)

const STATUS_ALIASES = new Map<string, Issue.Status>([
  ["queued", "queued"],
  ["backlog", "queued"],
  ["todo", "queued"],
  ["unstarted", "queued"],
  ["working", "working"],
  ["in progress", "working"],
  ["in_progress", "working"],
  ["started", "working"],
  ["needs_you", "needs_you"],
  ["needs you", "needs_you"],
  ["in review", "needs_you"],
  ["in_review", "needs_you"],
  ["review", "needs_you"],
  ["blocked", "blocked"],
  ["failed", "blocked"],
  ["done", "done"],
  ["completed", "done"],
  ["canceled", "canceled"],
  ["cancelled", "canceled"],
])

const PRIORITY_ALIASES = new Map<string, Issue.Priority>([
  ["0", 0],
  ["none", 0],
  ["no priority", 0],
  ["1", 1],
  ["urgent", 1],
  ["2", 2],
  ["high", 2],
  ["3", 3],
  ["medium", 3],
  ["4", 4],
  ["low", 4],
])

export function normalizeStatus(raw: string): Issue.Status | undefined {
  return STATUS_ALIASES.get(raw.trim().toLowerCase())
}

export function normalizePriority(raw: number | string): Issue.Priority | undefined {
  return PRIORITY_ALIASES.get(String(raw).trim().toLowerCase())
}

export function deriveKeyPrefix(slugOrPrefix?: string): string {
  const cleaned = (slugOrPrefix ?? "BWF").toUpperCase().replaceAll(/[^A-Z0-9]/gu, "")
  if (cleaned.length === 0) return "BWF"
  return cleaned.slice(0, 5)
}

function nextSyncSeq(sql: SocialEngine.SqlStorageAdapter): number {
  sql.exec(
    `INSERT INTO issue_meta (key, value) VALUES ('sync_seq', 1)
     ON CONFLICT(key) DO UPDATE SET value = value + 1`,
  )
  const row = sql.exec<{ readonly value: number }>(`SELECT value FROM issue_meta WHERE key = 'sync_seq'`).toArray()[0]
  return row?.value ?? 1
}

export function getHeadSeq(sql: SocialEngine.SqlStorageAdapter): number {
  const row = sql.exec<{ readonly value: number }>(`SELECT value FROM issue_meta WHERE key = 'sync_seq'`).toArray()[0]
  return row?.value ?? 0
}

function allocateKey(sql: SocialEngine.SqlStorageAdapter, prefix: string): string {
  const norm = deriveKeyPrefix(prefix)
  sql.exec(
    `INSERT INTO issue_counter (prefix, next_seq) VALUES (?, 1)
     ON CONFLICT(prefix) DO UPDATE SET next_seq = next_seq + 1`,
    norm,
  )
  const row = sql
    .exec<{ readonly next_seq: number }>(`SELECT next_seq FROM issue_counter WHERE prefix = ?`, norm)
    .toArray()[0]
  let seq = row?.next_seq ?? 1
  while (
    sql.exec<{ readonly id: string }>(`SELECT id FROM issue WHERE key = ? LIMIT 1`, `${norm}-${seq}`).toArray().length >
    0
  ) {
    seq += 1
    sql.exec(`UPDATE issue_counter SET next_seq = ? WHERE prefix = ?`, seq, norm)
  }
  return `${norm}-${seq}`
}

function parseScopes(raw: string): ReadonlyArray<string> {
  return Option.getOrElse(decodeScopes(raw), () => [])
}

function requireIssue(sql: SocialEngine.SqlStorageAdapter, id: string): Issue.Info {
  const issue = getIssue(sql, id)
  if (!issue) throw new Error(`Expected issue ${id} to exist after write.`)
  return issue
}

function rowToIssue(row: IssueRow, labelIDs: ReadonlyArray<string>): Issue.Info {
  const status = Option.getOrElse(decodeIssueStatus(row.status), (): Issue.Status => "queued")
  const priority: Issue.Priority = normalizePriority(row.priority) ?? 0
  return new Issue.Info({
    id: Issue.ID.make(row.id),
    projectID: row.project_id ?? undefined,
    key: row.key,
    title: row.title,
    description: row.description,
    status,
    priority,
    assigneeID: row.assignee_id ?? undefined,
    labelIDs: labelIDs.map((id) => Issue.LabelID.make(id)),
    parentIssueID: row.parent_issue_id ? Issue.ID.make(row.parent_issue_id) : undefined,
    linkedThreadID: row.linked_thread_id ?? undefined,
    branch: row.branch ?? undefined,
    prURL: row.pr_url ?? undefined,
    linearURL: row.linear_url ?? undefined,
    touchedScopes: [...parseScopes(row.touched_scopes)],
    sortOrder: row.sort_order,
    version: row.version,
    syncSeq: row.sync_seq,
    archivedAt: row.archived_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function loadLabelMap(
  sql: SocialEngine.SqlStorageAdapter,
  issueIDs?: ReadonlyArray<string>,
): Map<string, Array<string>> {
  const map = new Map<string, Array<string>>()
  if (issueIDs !== undefined && issueIDs.length === 0) return map
  const rows =
    issueIDs !== undefined
      ? sql
          .exec<LabelLinkRow>(
            `SELECT issue_id, label_id FROM issue_label_link WHERE issue_id IN (SELECT value FROM json_each(?)) ORDER BY label_id ASC`,
            JSON.stringify(issueIDs),
          )
          .toArray()
      : sql.exec<LabelLinkRow>(`SELECT issue_id, label_id FROM issue_label_link ORDER BY label_id ASC`).toArray()
  for (const r of rows) {
    const list = map.get(r.issue_id)
    if (list) list.push(r.label_id)
    else map.set(r.issue_id, [r.label_id])
  }
  return map
}

function loadIssueLabels(sql: SocialEngine.SqlStorageAdapter, issueID: string): ReadonlyArray<string> {
  return sql
    .exec<{ readonly label_id: string }>(
      `SELECT label_id FROM issue_label_link WHERE issue_id = ? ORDER BY label_id ASC`,
      issueID,
    )
    .toArray()
    .map((r) => r.label_id)
}

function addColumn(sql: SocialEngine.SqlStorageAdapter, table: string, column: string, type: string): void {
  const columns = sql.exec<{ readonly name: string }>(`SELECT name FROM pragma_table_info(?)`, table).toArray()
  if (columns.some((item) => item.name === column)) return
  sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

/**
 * Initializes space-wide Issue, Label, LabelGroup, Comment, Counter, and Delta tables inside
 * `TenantSocialDO` SQLite. Migrates any legacy `project_board_card` rows idempotently and removes
 * the old table so there is only one canonical source of truth.
 */
export function migrateIssueSchema(sql: SocialEngine.SqlStorageAdapter): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_meta (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_counter (
      prefix TEXT PRIMARY KEY,
      next_seq INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      priority INTEGER NOT NULL DEFAULT 0,
      assignee_id TEXT,
      parent_issue_id TEXT,
      linked_thread_id TEXT,
      branch TEXT,
      pr_url TEXT,
      touched_scopes TEXT NOT NULL DEFAULT '[]',
      sort_order TEXT NOT NULL DEFAULT 'a0',
      version INTEGER NOT NULL DEFAULT 1,
      sync_seq INTEGER NOT NULL DEFAULT 1,
      archived_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_project_status_idx ON issue (project_id, status, sort_order, id)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_project_branch_idx ON issue (project_id, branch) WHERE branch IS NOT NULL`)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_sync_seq_idx ON issue (sync_seq)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_parent_idx ON issue (parent_issue_id)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_sort_order_idx ON issue (sort_order, id)`)
  addColumn(sql, "issue", "linear_url", "TEXT")
  addColumn(sql, "issue", "field_versions", "TEXT NOT NULL DEFAULT '{}'")
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_key_alias (
      key TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL
    )
  `)

  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_tombstone (
      issue_id TEXT PRIMARY KEY,
      sync_seq INTEGER NOT NULL,
      deleted_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_tombstone_sync_seq_idx ON issue_tombstone (sync_seq)`)

  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_label_group (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      exclusive INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    UPDATE issue_label_group
    SET name = name || ' (' || substr(id, 1, 6) || ')'
    WHERE rowid NOT IN (
      SELECT MIN(rowid)
      FROM issue_label_group
      GROUP BY lower(name)
    )
  `)
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS issue_label_group_name_nocase_idx ON issue_label_group (lower(name))`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_label (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#6b7280',
      group_id TEXT REFERENCES issue_label_group(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    UPDATE issue_label
    SET name = name || ' (' || substr(id, 1, 6) || ')'
    WHERE rowid NOT IN (
      SELECT MIN(rowid)
      FROM issue_label
      GROUP BY lower(name)
    )
  `)
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS issue_label_name_nocase_idx ON issue_label (lower(name))`)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_label_group_idx ON issue_label (group_id)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_label_link (
      issue_id TEXT NOT NULL REFERENCES issue(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL REFERENCES issue_label(id) ON DELETE CASCADE,
      PRIMARY KEY (issue_id, label_id)
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_label_link_label_idx ON issue_label_link (label_id)`)

  sql.exec(`
    CREATE TABLE IF NOT EXISTS issue_comment (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL REFERENCES issue(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL,
      author_role TEXT NOT NULL DEFAULT 'user',
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS issue_comment_issue_idx ON issue_comment (issue_id, created_at)`)
  addColumn(sql, "issue_comment", "author_name", "TEXT")

  // One-time migration from legacy `project_board_card` if present
  const legacyTable = sql
    .exec<{
      readonly name: string
    }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_board_card' LIMIT 1`)
    .toArray()[0]
  if (legacyTable) {
    interface LegacyRow extends Record<string, unknown> {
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
      readonly version: number
      readonly created_at: number
      readonly updated_at: number
    }
    const legacyRows = sql.exec<LegacyRow>(`SELECT * FROM project_board_card ORDER BY created_at ASC, id ASC`).toArray()
    let prevOrder: string | null = null
    for (const r of legacyRows) {
      const sortOrder = FractionalIndex.generateKeyBetween(prevOrder, null)
      prevOrder = sortOrder
      const syncSeq = nextSyncSeq(sql)
      const normId = r.id.startsWith("iss_") ? r.id : `iss_${r.id.replaceAll(/[^a-z0-9]/giu, "").toLowerCase()}`
      const parentId = r.parent_card_id
        ? r.parent_card_id.startsWith("iss_")
          ? r.parent_card_id
          : `iss_${r.parent_card_id.replaceAll(/[^a-z0-9]/giu, "").toLowerCase()}`
        : null
      sql.exec(
        `INSERT OR IGNORE INTO issue (
          id, project_id, key, title, description, status, priority, assignee_id,
          parent_issue_id, linked_thread_id, branch, pr_url, touched_scopes,
          sort_order, version, sync_seq, archived_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        normId,
        r.project_id,
        r.key,
        r.title,
        r.description,
        r.status,
        r.assignee_id,
        parentId,
        r.linked_thread_id,
        r.branch,
        r.pr_url,
        r.touched_scopes,
        sortOrder,
        r.version,
        syncSeq,
        r.created_at,
        r.updated_at,
      )
    }
    sql.exec(`DROP TABLE IF EXISTS project_board_card`)
  }
}

export function listLabelGroups(sql: SocialEngine.SqlStorageAdapter): ReadonlyArray<Issue.LabelGroup> {
  return sql
    .exec<LabelGroupRow>(`SELECT id, name, exclusive, created_at FROM issue_label_group ORDER BY name ASC`)
    .toArray()
    .map(
      (r) =>
        new Issue.LabelGroup({
          id: Issue.LabelGroupID.make(r.id),
          name: r.name,
          exclusive: r.exclusive === 1,
          createdAt: r.created_at,
        }),
    )
}

export function listLabels(sql: SocialEngine.SqlStorageAdapter): ReadonlyArray<Issue.Label> {
  return sql
    .exec<LabelRow>(`SELECT id, name, color, group_id, created_at FROM issue_label ORDER BY name ASC`)
    .toArray()
    .map(
      (r) =>
        new Issue.Label({
          id: Issue.LabelID.make(r.id),
          name: r.name,
          color: r.color,
          groupID: r.group_id ? Issue.LabelGroupID.make(r.group_id) : undefined,
          createdAt: r.created_at,
        }),
    )
}

export function createLabelGroup(
  sql: SocialEngine.SqlStorageAdapter,
  input: { readonly name: string; readonly exclusive?: boolean; readonly now?: number },
):
  | { readonly ok: true; readonly group: Issue.LabelGroup; readonly syncSeq: number }
  | { readonly ok: false; readonly message: string } {
  const name = input.name.trim()
  if (!name) return { ok: false, message: "Label group name is required." }
  const dup = sql
    .exec<{ readonly id: string }>(`SELECT id FROM issue_label_group WHERE lower(name) = lower(?) LIMIT 1`, name)
    .toArray()[0]
  if (dup) return { ok: false, message: `Label group "${name}" already exists.` }
  const now = input.now ?? Date.now()
  const id = Issue.LabelGroupID.create()
  const exclusive = input.exclusive ?? true
  sql.exec(
    `INSERT INTO issue_label_group (id, name, exclusive, created_at) VALUES (?, ?, ?, ?)`,
    id,
    name,
    exclusive ? 1 : 0,
    now,
  )
  const syncSeq = nextSyncSeq(sql)
  return { ok: true, group: new Issue.LabelGroup({ id, name, exclusive, createdAt: now }), syncSeq }
}

export function deleteLabelGroup(sql: SocialEngine.SqlStorageAdapter, groupID: string): DeleteLabelResult {
  const exists = sql
    .exec<{ readonly id: string }>(`SELECT id FROM issue_label_group WHERE id = ? LIMIT 1`, groupID)
    .toArray()[0]
  if (!exists) return { deleted: false, syncSeq: getHeadSeq(sql) }
  sql.exec(`UPDATE issue_label SET group_id = NULL WHERE group_id = ?`, groupID)
  sql.exec(`DELETE FROM issue_label_group WHERE id = ?`, groupID)
  return { deleted: true, syncSeq: nextSyncSeq(sql) }
}

export function createLabel(
  sql: SocialEngine.SqlStorageAdapter,
  input: { readonly name: string; readonly color?: string; readonly groupID?: string | null; readonly now?: number },
):
  | { readonly ok: true; readonly label: Issue.Label; readonly syncSeq: number }
  | { readonly ok: false; readonly message: string } {
  const name = input.name.trim()
  if (!name) return { ok: false, message: "Label name is required." }
  const dup = sql
    .exec<{ readonly id: string }>(`SELECT id FROM issue_label WHERE lower(name) = lower(?) LIMIT 1`, name)
    .toArray()[0]
  if (dup) return { ok: false, message: `Label "${name}" already exists.` }
  if (input.groupID) {
    const grp = sql
      .exec<{ readonly id: string }>(`SELECT id FROM issue_label_group WHERE id = ? LIMIT 1`, input.groupID)
      .toArray()[0]
    if (!grp) return { ok: false, message: `Label group "${input.groupID}" not found.` }
  }
  const now = input.now ?? Date.now()
  const id = Issue.LabelID.create()
  const color = input.color?.trim() || "#6366f1"
  sql.exec(
    `INSERT INTO issue_label (id, name, color, group_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    id,
    name,
    color,
    input.groupID ?? null,
    now,
  )
  const syncSeq = nextSyncSeq(sql)
  return {
    ok: true,
    label: new Issue.Label({
      id,
      name,
      color,
      groupID: input.groupID ? Issue.LabelGroupID.make(input.groupID) : undefined,
      createdAt: now,
    }),
    syncSeq,
  }
}

export function updateLabel(
  sql: SocialEngine.SqlStorageAdapter,
  labelID: string,
  input: { readonly name?: string; readonly color?: string; readonly groupID?: string | null },
):
  | { readonly ok: true; readonly label: Issue.Label; readonly syncSeq: number }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string } {
  const existing = sql
    .exec<LabelRow>(`SELECT id, name, color, group_id, created_at FROM issue_label WHERE id = ? LIMIT 1`, labelID)
    .toArray()[0]
  if (!existing) return { ok: false, status: 404, message: "Label not found." }
  const nextName = input.name !== undefined ? input.name.trim() : existing.name
  if (!nextName) return { ok: false, status: 400, message: "Label name cannot be empty." }
  const dup = sql
    .exec<{
      readonly id: string
    }>(`SELECT id FROM issue_label WHERE lower(name) = lower(?) AND id != ? LIMIT 1`, nextName, labelID)
    .toArray()[0]
  if (dup) return { ok: false, status: 400, message: `Label "${nextName}" already exists.` }
  const nextColor = input.color !== undefined ? input.color.trim() || existing.color : existing.color
  const nextGroup = input.groupID === undefined ? existing.group_id : input.groupID
  sql.exec(
    `UPDATE issue_label SET name = ?, color = ?, group_id = ? WHERE id = ?`,
    nextName,
    nextColor,
    nextGroup ?? null,
    labelID,
  )
  const syncSeq = nextSyncSeq(sql)
  return {
    ok: true,
    label: new Issue.Label({
      id: Issue.LabelID.make(existing.id),
      name: nextName,
      color: nextColor,
      groupID: nextGroup ? Issue.LabelGroupID.make(nextGroup) : undefined,
      createdAt: existing.created_at,
    }),
    syncSeq,
  }
}

export function deleteLabel(sql: SocialEngine.SqlStorageAdapter, labelID: string): DeleteLabelResult {
  const exists = sql
    .exec<{ readonly id: string }>(`SELECT id FROM issue_label WHERE id = ? LIMIT 1`, labelID)
    .toArray()[0]
  if (!exists) return { deleted: false, syncSeq: getHeadSeq(sql) }
  sql.exec(`DELETE FROM issue_label_link WHERE label_id = ?`, labelID)
  sql.exec(`DELETE FROM issue_label WHERE id = ?`, labelID)
  return { deleted: true, syncSeq: nextSyncSeq(sql) }
}

/**
 * Resolves label IDs or case-insensitive label names to canonical label IDs.
 * Fails fast with available label names if any reference is unknown.
 */
export function resolveLabelRefs(
  sql: SocialEngine.SqlStorageAdapter,
  refs: ReadonlyArray<string>,
): { readonly ok: true; readonly ids: ReadonlyArray<string> } | { readonly ok: false; readonly message: string } {
  if (refs.length === 0) return { ok: true, ids: [] }
  const all = listLabels(sql)
  const byID = new Map<string, string>(all.map((l) => [l.id, l.id]))
  const byName = new Map<string, string>(all.map((l) => [l.name.toLowerCase(), l.id]))
  const resolved: Array<string> = []
  for (const raw of refs) {
    const trimmed = raw.trim()
    const match = byID.get(trimmed) ?? byName.get(trimmed.toLowerCase())
    if (!match) {
      const available = all.map((l) => l.name).join(", ") || "(none)"
      return { ok: false, message: `Unknown label "${raw}". Available labels: ${available}` }
    }
    if (!resolved.includes(match)) resolved.push(match)
  }
  return { ok: true, ids: resolved }
}

function setIssueLabelsAtomic(
  sql: SocialEngine.SqlStorageAdapter,
  issueID: string,
  targetLabelIDs: ReadonlyArray<string>,
): void {
  const groups = new Map<string, Issue.LabelGroup>(listLabelGroups(sql).map((g) => [g.id, g]))
  const labels = new Map<string, Issue.Label>(listLabels(sql).map((l) => [l.id, l]))

  // Enforce exclusive label groups (last-wins in order of targetLabelIDs)
  const deduped: Array<string> = []
  const seenExclusiveGroup = new Map<string, number>()
  for (const id of targetLabelIDs) {
    const lbl = labels.get(id)
    if (!lbl) continue
    if (lbl.groupID) {
      const grp = groups.get(lbl.groupID)
      if (grp?.exclusive) {
        const prevIdx = seenExclusiveGroup.get(grp.id)
        if (prevIdx !== undefined) {
          deduped[prevIdx] = id
          continue
        }
        seenExclusiveGroup.set(grp.id, deduped.length)
      }
    }
    if (!deduped.includes(id)) deduped.push(id)
  }

  sql.exec(`DELETE FROM issue_label_link WHERE issue_id = ?`, issueID)
  for (const labelID of deduped) {
    sql.exec(`INSERT OR IGNORE INTO issue_label_link (issue_id, label_id) VALUES (?, ?)`, issueID, labelID)
  }
}

export function getIssue(sql: SocialEngine.SqlStorageAdapter, idOrKey: string): Issue.Info | undefined {
  const trimmed = idOrKey.trim()
  if (!trimmed) return undefined
  const key = trimmed.toUpperCase()
  const row =
    sql.exec<IssueRow>(`SELECT * FROM issue WHERE id = ?`, trimmed).toArray()[0] ??
    sql.exec<IssueRow>(`SELECT * FROM issue WHERE key = ?`, key).toArray()[0] ??
    sql
      .exec<IssueRow>(`SELECT * FROM issue WHERE id = (SELECT issue_id FROM issue_key_alias WHERE key = ?)`, key)
      .toArray()[0]
  if (!row) return undefined
  return rowToIssue(row, loadIssueLabels(sql, row.id))
}

export function listComments(sql: SocialEngine.SqlStorageAdapter, issueID: string): ReadonlyArray<Issue.Comment> {
  return sql
    .exec<CommentRow>(
      `SELECT id, issue_id, author_id, author_role, author_name, body, created_at, updated_at
       FROM issue_comment
       WHERE issue_id = ? AND deleted_at IS NULL
       ORDER BY created_at ASC, id ASC`,
      issueID,
    )
    .toArray()
    .map(
      (r) =>
        new Issue.Comment({
          id: Issue.CommentID.make(r.id),
          issueID: Issue.ID.make(r.issue_id),
          authorID: r.author_id,
          authorRole: r.author_role === "agent" ? "agent" : "user",
          authorName: r.author_name ?? undefined,
          body: r.body,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }),
    )
}

export function getIssueDetail(sql: SocialEngine.SqlStorageAdapter, idOrKey: string): IssueDetail | undefined {
  const issue = getIssue(sql, idOrKey)
  if (!issue) return undefined
  const subRows = sql
    .exec<IssueRow>(
      `SELECT * FROM issue WHERE parent_issue_id = ? AND archived_at IS NULL ORDER BY sort_order ASC, id ASC`,
      issue.id,
    )
    .toArray()
  const labelMap = loadLabelMap(
    sql,
    subRows.map((r) => r.id),
  )
  const subIssues = subRows.map((r) => rowToIssue(r, labelMap.get(r.id) ?? []))
  const comments = listComments(sql, issue.id)
  return { issue, subIssues, comments }
}

export function listIssues(
  sql: SocialEngine.SqlStorageAdapter,
  query: {
    readonly projectID?: string | "none" | "all"
    readonly statuses?: ReadonlyArray<Issue.Status>
    readonly priorities?: ReadonlyArray<Issue.Priority>
    readonly assigneeID?: string | "unassigned"
    readonly labelIDs?: ReadonlyArray<string>
    readonly parentIssueID?: string
    readonly q?: string
    readonly includeCanceled?: boolean
    readonly includeArchived?: boolean
    readonly sinceSeq?: number
    readonly limit?: number
  } = {},
): IssueListResult {
  const headSeq = getHeadSeq(sql)
  const labels = listLabels(sql)
  const labelGroups = listLabelGroups(sql)

  // When fetching deltas (`sinceSeq`), return all modified rows + tombstones unfiltered so clients reconcile cleanly
  if (query.sinceSeq !== undefined) {
    const deltaRows = sql
      .exec<IssueRow>(`SELECT * FROM issue WHERE sync_seq > ? ORDER BY sort_order ASC, id ASC`, query.sinceSeq)
      .toArray()
    const labelMap = loadLabelMap(
      sql,
      deltaRows.map((r) => r.id),
    )
    const issues = deltaRows.map((r) => rowToIssue(r, labelMap.get(r.id) ?? []))
    const deletedIDs = sql
      .exec<{ readonly issue_id: string }>(`SELECT issue_id FROM issue_tombstone WHERE sync_seq > ?`, query.sinceSeq)
      .toArray()
      .map((r) => r.issue_id)
    return { headSeq, issues, deletedIDs, labels, labelGroups, totalCount: issues.length }
  }

  const conditions: Array<string> = []
  const params: Array<unknown> = []

  if (!query.includeArchived) {
    conditions.push(`archived_at IS NULL`)
  }
  if (query.projectID && query.projectID !== "all") {
    if (query.projectID === "none") {
      conditions.push(`project_id IS NULL`)
    } else {
      conditions.push(`project_id = ?`)
      params.push(query.projectID)
    }
  }
  if (query.statuses && query.statuses.length > 0) {
    conditions.push(`status IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(query.statuses))
  } else if (!query.includeCanceled) {
    conditions.push(`status != 'canceled'`)
  }
  if (query.priorities && query.priorities.length > 0) {
    conditions.push(`priority IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(query.priorities))
  }
  if (query.assigneeID) {
    if (query.assigneeID === "unassigned") {
      conditions.push(`assignee_id IS NULL`)
    } else {
      conditions.push(`assignee_id = ?`)
      params.push(query.assigneeID)
    }
  }
  if (query.labelIDs && query.labelIDs.length > 0) {
    const labelsByGroup = new Map<string, Array<string>>()
    for (const l of labels) {
      if (!l.groupID) continue
      const list = labelsByGroup.get(l.groupID)
      if (list) list.push(l.id)
      else labelsByGroup.set(l.groupID, [l.id])
    }
    for (const req of query.labelIDs) {
      const candidateIDs = labelsByGroup.get(req) ?? [req]
      conditions.push(
        `EXISTS (SELECT 1 FROM issue_label_link WHERE issue_id = issue.id AND label_id IN (SELECT value FROM json_each(?)))`,
      )
      params.push(JSON.stringify(candidateIDs))
    }
  }
  if (query.parentIssueID) {
    const parent = getIssue(sql, query.parentIssueID)
    const parentID = parent?.id ?? query.parentIssueID
    conditions.push(`parent_issue_id = ?`)
    params.push(parentID)
  }
  const needle = query.q?.trim().toLowerCase()
  if (needle && needle.length > 0) {
    conditions.push(`(instr(lower(key), ?) > 0 OR instr(lower(title), ?) > 0 OR instr(lower(description), ?) > 0)`)
    params.push(needle, needle, needle)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  const totalCount =
    sql.exec<{ readonly cnt: number }>(`SELECT COUNT(*) AS cnt FROM issue ${whereClause}`, ...params).toArray()[0]
      ?.cnt ?? 0
  const limit = query.limit && query.limit > 0 ? Math.min(query.limit, MAX_LIST_LIMIT) : DEFAULT_LIST_LIMIT
  const rows = sql
    .exec<IssueRow>(`SELECT * FROM issue ${whereClause} ORDER BY sort_order ASC, id ASC LIMIT ?`, ...params, limit)
    .toArray()
  const labelMap = loadLabelMap(
    sql,
    rows.map((r) => r.id),
  )
  const issues = rows.map((r) => rowToIssue(r, labelMap.get(r.id) ?? []))
  return { headSeq, issues, labels, labelGroups, totalCount }
}

function wouldCreateParentCycle(
  sql: SocialEngine.SqlStorageAdapter,
  issueID: string,
  candidateParentID: string,
): boolean {
  if (issueID === candidateParentID) return true
  let cursor: string | undefined = candidateParentID
  const visited = new Set<string>([issueID])
  while (cursor) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    const rows: ReadonlyArray<{ readonly parent_issue_id: string | null }> = sql
      .exec<{
        readonly parent_issue_id: string | null
      }>(`SELECT parent_issue_id FROM issue WHERE id = ? LIMIT 1`, cursor)
      .toArray()
    cursor = rows[0]?.parent_issue_id ?? undefined
  }
  return false
}

function defaultPrependSortOrder(sql: SocialEngine.SqlStorageAdapter): string {
  const first = sql
    .exec<{ readonly sort_order: string }>(`SELECT sort_order FROM issue ORDER BY sort_order ASC, id ASC LIMIT 1`)
    .toArray()[0]
  return FractionalIndex.generateKeyBetween(null, first?.sort_order ?? null)
}

export function createIssue(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID?: string | null
    readonly keyPrefix?: string
    readonly title: string
    readonly description?: string
    readonly status?: Issue.Status
    readonly priority?: Issue.Priority
    readonly assigneeID?: string | null
    readonly labelIDs?: ReadonlyArray<string>
    readonly parentIssueID?: string | null
    readonly linkedThreadID?: string | null
    readonly branch?: string | null
    readonly prURL?: string | null
    readonly touchedScopes?: ReadonlyArray<string>
    readonly sortOrder?: string
    /** Key and page of the same issue in Linear, for issues that come from there. */
    readonly key?: string
    readonly linearURL?: string
    readonly createdAt?: number
    readonly archivedAt?: number
    readonly now?: number
  },
): IssueWriteResult {
  const title = input.title.trim()
  if (!title) return { ok: false, status: 400, message: "Issue title cannot be empty." }

  let resolvedParentID: string | null = null
  if (input.parentIssueID) {
    const parent = getIssue(sql, input.parentIssueID)
    if (!parent) return { ok: false, status: 404, message: `Parent issue "${input.parentIssueID}" not found.` }
    resolvedParentID = parent.id
  }

  let resolvedLabelIDs: ReadonlyArray<string> = []
  if (input.labelIDs && input.labelIDs.length > 0) {
    const res = resolveLabelRefs(sql, input.labelIDs)
    if (!res.ok) return { ok: false, status: 400, message: res.message }
    resolvedLabelIDs = res.ids
  }

  const now = input.now ?? Date.now()
  const id = Issue.ID.create()
  const status: Issue.Status = input.status ?? "queued"
  const priority: Issue.Priority = input.priority ?? 0
  const description = input.description ?? ""
  const scopes = input.touchedScopes ?? []

  return withTransaction(sql, () => {
    const key = input.key ?? allocateKey(sql, input.keyPrefix ?? (input.projectID ? "PRJ" : "BWF"))
    const sortOrder = input.sortOrder ?? defaultPrependSortOrder(sql)
    const syncSeq = nextSyncSeq(sql)

    sql.exec(
      `INSERT INTO issue (
        id, project_id, key, title, description, status, priority, assignee_id,
        parent_issue_id, linked_thread_id, branch, pr_url, linear_url, touched_scopes,
        sort_order, version, sync_seq, archived_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      id,
      input.projectID ?? null,
      key,
      title,
      description,
      status,
      priority,
      input.assigneeID ?? null,
      resolvedParentID,
      input.linkedThreadID ?? null,
      input.branch ?? null,
      input.prURL ?? null,
      input.linearURL ?? null,
      JSON.stringify(scopes),
      sortOrder,
      syncSeq,
      input.archivedAt ?? null,
      input.createdAt ?? now,
      now,
    )

    if (resolvedLabelIDs.length > 0) {
      setIssueLabelsAtomic(sql, id, resolvedLabelIDs)
    }

    return { ok: true, action: "created", issue: requireIssue(sql, id) }
  })
}

export function updateIssue(
  sql: SocialEngine.SqlStorageAdapter,
  idOrKey: string,
  input: {
    readonly expectedVersion?: number
    readonly projectID?: string | null
    readonly title?: string
    readonly description?: string
    readonly status?: Issue.Status
    readonly priority?: Issue.Priority
    readonly assigneeID?: string | null
    readonly labelIDs?: ReadonlyArray<string>
    readonly addLabelIDs?: ReadonlyArray<string>
    readonly removeLabelIDs?: ReadonlyArray<string>
    readonly parentIssueID?: string | null
    readonly linkedThreadID?: string | null
    readonly branch?: string | null
    readonly prURL?: string | null
    readonly touchedScopes?: ReadonlyArray<string>
    readonly sortOrder?: string
    readonly archivedAt?: number | null
    readonly now?: number
  },
): IssueWriteResult {
  const existing = getIssue(sql, idOrKey)
  if (!existing) return { ok: false, status: 404, message: `Issue "${idOrKey}" not found.` }

  const fieldVersions = readFieldVersions(sql, existing.id)
  if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
    const conflictField =
      input.expectedVersion > existing.version
        ? "version"
        : findConflictingIssueField(input, existing, fieldVersions, input.expectedVersion)
    if (conflictField !== undefined) {
      return {
        ok: false,
        status: 409,
        conflict: {
          error: "version_conflict",
          message: `Issue ${existing.key} field "${conflictField}" was modified (expected version ${input.expectedVersion}, current version ${existing.version}). Review \`latest\` and retry with expectedVersion=${existing.version}.`,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          conflictField,
          latest: existing,
        },
      }
    }
  }

  if (input.labelIDs !== undefined && (input.addLabelIDs !== undefined || input.removeLabelIDs !== undefined)) {
    return { ok: false, status: 400, message: "Cannot combine `labelIDs` with `addLabelIDs` or `removeLabelIDs`." }
  }

  const nextTitle = input.title !== undefined ? input.title.trim() : existing.title
  if (!nextTitle) return { ok: false, status: 400, message: "Issue title cannot be empty." }

  let nextParentID: string | null = existing.parentIssueID ?? null
  if (input.parentIssueID !== undefined) {
    if (input.parentIssueID === null) {
      nextParentID = null
    } else {
      const parent = getIssue(sql, input.parentIssueID)
      if (!parent) return { ok: false, status: 404, message: `Parent issue "${input.parentIssueID}" not found.` }
      if (wouldCreateParentCycle(sql, existing.id, parent.id)) {
        return { ok: false, status: 400, message: "Cannot set parentIssueID: would create a parent-child cycle." }
      }
      nextParentID = parent.id
    }
  }

  let nextLabelIDs: ReadonlyArray<string> | undefined
  if (input.labelIDs !== undefined) {
    const res = resolveLabelRefs(sql, input.labelIDs)
    if (!res.ok) return { ok: false, status: 400, message: res.message }
    nextLabelIDs = res.ids
  } else if (input.addLabelIDs !== undefined || input.removeLabelIDs !== undefined) {
    const addRes = resolveLabelRefs(sql, input.addLabelIDs ?? [])
    if (!addRes.ok) return { ok: false, status: 400, message: addRes.message }
    const remRes = resolveLabelRefs(sql, input.removeLabelIDs ?? [])
    if (!remRes.ok) return { ok: false, status: 400, message: remRes.message }
    const removeSet = new Set(remRes.ids)
    nextLabelIDs = [...existing.labelIDs.filter((id) => !removeSet.has(id)), ...addRes.ids]
  }

  const now = input.now ?? Date.now()
  const nextVersion = existing.version + 1
  const syncSeq = nextSyncSeq(sql)
  const nextProjectID = input.projectID === undefined ? (existing.projectID ?? null) : input.projectID
  const nextDesc = input.description ?? existing.description
  const nextStatus = input.status ?? existing.status
  const nextPriority = input.priority ?? existing.priority
  const nextAssignee = input.assigneeID === undefined ? (existing.assigneeID ?? null) : input.assigneeID
  const nextThread = input.linkedThreadID === undefined ? (existing.linkedThreadID ?? null) : input.linkedThreadID
  const nextBranch = input.branch === undefined ? (existing.branch ?? null) : input.branch
  const nextPr = input.prURL === undefined ? (existing.prURL ?? null) : input.prURL
  const nextScopes = input.touchedScopes ?? existing.touchedScopes
  const nextSort = input.sortOrder ?? existing.sortOrder
  const nextArchived = input.archivedAt === undefined ? (existing.archivedAt ?? null) : input.archivedAt

  const nextFieldVersions = new Map(fieldVersions)
  if (input.title !== undefined && nextTitle !== existing.title) nextFieldVersions.set("title", nextVersion)
  if (input.description !== undefined && nextDesc !== existing.description) {
    nextFieldVersions.set("description", nextVersion)
  }
  if (input.status !== undefined && nextStatus !== existing.status) nextFieldVersions.set("status", nextVersion)
  if (input.priority !== undefined && nextPriority !== existing.priority) nextFieldVersions.set("priority", nextVersion)
  if (input.assigneeID !== undefined && nextAssignee !== (existing.assigneeID ?? null)) {
    nextFieldVersions.set("assigneeID", nextVersion)
  }
  if (input.projectID !== undefined && nextProjectID !== (existing.projectID ?? null)) {
    nextFieldVersions.set("projectID", nextVersion)
  }
  if (input.sortOrder !== undefined && nextSort !== existing.sortOrder) nextFieldVersions.set("sortOrder", nextVersion)
  if (nextLabelIDs !== undefined) nextFieldVersions.set("labels", nextVersion)
  if (input.parentIssueID !== undefined && nextParentID !== (existing.parentIssueID ?? null)) {
    nextFieldVersions.set("parentIssueID", nextVersion)
  }
  if (input.archivedAt !== undefined && nextArchived !== (existing.archivedAt ?? null)) {
    nextFieldVersions.set("archivedAt", nextVersion)
  }

  sql.exec(
    `UPDATE issue
     SET project_id = ?, title = ?, description = ?, status = ?, priority = ?, assignee_id = ?,
         parent_issue_id = ?, linked_thread_id = ?, branch = ?, pr_url = ?, touched_scopes = ?,
         sort_order = ?, version = ?, sync_seq = ?, archived_at = ?, updated_at = ?, field_versions = ?
     WHERE id = ?`,
    nextProjectID,
    nextTitle,
    nextDesc,
    nextStatus,
    nextPriority,
    nextAssignee,
    nextParentID,
    nextThread,
    nextBranch,
    nextPr,
    JSON.stringify(nextScopes),
    nextSort,
    nextVersion,
    syncSeq,
    nextArchived,
    now,
    JSON.stringify(Object.fromEntries(nextFieldVersions)),
    existing.id,
  )

  if (nextLabelIDs !== undefined) {
    setIssueLabelsAtomic(sql, existing.id, nextLabelIDs)
  }

  return { ok: true, action: "updated", issue: requireIssue(sql, existing.id) }
}

class BatchAbort extends Error {
  readonly result:
    | { readonly ok: false; readonly status: 400 | 404; readonly message: string }
    | { readonly ok: false; readonly status: 409; readonly conflict: IssueConflict }

  constructor(
    result:
      | { readonly ok: false; readonly status: 400 | 404; readonly message: string }
      | { readonly ok: false; readonly status: 409; readonly conflict: IssueConflict },
  ) {
    super("batch_abort")
    this.result = result
  }
}

export function batchUpdateIssues(
  sql: SocialEngine.SqlStorageAdapter,
  items: ReadonlyArray<Issue.BatchItem>,
  now: number = Date.now(),
):
  | { readonly ok: true; readonly issues: ReadonlyArray<Issue.Info>; readonly syncSeq: number }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string }
  | { readonly ok: false; readonly status: 409; readonly conflict: IssueConflict } {
  try {
    return withTransaction(sql, () => {
      // Pre-validate all versions & targets before mutating so batch is all-or-nothing
      for (const item of items) {
        const existing = getIssue(sql, item.id)
        if (!existing) throw new BatchAbort({ ok: false, status: 404, message: `Issue "${item.id}" not found.` })
        if (item.expectedVersion !== undefined && existing.version !== item.expectedVersion) {
          throw new BatchAbort({
            ok: false,
            status: 409,
            conflict: {
              error: "version_conflict",
              message: `Issue ${existing.key} was modified (expected version ${item.expectedVersion}, current version ${existing.version}).`,
              expectedVersion: item.expectedVersion,
              currentVersion: existing.version,
              latest: existing,
            },
          })
        }
      }

      const updated: Array<Issue.Info> = []
      for (const item of items) {
        const res = updateIssue(sql, item.id, { ...item, now })
        if (!res.ok) throw new BatchAbort(res)
        updated.push(res.issue)
      }
      return { ok: true, issues: updated, syncSeq: getHeadSeq(sql) }
    })
  } catch (error) {
    if (error instanceof BatchAbort) return error.result
    throw error
  }
}

export function deleteIssue(
  sql: SocialEngine.SqlStorageAdapter,
  idOrKey: string,
  options: {
    readonly mode?: "cancel" | "archive" | "delete"
    readonly expectedVersion?: number
    readonly now?: number
  } = {},
):
  | {
      readonly ok: true
      readonly id: string
      readonly key: string
      readonly mode: string
      readonly syncSeq: number
      readonly issue?: Issue.Info
    }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string }
  | { readonly ok: false; readonly status: 409; readonly conflict: IssueConflict } {
  const mode = options.mode ?? "cancel"
  const now = options.now ?? Date.now()
  if (mode === "cancel") {
    const res = updateIssue(sql, idOrKey, { status: "canceled", expectedVersion: options.expectedVersion, now })
    if (!res.ok) return res
    return { ok: true, id: res.issue.id, key: res.issue.key, mode, syncSeq: res.issue.syncSeq, issue: res.issue }
  }
  if (mode === "archive") {
    const res = updateIssue(sql, idOrKey, { archivedAt: now, expectedVersion: options.expectedVersion, now })
    if (!res.ok) return res
    return { ok: true, id: res.issue.id, key: res.issue.key, mode, syncSeq: res.issue.syncSeq, issue: res.issue }
  }
  const existing = getIssue(sql, idOrKey)
  if (!existing) return { ok: false, status: 404, message: `Issue "${idOrKey}" not found.` }
  if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
    return {
      ok: false,
      status: 409,
      conflict: {
        error: "version_conflict",
        message: `Issue ${existing.key} was modified (expected version ${options.expectedVersion}, current version ${existing.version}).`,
        expectedVersion: options.expectedVersion,
        currentVersion: existing.version,
        latest: existing,
      },
    }
  }
  return withTransaction(sql, () => {
    const syncSeq = nextSyncSeq(sql)
    sql.exec(`UPDATE issue SET parent_issue_id = NULL WHERE parent_issue_id = ?`, existing.id)
    sql.exec(`DELETE FROM issue_label_link WHERE issue_id = ?`, existing.id)
    sql.exec(`DELETE FROM issue_comment WHERE issue_id = ?`, existing.id)
    sql.exec(`DELETE FROM issue_key_alias WHERE issue_id = ?`, existing.id)
    sql.exec(`DELETE FROM issue WHERE id = ?`, existing.id)
    sql.exec(
      `INSERT OR REPLACE INTO issue_tombstone (issue_id, sync_seq, deleted_at) VALUES (?, ?, ?)`,
      existing.id,
      syncSeq,
      now,
    )
    return { ok: true, id: existing.id, key: existing.key, mode: "delete", syncSeq }
  })
}

/** Gives an issue the key it has in Linear. Its old key keeps leading to it. An issue in the way gets a new key. */
export function setLinearKey(
  sql: SocialEngine.SqlStorageAdapter,
  issueID: string,
  input: { readonly key: string; readonly linearURL: string },
): void {
  withTransaction(sql, () => {
    const existing = getIssue(sql, issueID)
    if (!existing) return
    releaseKey(sql, input.key, existing.id)
    if (existing.key === input.key && existing.linearURL === input.linearURL) return
    if (existing.key !== input.key) {
      sql.exec(`INSERT OR REPLACE INTO issue_key_alias (key, issue_id) VALUES (?, ?)`, existing.key, existing.id)
    }
    sql.exec(
      `UPDATE issue SET key = ?, linear_url = ?, version = version + 1, sync_seq = ? WHERE id = ?`,
      input.key,
      input.linearURL,
      nextSyncSeq(sql),
      existing.id,
    )
  })
}

export function releaseKey(sql: SocialEngine.SqlStorageAdapter, key: string, exceptID?: string): void {
  sql.exec(`DELETE FROM issue_key_alias WHERE key = ?`, key)
  const holder = sql.exec<{ readonly id: string }>(`SELECT id FROM issue WHERE key = ?`, key).toArray()[0]
  if (!holder || holder.id === exceptID) return
  sql.exec(
    `UPDATE issue SET key = ?, version = version + 1, sync_seq = ? WHERE id = ?`,
    allocateKey(sql, key.slice(0, key.lastIndexOf("-"))),
    nextSyncSeq(sql),
    holder.id,
  )
}

/** Makes new keys with this prefix start after `last`. */
export function reserveKeys(sql: SocialEngine.SqlStorageAdapter, prefix: string, last: number): void {
  sql.exec(
    `INSERT INTO issue_counter (prefix, next_seq) VALUES (?, ?)
     ON CONFLICT(prefix) DO UPDATE SET next_seq = max(next_seq, excluded.next_seq)`,
    deriveKeyPrefix(prefix),
    last,
  )
}

/**
 * Permanently deletes all archived issues, renumbers remaining active issues with `prefix`
 * sequentially from 1, and resets the prefix counter to match.
 */
export function purgeArchivedAndResetKeys(
  sql: SocialEngine.SqlStorageAdapter,
  prefix: string,
  now = Date.now(),
): {
  readonly ok: true
  readonly purgedCount: number
  readonly renumberedCount: number
  readonly nextSeq: number
  readonly syncSeq: number
} {
  const norm = deriveKeyPrefix(prefix)
  return withTransaction(sql, () => {
    const syncSeq = nextSyncSeq(sql)
    const archived = sql.exec<{ readonly id: string }>(`SELECT id FROM issue WHERE archived_at IS NOT NULL`).toArray()
    const archivedIDs = archived.map((row) => row.id)

    if (archivedIDs.length > 0) {
      const encoded = JSON.stringify(archivedIDs)
      sql.exec(
        `UPDATE issue SET parent_issue_id = NULL WHERE parent_issue_id IN (SELECT value FROM json_each(?))`,
        encoded,
      )
      sql.exec(`DELETE FROM issue_label_link WHERE issue_id IN (SELECT value FROM json_each(?))`, encoded)
      sql.exec(`DELETE FROM issue_comment WHERE issue_id IN (SELECT value FROM json_each(?))`, encoded)
      sql.exec(`DELETE FROM issue_key_alias WHERE issue_id IN (SELECT value FROM json_each(?))`, encoded)
      sql.exec(`DELETE FROM issue WHERE id IN (SELECT value FROM json_each(?))`, encoded)
      for (const id of archivedIDs) {
        sql.exec(
          `INSERT OR REPLACE INTO issue_tombstone (issue_id, sync_seq, deleted_at) VALUES (?, ?, ?)`,
          id,
          syncSeq,
          now,
        )
      }
    }

    sql.exec(`DELETE FROM issue_key_alias WHERE key LIKE ?`, `${norm}-%`)

    const active = sql
      .exec<{ readonly id: string; readonly key: string }>(
        `SELECT id, key FROM issue WHERE archived_at IS NULL AND key LIKE ? ORDER BY created_at ASC, id ASC`,
        `${norm}-%`,
      )
      .toArray()

    for (const row of active) {
      sql.exec(`UPDATE issue SET key = ? WHERE id = ?`, `__rekey_${row.id}`, row.id)
    }
    for (const [index, row] of active.entries()) {
      sql.exec(
        `UPDATE issue SET key = ?, version = version + 1, sync_seq = ?, updated_at = ? WHERE id = ?`,
        `${norm}-${index + 1}`,
        syncSeq,
        now,
        row.id,
      )
    }

    sql.exec(
      `INSERT INTO issue_counter (prefix, next_seq) VALUES (?, ?)
       ON CONFLICT(prefix) DO UPDATE SET next_seq = excluded.next_seq`,
      norm,
      active.length,
    )

    return {
      ok: true,
      purgedCount: archivedIDs.length,
      renumberedCount: active.length,
      nextSeq: active.length,
      syncSeq,
    }
  })
}

export function createComment(
  sql: SocialEngine.SqlStorageAdapter,
  idOrKey: string,
  input: {
    readonly authorID: string
    readonly authorRole?: "user" | "agent"
    /** For an author who is not a member of the space. For a bot, the id of its model. */
    readonly authorName?: string
    readonly body: string
    readonly createdAt?: number
    readonly now?: number
  },
):
  | { readonly ok: true; readonly comment: Issue.Comment; readonly issue: Issue.Info; readonly syncSeq: number }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string } {
  const issue = getIssue(sql, idOrKey)
  if (!issue) return { ok: false, status: 404, message: `Issue "${idOrKey}" not found.` }
  const body = input.body.trim()
  if (!body) return { ok: false, status: 400, message: "Comment body cannot be empty." }
  const now = input.now ?? Date.now()
  const id = Issue.CommentID.create()
  const authorRole = input.authorRole ?? "user"
  return withTransaction(sql, () => {
    sql.exec(
      `INSERT INTO issue_comment (id, issue_id, author_id, author_role, author_name, body, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      issue.id,
      input.authorID,
      authorRole,
      input.authorName ?? null,
      body,
      input.createdAt ?? now,
      now,
    )
    const syncSeq = nextSyncSeq(sql)
    sql.exec(`UPDATE issue SET sync_seq = ?, updated_at = max(updated_at, ?) WHERE id = ?`, syncSeq, now, issue.id)
    return {
      ok: true,
      comment: new Issue.Comment({
        id,
        issueID: issue.id,
        authorID: input.authorID,
        authorRole,
        authorName: input.authorName,
        body,
        createdAt: input.createdAt ?? now,
        updatedAt: now,
      }),
      issue: requireIssue(sql, issue.id),
      syncSeq,
    }
  })
}

export function updateComment(
  sql: SocialEngine.SqlStorageAdapter,
  commentID: string,
  input: {
    readonly body: string
    readonly now?: number
    readonly expectedIssueID?: string
    readonly actorUserID?: string
    readonly canModerate?: boolean
  },
):
  | { readonly ok: true; readonly comment: Issue.Comment; readonly syncSeq: number }
  | { readonly ok: false; readonly status: 400 | 403 | 404; readonly message: string } {
  const existing = sql
    .exec<CommentRow>(
      `SELECT id, issue_id, author_id, author_role, author_name, body, created_at, updated_at
       FROM issue_comment WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
      commentID,
    )
    .toArray()[0]
  if (!existing || (input.expectedIssueID !== undefined && existing.issue_id !== input.expectedIssueID)) {
    return { ok: false, status: 404, message: "Comment not found." }
  }
  if (input.actorUserID !== undefined && existing.author_id !== input.actorUserID && !input.canModerate) {
    return { ok: false, status: 403, message: "You do not have permission to edit this comment." }
  }
  const body = input.body.trim()
  if (!body) return { ok: false, status: 400, message: "Comment body cannot be empty." }
  const now = input.now ?? Date.now()
  return withTransaction(sql, () => {
    sql.exec(`UPDATE issue_comment SET body = ?, updated_at = ? WHERE id = ?`, body, now, commentID)
    const syncSeq = nextSyncSeq(sql)
    sql.exec(
      `UPDATE issue SET sync_seq = ?, updated_at = max(updated_at, ?) WHERE id = ?`,
      syncSeq,
      now,
      existing.issue_id,
    )
    return {
      ok: true,
      comment: new Issue.Comment({
        id: Issue.CommentID.make(existing.id),
        issueID: Issue.ID.make(existing.issue_id),
        authorID: existing.author_id,
        authorRole: existing.author_role === "agent" ? "agent" : "user",
        authorName: existing.author_name ?? undefined,
        body,
        createdAt: existing.created_at,
        updatedAt: now,
      }),
      syncSeq,
    }
  })
}

export function deleteComment(
  sql: SocialEngine.SqlStorageAdapter,
  commentID: string,
  options?:
    | number
    | {
        readonly now?: number
        readonly expectedIssueID?: string
        readonly actorUserID?: string
        readonly canModerate?: boolean
      },
): DeleteCommentResult {
  const opts = typeof options === "number" ? { now: options } : (options ?? {})
  const now = opts.now ?? Date.now()
  const existing = sql
    .exec<{
      readonly issue_id: string
      readonly author_id: string
    }>(`SELECT issue_id, author_id FROM issue_comment WHERE id = ? AND deleted_at IS NULL LIMIT 1`, commentID)
    .toArray()[0]
  if (!existing || (opts.expectedIssueID !== undefined && existing.issue_id !== opts.expectedIssueID)) {
    return { deleted: false, syncSeq: getHeadSeq(sql) }
  }
  if (opts.actorUserID !== undefined && existing.author_id !== opts.actorUserID && !opts.canModerate) {
    return { deleted: false, forbidden: true, syncSeq: getHeadSeq(sql) }
  }
  return withTransaction(sql, () => {
    sql.exec(`UPDATE issue_comment SET deleted_at = ?, updated_at = ? WHERE id = ?`, now, now, commentID)
    const syncSeq = nextSyncSeq(sql)
    sql.exec(
      `UPDATE issue SET sync_seq = ?, updated_at = max(updated_at, ?) WHERE id = ?`,
      syncSeq,
      now,
      existing.issue_id,
    )
    return { deleted: true, issueID: existing.issue_id, syncSeq }
  })
}

export function getProjectIssueStats(sql: SocialEngine.SqlStorageAdapter): ReadonlyArray<Issue.ProjectStats> {
  interface StatRow extends Record<string, unknown> {
    readonly project_id: string
    readonly status: string
    readonly cnt: number
  }
  const rows = sql
    .exec<StatRow>(
      `SELECT project_id, status, COUNT(*) AS cnt
       FROM issue
       WHERE project_id IS NOT NULL AND status != 'canceled' AND archived_at IS NULL
       GROUP BY project_id, status`,
    )
    .toArray()
  const byProject = new Map<
    string,
    { total: number; done: number; working: number; needsYou: number; blocked: number; queued: number }
  >()
  for (const r of rows) {
    const entry = byProject.get(r.project_id) ?? { total: 0, done: 0, working: 0, needsYou: 0, blocked: 0, queued: 0 }
    entry.total += r.cnt
    if (r.status === "done") entry.done += r.cnt
    else if (r.status === "working") entry.working += r.cnt
    else if (r.status === "needs_you") entry.needsYou += r.cnt
    else if (r.status === "blocked") entry.blocked += r.cnt
    else if (r.status === "queued") entry.queued += r.cnt
    byProject.set(r.project_id, entry)
  }
  return Array.from(byProject.entries()).map(
    ([projectID, s]) =>
      new Issue.ProjectStats({
        projectID,
        total: s.total,
        done: s.done,
        working: s.working,
        needsYou: s.needsYou,
        blocked: s.blocked,
        queued: s.queued,
      }),
  )
}

export function unassignProjectIssues(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  now: number = Date.now(),
): UnassignProjectIssuesResult {
  const rows = sql.exec<{ readonly id: string }>(`SELECT id FROM issue WHERE project_id = ?`, projectID).toArray()
  if (rows.length === 0) return { unassignedCount: 0, syncSeq: getHeadSeq(sql) }
  const syncSeq = nextSyncSeq(sql)
  sql.exec(
    `UPDATE issue SET project_id = NULL, version = version + 1, sync_seq = ?, updated_at = ? WHERE project_id = ?`,
    syncSeq,
    now,
    projectID,
  )
  return { unassignedCount: rows.length, syncSeq }
}

function normalizeScope(scope: string): string {
  return scope
    .trim()
    .replaceAll(/^\/+|\/+$/gu, "")
    .toLowerCase()
}

function scopesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

export function findOverlappingIssues(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly touchedScopes: ReadonlyArray<string>
    readonly projectID?: string
    readonly excludeIssueID?: string
  },
): ReadonlyArray<{ readonly issue: Issue.Info; readonly overlappingScopes: ReadonlyArray<string> }> {
  const requested = input.touchedScopes.map(normalizeScope).filter((s) => s.length > 0)
  if (requested.length === 0) return []
  const excluded = input.excludeIssueID ? (getIssue(sql, input.excludeIssueID)?.id ?? input.excludeIssueID) : undefined
  const active = listIssues(sql, {
    projectID: input.projectID ?? "all",
    statuses: ["working", "needs_you", "queued", "blocked"],
  }).issues.filter((i) => i.id !== excluded)

  return active.flatMap((issue) => {
    const overlapping = issue.touchedScopes.filter((scope) => {
      const a = normalizeScope(scope)
      return requested.some((b) => scopesOverlap(a, b))
    })
    return overlapping.length > 0 ? [{ issue, overlappingScopes: overlapping }] : []
  })
}

export function syncIssuePullRequest(
  sql: SocialEngine.SqlStorageAdapter,
  input: {
    readonly projectID: string
    readonly branch: string
    readonly prURL: string
    readonly prState: "open" | "draft" | "merged" | "closed"
    readonly now?: number
  },
): Issue.Info | undefined {
  const row = sql
    .exec<IssueRow>(
      `SELECT * FROM issue WHERE project_id = ? AND branch = ? ORDER BY updated_at DESC LIMIT 1`,
      input.projectID,
      input.branch,
    )
    .toArray()[0]
  if (!row) return undefined
  const current = rowToIssue(row, loadIssueLabels(sql, row.id))
  const nextStatus: Issue.Status =
    input.prState === "merged"
      ? "done"
      : input.prState === "open" && current.status === "working"
        ? "needs_you"
        : current.status
  const res = updateIssue(sql, current.id, {
    prURL: input.prURL,
    status: nextStatus,
    now: input.now,
  })
  return res.ok ? res.issue : undefined
}

function readFieldVersions(sql: SocialEngine.SqlStorageAdapter, issueID: string): Map<string, number> {
  const row = sql
    .exec<{ readonly field_versions: string | null }>(`SELECT field_versions FROM issue WHERE id = ? LIMIT 1`, issueID)
    .toArray()[0]
  if (!row?.field_versions) return new Map()
  const decoded = decodeFieldVersions(row.field_versions)
  if (Option.isNone(decoded)) return new Map()
  return new Map(Object.entries(decoded.value).filter(([, value]) => Number.isSafeInteger(value)))
}

function findConflictingIssueField(
  input: {
    readonly projectID?: string | null
    readonly title?: string
    readonly description?: string
    readonly status?: Issue.Status
    readonly priority?: Issue.Priority
    readonly assigneeID?: string | null
    readonly labelIDs?: ReadonlyArray<string>
    readonly addLabelIDs?: ReadonlyArray<string>
    readonly removeLabelIDs?: ReadonlyArray<string>
    readonly parentIssueID?: string | null
    readonly sortOrder?: string
    readonly archivedAt?: number | null
  },
  existing: Issue.Info,
  fieldVersions: ReadonlyMap<string, number>,
  expectedVersion: number,
): string | undefined {
  const touched: Array<string> = []
  if (input.title !== undefined && input.title.trim() !== existing.title) touched.push("title")
  if (input.description !== undefined && input.description !== existing.description) touched.push("description")
  if (input.status !== undefined && input.status !== existing.status) touched.push("status")
  if (input.priority !== undefined && input.priority !== existing.priority) touched.push("priority")
  if (input.assigneeID !== undefined && input.assigneeID !== (existing.assigneeID ?? null)) touched.push("assigneeID")
  if (input.projectID !== undefined && input.projectID !== (existing.projectID ?? null)) touched.push("projectID")
  if (input.sortOrder !== undefined && input.sortOrder !== existing.sortOrder) touched.push("sortOrder")
  if (input.labelIDs !== undefined || input.addLabelIDs !== undefined || input.removeLabelIDs !== undefined) {
    touched.push("labels")
  }
  if (input.parentIssueID !== undefined && input.parentIssueID !== (existing.parentIssueID ?? null)) {
    touched.push("parentIssueID")
  }
  if (input.archivedAt !== undefined && input.archivedAt !== (existing.archivedAt ?? null)) touched.push("archivedAt")

  // If the issue predates field_versions tracking (empty map while version > expectedVersion),
  // fall back conservatively to rejecting the stale edit.
  if (fieldVersions.size === 0 && touched.length > 0) return touched[0]
  for (const field of touched) {
    if ((fieldVersions.get(field) ?? 1) > expectedVersion) return field
  }
  return undefined
}
