export * as SearchEngine from "./engine.js"

import { Option, Schema } from "effect"
import { SocialEngine } from "../social/engine.js"

export type SearchKind =
  | "channel"
  | "project"
  | "issue"
  | "change"
  | "card"
  | "decision"
  | "document"
  | "memory"
  | "file"
  | "commit"
  | "member"
  | "attention"
  | "message"
  | "room_message"
  | "issue_comment"
  | "media"
  | "thread"

export const ALL_SEARCH_KINDS: ReadonlyArray<SearchKind> = [
  "channel",
  "project",
  "issue",
  "change",
  "card",
  "decision",
  "document",
  "memory",
  "file",
  "commit",
  "member",
  "attention",
  "thread",
  "message",
  "room_message",
  "issue_comment",
  "media",
]

const SEARCH_KIND_SET: ReadonlySet<string> = new Set(ALL_SEARCH_KINDS)

function isSearchKind(value: string): value is SearchKind {
  return SEARCH_KIND_SET.has(value)
}

export interface SearchHit {
  readonly id: string
  readonly kind: SearchKind
  readonly scopeID: string
  readonly title: string
  readonly snippet: string
  readonly authorName: string
  readonly updatedAt: number
  readonly score: number
  readonly spaceID?: string
  readonly extra?: Readonly<Record<string, string>>
}

export interface SearchQueryInput {
  readonly query: string
  readonly kinds?: ReadonlyArray<SearchKind>
  readonly scopeID?: string
  readonly author?: string
  readonly after?: number
  readonly before?: number
  readonly limit?: number
  readonly offset?: number
  readonly searchID?: string
  readonly now?: number
}

export interface SearchResponse {
  readonly searchID: string
  readonly query: string
  readonly total: number
  readonly offset: number
  readonly limit: number
  readonly hasMore: boolean
  readonly tookMs: number
  readonly hits: ReadonlyArray<SearchHit>
}

export interface CanonicalDoc {
  readonly kind: SearchKind
  readonly id: string
  readonly scopeID: string
  readonly title: string
  readonly body: string
  readonly authorName: string
  readonly updatedAt: number
  readonly extra?: Readonly<Record<string, string>>
}

export type DomainProfile = "social" | "hub"

const SCHEMA_VERSION = "3"
const SNIPPET_CHARS = 400
const MAX_INDEX_TEXT_CHARS = 32_768
const MAX_UNSPACED_RUN = 8_192
const FTS_CANDIDATE_LIMIT = 250
const TRIGRAM_CANDIDATE_LIMIT = 100
const MAX_DEEP_HYDRATIONS = 20
const DIRTY_BATCH_SIZE = 256
const CACHE_MAX_ENTRIES = 32
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_TOP_N = 1000

const KIND_WEIGHTS: Readonly<Record<SearchKind, number>> = {
  channel: 8_500,
  project: 8_500,
  issue: 8_000,
  change: 7_800,
  card: 7_600,
  decision: 7_500,
  document: 7_400,
  memory: 7_200,
  file: 7_000,
  commit: 6_900,
  member: 6_800,
  attention: 6_500,
  thread: 6_200,
  message: 5_000,
  room_message: 4_800,
  issue_comment: 4_500,
  media: 3_500,
}

interface MetaRow extends Record<string, unknown> {
  readonly row_id: number
  readonly kind: string
  readonly entity_id: string
  readonly scope_id: string
  readonly title: string
  readonly author_name: string
  readonly snippet: string
  readonly updated_at: number
  readonly body_hash: string
  readonly truncated: number
  readonly extra_json: string
}

interface DirtyRow extends Record<string, unknown> {
  readonly kind: string
  readonly entity_id: string
}

interface CachedSearch {
  readonly id: string
  readonly query: string
  readonly createdAt: number
  readonly hits: ReadonlyArray<SearchHit>
}

const searchCaches = new WeakMap<object, Map<string, CachedSearch>>()

function cacheFor(sql: SocialEngine.SqlStorageAdapter): Map<string, CachedSearch> {
  const existing = searchCaches.get(sql)
  if (existing) return existing
  const created = new Map<string, CachedSearch>()
  searchCaches.set(sql, created)
  return created
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i)
    h1 ^= ch & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch >>> 8
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
}

/**
 * Prevents FTS5 tokenizer hangs on minified JSON, base64, or massive unspaced tool stdout
 * by capping any contiguous non-whitespace run at 8 KB and total indexed text at 32 KB.
 */
export function sanitizeForIndex(text: string): string {
  if (text.length === 0) return ""
  const capped = text.length > MAX_INDEX_TEXT_CHARS ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text
  if (capped.length <= MAX_UNSPACED_RUN) return capped
  const parts: Array<string> = []
  let runStart = 0
  let runLen = 0
  let lastEmit = 0
  for (let i = 0; i < capped.length; i += 1) {
    const code = capped.charCodeAt(i)
    const isSpace = code === 32 || code === 10 || code === 13 || code === 9
    if (isSpace) {
      runLen = 0
      runStart = i + 1
      continue
    }
    runLen += 1
    if (runLen === MAX_UNSPACED_RUN) {
      parts.push(capped.slice(lastEmit, runStart + MAX_UNSPACED_RUN), " ")
      while (i + 1 < capped.length) {
        const next = capped.charCodeAt(i + 1)
        if (next === 32 || next === 10 || next === 13 || next === 9) break
        i += 1
      }
      lastEmit = i + 1
      runLen = 0
    }
  }
  if (lastEmit === 0) return capped
  if (lastEmit < capped.length) parts.push(capped.slice(lastEmit))
  return parts.join("")
}

export interface SnippetPreview {
  readonly snippet: string
  readonly truncated: boolean
}

export function previewSnippet(text: string): SnippetPreview {
  const collapsed = text.replaceAll(/\s+/g, " ").trim()
  if (collapsed.length <= SNIPPET_CHARS) {
    return { snippet: collapsed, truncated: false }
  }
  return { snippet: `${collapsed.slice(0, SNIPPET_CHARS - 1).trimEnd()}…`, truncated: true }
}

/**
 * Extracts a centered 400-char window around the first match of any query term when the
 * match lies past the stored 400-byte preview prefix.
 */
export function centeredSnippet(rawText: string, query: string): string {
  const normalized = rawText.replaceAll(/\r\n?/g, "\n").trim()
  if (normalized.length <= SNIPPET_CHARS) return normalized.replaceAll(/\s+/g, " ")
  const lower = normalized.toLowerCase()
  const terms = tokenizeQuery(query)
  let matchAt = lower.indexOf(query.trim().toLowerCase())
  if (matchAt < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term)
      if (idx >= 0 && (matchAt < 0 || idx < matchAt)) matchAt = idx
    }
  }
  if (matchAt < 0) return previewSnippet(normalized).snippet
  const half = Math.floor(SNIPPET_CHARS / 2)
  let start = Math.max(0, matchAt - half)
  if (start > 0) {
    const space = normalized.indexOf(" ", start)
    if (space > 0 && space < matchAt) start = space + 1
  }
  const end = Math.min(normalized.length, start + SNIPPET_CHARS)
  const slice = normalized.slice(start, end).replaceAll(/\s+/g, " ").trim()
  const prefix = start > 0 ? "…" : ""
  const suffix = end < normalized.length ? "…" : ""
  return `${prefix}${slice}${suffix}`
}

export function tokenizeQuery(query: string): Array<string> {
  return query
    .trim()
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((token) => token.length > 0)
    .slice(0, 12)
}

function buildFtsMatchQuery(tokens: ReadonlyArray<string>): string {
  return tokens.map((token) => `"${token.replaceAll('"', "")}"*`).join(" ")
}

function buildTrigramQuery(query: string): string | null {
  const cleaned = query.trim().replaceAll('"', "")
  if (cleaned.length < 3) return null
  return `"${cleaned.slice(0, 64)}"`
}

export function recencyBonus(now: number, updatedAt: number): number {
  const age = Math.max(0, now - updatedAt)
  const hour = 3_600_000
  if (age < hour) return 2_500
  if (age < 24 * hour) return 1_800
  if (age < 7 * 24 * hour) return 1_000
  if (age < 30 * 24 * hour) return 400
  return 0
}

export function scoreHit(input: {
  readonly kind: SearchKind
  readonly title: string
  readonly snippet: string
  readonly authorName: string
  readonly updatedAt: number
  readonly query: string
  readonly tokens: ReadonlyArray<string>
  readonly now: number
  readonly bm25Rank?: number
}): number {
  const base = KIND_WEIGHTS[input.kind] ?? 3_000
  const recency = recencyBonus(input.now, input.updatedAt)
  const qLower = input.query.trim().toLowerCase()
  const titleLower = input.title.toLowerCase()
  const snippetLower = input.snippet.toLowerCase()
  const authorLower = input.authorName.toLowerCase()

  let matchBonus = 0
  if (titleLower === qLower && qLower.length > 0) matchBonus += 5_000
  else if (titleLower.startsWith(qLower) && qLower.length > 0) matchBonus += 2_500
  else if (titleLower.includes(qLower) && qLower.length > 0) matchBonus += 1_500

  if (snippetLower.includes(qLower) && qLower.length > 0) matchBonus += 800
  if (authorLower.includes(qLower) && qLower.length > 0) matchBonus += 600

  let tokenHits = 0
  for (const token of input.tokens) {
    if (titleLower.includes(token)) tokenHits += 2
    else if (snippetLower.includes(token) || authorLower.includes(token)) tokenHits += 1
  }
  matchBonus += Math.min(tokenHits * 250, 1_500)

  if (input.bm25Rank !== undefined && Number.isFinite(input.bm25Rank)) {
    matchBonus += Math.min(Math.round(Math.max(0, -input.bm25Rank) * 200), 2_000)
  }

  return base + recency + matchBonus
}

export function compareHits(a: SearchHit, b: SearchHit): number {
  if (a.score !== b.score) return b.score - a.score
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  return a.id.localeCompare(b.id)
}

export function migrateSearchSchema(sql: SocialEngine.SqlStorageAdapter, profile: DomainProfile): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS search_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS search_meta (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      author_name TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      body_hash TEXT NOT NULL DEFAULT '',
      truncated INTEGER NOT NULL DEFAULT 0,
      extra_json TEXT NOT NULL DEFAULT '{}',
      UNIQUE(kind, entity_id)
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS search_meta_updated_idx ON search_meta (updated_at DESC, row_id DESC)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS search_meta_kind_scope_idx ON search_meta (kind, scope_id, updated_at DESC)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS search_dirty (
      kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, entity_id)
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS search_dirty_updated_idx ON search_dirty (updated_at DESC)`)

  const currentVersion = sql
    .exec<{ readonly value: string }>(`SELECT value FROM search_state WHERE key = 'schema_version' LIMIT 1`)
    .toArray()[0]?.value
  if (currentVersion !== SCHEMA_VERSION) {
    dropTriggers(sql)
    sql.exec(`DROP TABLE IF EXISTS search_fts`)
    sql.exec(`DROP TABLE IF EXISTS search_trigram`)
    sql.exec(`DELETE FROM search_meta`)
  }
  sql.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      title,
      author_name,
      body,
      content='',
      contentless_delete=1,
      prefix='2 3',
      tokenize='unicode61 remove_diacritics 2'
    )
  `)
  sql.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS search_trigram USING fts5(
      title,
      author_name,
      content='',
      contentless_delete=1,
      tokenize='trigram'
    )
  `)
  installTriggers(sql, profile)

  if (currentVersion !== SCHEMA_VERSION) {
    enqueueBackfill(sql, profile)
    sql.exec(`INSERT OR REPLACE INTO search_state (key, value) VALUES ('schema_version', ?)`, SCHEMA_VERSION)
  }
}

function tableExists(sql: SocialEngine.SqlStorageAdapter, name: string): boolean {
  return (
    sql
      .exec<{ readonly name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`, name)
      .toArray().length > 0
  )
}

// Uses ON CONFLICT and not OR REPLACE: the statement that fires a trigger overrides
// an OR clause inside it, so an upsert would fail for a row that already waits.
function installTableDirtyTriggers(
  sql: SocialEngine.SqlStorageAdapter,
  table: string,
  kind: SearchKind,
  idExpr: string,
  oldIdExpr: string,
  tsExpr: string,
  triggerSuffix?: string,
): void {
  if (!tableExists(sql, table)) return
  const prefix = `search_dirty_${triggerSuffix ?? kind}`
  sql.exec(`
    CREATE TRIGGER IF NOT EXISTS ${prefix}_ins AFTER INSERT ON ${table} BEGIN
      INSERT INTO search_dirty(kind, entity_id, updated_at) VALUES ('${kind}', ${idExpr}, ${tsExpr})
        ON CONFLICT(kind, entity_id) DO UPDATE SET updated_at = excluded.updated_at;
    END
  `)
  sql.exec(`
    CREATE TRIGGER IF NOT EXISTS ${prefix}_upd AFTER UPDATE ON ${table} BEGIN
      INSERT INTO search_dirty(kind, entity_id, updated_at) VALUES ('${kind}', ${idExpr}, ${tsExpr})
        ON CONFLICT(kind, entity_id) DO UPDATE SET updated_at = excluded.updated_at;
    END
  `)
  sql.exec(`
    CREATE TRIGGER IF NOT EXISTS ${prefix}_del AFTER DELETE ON ${table} BEGIN
      INSERT INTO search_dirty(kind, entity_id, updated_at) VALUES ('${kind}', ${oldIdExpr}, 0)
        ON CONFLICT(kind, entity_id) DO UPDATE SET updated_at = excluded.updated_at;
    END
  `)
}

function dropTriggers(sql: SocialEngine.SqlStorageAdapter): void {
  const triggers = sql
    .exec<{
      readonly name: string
    }>(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'search_dirty_*'`)
    .toArray()
  for (const { name } of triggers) sql.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`)
}

function installTriggers(sql: SocialEngine.SqlStorageAdapter, profile: DomainProfile): void {
  if (profile === "social") {
    installTableDirtyTriggers(
      sql,
      "social_message",
      "message",
      "NEW.id",
      "OLD.id",
      "COALESCE(NEW.edited_at, NEW.created_at)",
    )
    installTableDirtyTriggers(sql, "social_media", "media", "NEW.id", "OLD.id", "NEW.created_at")
    installTableDirtyTriggers(sql, "social_member", "member", "NEW.user_id", "OLD.user_id", "NEW.updated_at")
    installTableDirtyTriggers(sql, "issue", "issue", "NEW.id", "OLD.id", "NEW.updated_at")
    installTableDirtyTriggers(sql, "issue_comment", "issue_comment", "NEW.id", "OLD.id", "NEW.updated_at")
    installTableDirtyTriggers(sql, "project_room_message", "room_message", "NEW.id", "OLD.id", "NEW.updated_at")
    installTableDirtyTriggers(
      sql,
      "project_memory_file",
      "memory",
      "NEW.project_id || ':' || NEW.path",
      "OLD.project_id || ':' || OLD.path",
      "NEW.updated_at",
    )
    installTableDirtyTriggers(
      sql,
      "project_decision",
      "decision",
      "NEW.id",
      "OLD.id",
      "COALESCE(NEW.resolved_at, NEW.created_at)",
    )
    installTableDirtyTriggers(
      sql,
      "mcp_decision_queue",
      "decision",
      "NEW.id",
      "OLD.id",
      "NEW.updated_at",
      "mcp_decision",
    )
    installTableDirtyTriggers(sql, "linear_document", "document", "NEW.id", "OLD.id", "NEW.updated_at")
    installTableDirtyTriggers(sql, "project_board_card", "card", "NEW.id", "OLD.id", "NEW.updated_at")
    return
  }
  installTableDirtyTriggers(sql, "attention_item", "attention", "NEW.id", "OLD.id", "NEW.updated_at")
  installTableDirtyTriggers(sql, "hub_personal_memory", "memory", "NEW.path", "OLD.path", "NEW.updated_at")
  installTableDirtyTriggers(sql, "hub_mcp_decision_queue", "decision", "NEW.id", "OLD.id", "NEW.updated_at")
}

function enqueueBackfill(sql: SocialEngine.SqlStorageAdapter, profile: DomainProfile): void {
  if (profile === "social") {
    if (tableExists(sql, "social_message")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'message', id, COALESCE(edited_at, created_at) FROM social_message`,
      )
    }
    if (tableExists(sql, "social_media")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'media', id, created_at FROM social_media`,
      )
    }
    if (tableExists(sql, "social_member")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'member', user_id, updated_at FROM social_member`,
      )
    }
    if (tableExists(sql, "issue")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'issue', id, updated_at FROM issue WHERE archived_at IS NULL`,
      )
    }
    if (tableExists(sql, "issue_comment") && tableExists(sql, "issue")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at)
         SELECT 'issue_comment', c.id, c.updated_at
         FROM issue_comment c
         JOIN issue i ON i.id = c.issue_id
         WHERE c.deleted_at IS NULL AND i.archived_at IS NULL`,
      )
    }
    if (tableExists(sql, "project_room_message")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'room_message', id, updated_at FROM project_room_message`,
      )
    }
    if (tableExists(sql, "project_memory_file")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'memory', project_id || ':' || path, updated_at FROM project_memory_file`,
      )
    }
    if (tableExists(sql, "project_decision")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'decision', id, COALESCE(resolved_at, created_at) FROM project_decision`,
      )
    }
    if (tableExists(sql, "mcp_decision_queue")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'decision', id, updated_at FROM mcp_decision_queue`,
      )
    }
    if (tableExists(sql, "linear_document")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'document', id, updated_at FROM linear_document`,
      )
    }
    if (tableExists(sql, "project_board_card")) {
      sql.exec(
        `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'card', id, updated_at FROM project_board_card`,
      )
    }
    return
  }
  if (tableExists(sql, "attention_item")) {
    sql.exec(
      `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'attention', id, updated_at FROM attention_item WHERE hidden = 0`,
    )
  }
  if (tableExists(sql, "hub_personal_memory")) {
    sql.exec(
      `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'memory', path, updated_at FROM hub_personal_memory`,
    )
  }
  if (tableExists(sql, "hub_mcp_decision_queue")) {
    sql.exec(
      `INSERT OR IGNORE INTO search_dirty(kind, entity_id, updated_at) SELECT 'decision', id, updated_at FROM hub_mcp_decision_queue`,
    )
  }
}

function loadCanonicalDoc(
  sql: SocialEngine.SqlStorageAdapter,
  profile: DomainProfile,
  kind: SearchKind,
  entityID: string,
): CanonicalDoc | null {
  if (profile === "social") {
    if (kind === "message") {
      const row = sql
        .exec<{
          readonly id: string
          readonly channel_id: string
          readonly author_name: string
          readonly body: string
          readonly created_at: number
          readonly edited_at: number | null
        }>(
          `SELECT id, channel_id, author_name, body, created_at, edited_at FROM social_message WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row) return null
      return {
        kind: "message",
        id: row.id,
        scopeID: row.channel_id,
        title: "",
        body: row.body,
        authorName: row.author_name,
        updatedAt: row.edited_at ?? row.created_at,
        extra: { channelID: row.channel_id },
      }
    }
    if (kind === "media") {
      const row = sql
        .exec<{
          readonly id: string
          readonly channel_id: string | null
          readonly filename: string
          readonly mime_type: string
          readonly kind: string
          readonly created_at: number
        }>(
          `SELECT id, channel_id, filename, mime_type, kind, created_at FROM social_media WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row) return null
      return {
        kind: "media",
        id: row.id,
        scopeID: row.channel_id ?? "",
        title: row.filename,
        body: `${row.filename} ${row.mime_type} ${row.kind}`,
        authorName: "",
        updatedAt: row.created_at,
        extra: { mimeType: row.mime_type, mediaKind: row.kind },
      }
    }
    if (kind === "member") {
      const row = sql
        .exec<{
          readonly user_id: string
          readonly name: string | null
          readonly role: string
          readonly updated_at: number
        }>(`SELECT user_id, name, role, updated_at FROM social_member WHERE user_id = ? LIMIT 1`, entityID)
        .toArray()[0]
      if (!row) return null
      const displayName = row.name ?? row.user_id
      return {
        kind: "member",
        id: row.user_id,
        scopeID: "",
        title: displayName,
        body: `${displayName} ${row.role}`,
        authorName: displayName,
        updatedAt: row.updated_at,
        extra: { role: row.role },
      }
    }
    if (kind === "issue") {
      const row = sql
        .exec<{
          readonly id: string
          readonly project_id: string | null
          readonly key: string
          readonly title: string
          readonly description: string
          readonly status: string
          readonly branch: string | null
          readonly archived_at: number | null
          readonly updated_at: number
        }>(
          `SELECT id, project_id, key, title, description, status, branch, archived_at, updated_at FROM issue WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row || row.archived_at !== null) return null
      return {
        kind: "issue",
        id: row.id,
        scopeID: row.project_id ?? "",
        title: `${row.key} ${row.title}`,
        body: [row.key, row.title, row.description, row.status, row.branch ?? ""].filter(Boolean).join("\n"),
        authorName: "",
        updatedAt: row.updated_at,
        extra: row.project_id
          ? { key: row.key, status: row.status, projectID: row.project_id }
          : { key: row.key, status: row.status },
      }
    }
    if (kind === "issue_comment") {
      const row = sql
        .exec<{
          readonly id: string
          readonly issue_id: string
          readonly author_name: string | null
          readonly body: string
          readonly updated_at: number
          readonly deleted_at: number | null
        }>(
          `SELECT id, issue_id, author_name, body, updated_at, deleted_at FROM issue_comment WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row || row.deleted_at !== null) return null
      const issueRow = sql
        .exec<{
          readonly key: string
          readonly title: string
          readonly project_id: string | null
          readonly archived_at: number | null
        }>(`SELECT key, title, project_id, archived_at FROM issue WHERE id = ? LIMIT 1`, row.issue_id)
        .toArray()[0]
      if (!issueRow || issueRow.archived_at !== null) return null
      return {
        kind: "issue_comment",
        id: row.id,
        scopeID: issueRow.project_id ?? row.issue_id,
        title: `${issueRow.key} ${issueRow.title}`,
        body: row.body,
        authorName: row.author_name ?? "",
        updatedAt: row.updated_at,
        extra: { issueID: row.issue_id, issueKey: issueRow.key },
      }
    }
    if (kind === "room_message") {
      const row = sql
        .exec<{
          readonly id: string
          readonly project_id: string
          readonly session_id: string
          readonly thread_id: string | null
          readonly kind: string
          readonly body: string
          readonly updated_at: number
        }>(
          `SELECT id, project_id, session_id, thread_id, kind, body, updated_at FROM project_room_message WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row) return null
      return {
        kind: "room_message",
        id: row.id,
        scopeID: row.project_id,
        title: row.thread_id ? `Thread ${row.thread_id}` : "",
        body: row.body,
        authorName: row.kind,
        updatedAt: row.updated_at,
        extra: row.thread_id
          ? { projectID: row.project_id, sessionID: row.session_id, threadID: row.thread_id }
          : { projectID: row.project_id, sessionID: row.session_id },
      }
    }
    if (kind === "memory") {
      const sep = entityID.indexOf(":")
      if (sep <= 0) return null
      const projectID = entityID.slice(0, sep)
      const path = entityID.slice(sep + 1)
      const row = sql
        .exec<{
          readonly project_id: string
          readonly path: string
          readonly content: string
          readonly memory_type: string
          readonly updated_by: string
          readonly updated_at: number
        }>(
          `SELECT project_id, path, content, memory_type, updated_by, updated_at FROM project_memory_file WHERE project_id = ? AND path = ? LIMIT 1`,
          projectID,
          path,
        )
        .toArray()[0]
      if (!row) return null
      return {
        kind: "memory",
        id: entityID,
        scopeID: row.project_id,
        title: row.path,
        body: row.content,
        authorName: row.updated_by,
        updatedAt: row.updated_at,
        extra: { projectID: row.project_id, path: row.path, memoryType: row.memory_type },
      }
    }
    if (kind === "decision") {
      if (tableExists(sql, "project_decision")) {
        const row = sql
          .exec<{
            readonly id: string
            readonly project_id: string
            readonly question: string
            readonly status: string
            readonly resolution: string | null
            readonly approved_by_name: string | null
            readonly created_at: number
            readonly resolved_at: number | null
          }>(
            `SELECT id, project_id, question, status, resolution, approved_by_name, created_at, resolved_at FROM project_decision WHERE id = ? LIMIT 1`,
            entityID,
          )
          .toArray()[0]
        if (row) {
          return {
            kind: "decision",
            id: row.id,
            scopeID: row.project_id,
            title: row.question,
            body: [row.question, row.resolution ?? "", row.status].filter(Boolean).join("\n"),
            authorName: row.approved_by_name ?? "",
            updatedAt: row.resolved_at ?? row.created_at,
            extra: { projectID: row.project_id, status: row.status },
          }
        }
      }
      if (tableExists(sql, "mcp_decision_queue")) {
        const row = sql
          .exec<{
            readonly id: string
            readonly space_id: string
            readonly title: string
            readonly context: string
            readonly status: string
            readonly approved_by_name: string | null
            readonly updated_at: number
          }>(
            `SELECT id, space_id, title, context, status, approved_by_name, updated_at FROM mcp_decision_queue WHERE id = ? LIMIT 1`,
            entityID,
          )
          .toArray()[0]
        if (row) {
          return {
            kind: "decision",
            id: row.id,
            scopeID: row.space_id,
            title: row.title,
            body: `${row.title}\n${row.context}`,
            authorName: row.approved_by_name ?? "",
            updatedAt: row.updated_at,
            extra: { status: row.status },
          }
        }
      }
      return null
    }
    if (kind === "document") {
      if (!tableExists(sql, "linear_document")) return null
      const row = sql
        .exec<{
          readonly id: string
          readonly project_id: string
          readonly kind: string
          readonly title: string
          readonly issue_key: string | null
          readonly url: string
          readonly content: string
          readonly updated_at: number
        }>(
          `SELECT id, project_id, kind, title, issue_key, url, content, updated_at FROM linear_document WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row) return null
      return {
        kind: "document",
        id: row.id,
        scopeID: row.project_id,
        title: row.title,
        body: [row.title, row.issue_key ?? "", row.content, row.url].filter(Boolean).join("\n"),
        authorName: "",
        updatedAt: row.updated_at,
        extra: row.issue_key
          ? { projectID: row.project_id, documentKind: row.kind, url: row.url, issueKey: row.issue_key }
          : { projectID: row.project_id, documentKind: row.kind, url: row.url },
      }
    }
    if (kind === "card") {
      if (!tableExists(sql, "project_board_card")) return null
      const row = sql
        .exec<{
          readonly id: string
          readonly project_id: string
          readonly key: string
          readonly title: string
          readonly description: string
          readonly status: string
          readonly branch: string | null
          readonly pr_url: string | null
          readonly touched_scopes: string
          readonly updated_at: number
        }>(
          `SELECT id, project_id, key, title, description, status, branch, pr_url, touched_scopes, updated_at FROM project_board_card WHERE id = ? LIMIT 1`,
          entityID,
        )
        .toArray()[0]
      if (!row) return null
      const baseCard = {
        kind: "card" as const,
        id: row.id,
        scopeID: row.project_id,
        title: `${row.key} ${row.title}`,
        body: [row.key, row.title, row.description, row.status, row.branch ?? "", row.pr_url ?? "", row.touched_scopes]
          .filter(Boolean)
          .join("\n"),
        authorName: "",
        updatedAt: row.updated_at,
      }
      if (row.branch && row.pr_url) {
        return {
          ...baseCard,
          extra: { projectID: row.project_id, key: row.key, status: row.status, branch: row.branch, prUrl: row.pr_url },
        }
      }
      if (row.branch) {
        return {
          ...baseCard,
          extra: { projectID: row.project_id, key: row.key, status: row.status, branch: row.branch },
        }
      }
      if (row.pr_url) {
        return {
          ...baseCard,
          extra: { projectID: row.project_id, key: row.key, status: row.status, prUrl: row.pr_url },
        }
      }
      return { ...baseCard, extra: { projectID: row.project_id, key: row.key, status: row.status } }
    }
    return null
  }

  // UserHubDO profile
  if (kind === "attention") {
    const row = sql
      .exec<{
        readonly id: string
        readonly space_id: string | null
        readonly title: string
        readonly sender_name: string | null
        readonly summary_context: string
        readonly draft_text: string | null
        readonly bucket: string
        readonly hidden: number
        readonly updated_at: number
      }>(
        `SELECT id, space_id, title, sender_name, summary_context, draft_text, bucket, hidden, updated_at FROM attention_item WHERE id = ? LIMIT 1`,
        entityID,
      )
      .toArray()[0]
    if (!row || row.hidden !== 0) return null
    return {
      kind: "attention",
      id: row.id,
      scopeID: row.space_id ?? "",
      title: row.title,
      body: [row.title, row.summary_context, row.draft_text ?? ""].filter(Boolean).join("\n"),
      authorName: row.sender_name ?? "",
      updatedAt: row.updated_at,
      extra: row.space_id ? { bucket: row.bucket, spaceID: row.space_id } : { bucket: row.bucket },
    }
  }
  if (kind === "memory") {
    const row = sql
      .exec<{
        readonly path: string
        readonly content: string
        readonly memory_type: string
        readonly updated_by: string
        readonly updated_at: number
      }>(
        `SELECT path, content, memory_type, updated_by, updated_at FROM hub_personal_memory WHERE path = ? LIMIT 1`,
        entityID,
      )
      .toArray()[0]
    if (!row) return null
    return {
      kind: "memory",
      id: row.path,
      scopeID: "personal",
      title: row.path,
      body: row.content,
      authorName: row.updated_by,
      updatedAt: row.updated_at,
      extra: { path: row.path, memoryType: row.memory_type },
    }
  }
  if (kind === "decision") {
    const row = sql
      .exec<{
        readonly id: string
        readonly title: string
        readonly context: string
        readonly status: string
        readonly approved_by_name: string | null
        readonly updated_at: number
      }>(
        `SELECT id, title, context, status, approved_by_name, updated_at FROM hub_mcp_decision_queue WHERE id = ? LIMIT 1`,
        entityID,
      )
      .toArray()[0]
    if (!row) return null
    return {
      kind: "decision",
      id: row.id,
      scopeID: "personal",
      title: row.title,
      body: `${row.title}\n${row.context}`,
      authorName: row.approved_by_name ?? "",
      updatedAt: row.updated_at,
      extra: { status: row.status },
    }
  }
  return null
}

function deleteIndexedRow(sql: SocialEngine.SqlStorageAdapter, rowID: number): void {
  sql.exec(`DELETE FROM search_fts WHERE rowid = ?`, rowID)
  sql.exec(`DELETE FROM search_trigram WHERE rowid = ?`, rowID)
  sql.exec(`DELETE FROM search_meta WHERE row_id = ?`, rowID)
}

export function drainDirtyQueue(
  sql: SocialEngine.SqlStorageAdapter,
  profile: DomainProfile,
  maxItems = DIRTY_BATCH_SIZE,
): number {
  let processed = 0
  while (processed < maxItems) {
    const batch = sql
      .exec<DirtyRow>(
        `SELECT kind, entity_id FROM search_dirty ORDER BY updated_at DESC LIMIT ?`,
        Math.min(64, maxItems - processed),
      )
      .toArray()
    if (batch.length === 0) break

    for (const item of batch) {
      SocialEngine.runSqlTransaction(sql, () => {
        if (!isSearchKind(item.kind)) {
          sql.exec(`DELETE FROM search_dirty WHERE kind = ? AND entity_id = ?`, item.kind, item.entity_id)
          return
        }
        const kind = item.kind
        const existing = sql
          .exec<{ readonly row_id: number; readonly body_hash: string }>(
            `SELECT row_id, body_hash FROM search_meta WHERE kind = ? AND entity_id = ? LIMIT 1`,
            kind,
            item.entity_id,
          )
          .toArray()[0]

        const doc = loadCanonicalDoc(sql, profile, kind, item.entity_id)
        if (!doc) {
          if (existing) deleteIndexedRow(sql, existing.row_id)
          sql.exec(`DELETE FROM search_dirty WHERE kind = ? AND entity_id = ?`, kind, item.entity_id)
          return
        }

        const safeTitle = sanitizeForIndex(doc.title)
        const safeAuthor = sanitizeForIndex(doc.authorName)
        const safeBody = sanitizeForIndex(doc.body)
        const bodyHash = fnv1aHex(`${doc.scopeID}\0${safeTitle}\0${safeAuthor}\0${safeBody}`)
        const extraJson = doc.extra ? JSON.stringify(doc.extra) : "{}"

        if (existing && existing.body_hash === bodyHash) {
          sql.exec(
            `UPDATE search_meta SET updated_at = ?, extra_json = ? WHERE row_id = ?`,
            doc.updatedAt,
            extraJson,
            existing.row_id,
          )
          sql.exec(`DELETE FROM search_dirty WHERE kind = ? AND entity_id = ?`, kind, item.entity_id)
          return
        }

        const preview = previewSnippet(doc.body.length > 0 ? doc.body : doc.title)
        if (existing) {
          sql.exec(`DELETE FROM search_fts WHERE rowid = ?`, existing.row_id)
          sql.exec(`DELETE FROM search_trigram WHERE rowid = ?`, existing.row_id)
          sql.exec(
            `INSERT INTO search_fts(rowid, title, author_name, body) VALUES (?, ?, ?, ?)`,
            existing.row_id,
            safeTitle,
            safeAuthor,
            safeBody,
          )
          if (safeTitle.length >= 3 || safeAuthor.length >= 3) {
            sql.exec(
              `INSERT INTO search_trigram(rowid, title, author_name) VALUES (?, ?, ?)`,
              existing.row_id,
              safeTitle,
              safeAuthor,
            )
          }
          sql.exec(
            `UPDATE search_meta SET scope_id = ?, title = ?, author_name = ?, snippet = ?, updated_at = ?, body_hash = ?, truncated = ?, extra_json = ? WHERE row_id = ?`,
            doc.scopeID,
            doc.title,
            doc.authorName,
            preview.snippet,
            doc.updatedAt,
            bodyHash,
            preview.truncated ? 1 : 0,
            extraJson,
            existing.row_id,
          )
        }
        if (!existing) {
          const inserted = sql
            .exec<{ readonly row_id: number }>(
              `INSERT INTO search_meta(kind, entity_id, scope_id, title, author_name, snippet, updated_at, body_hash, truncated, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?) RETURNING row_id`,
              kind,
              doc.id,
              doc.scopeID,
              doc.title,
              doc.authorName,
              preview.snippet,
              doc.updatedAt,
              preview.truncated ? 1 : 0,
              extraJson,
            )
            .toArray()[0]
          if (inserted) {
            sql.exec(
              `INSERT INTO search_fts(rowid, title, author_name, body) VALUES (?, ?, ?, ?)`,
              inserted.row_id,
              safeTitle,
              safeAuthor,
              safeBody,
            )
            if (safeTitle.length >= 3 || safeAuthor.length >= 3) {
              sql.exec(
                `INSERT INTO search_trigram(rowid, title, author_name) VALUES (?, ?, ?)`,
                inserted.row_id,
                safeTitle,
                safeAuthor,
              )
            }
            sql.exec(`UPDATE search_meta SET body_hash = ? WHERE row_id = ?`, bodyHash, inserted.row_id)
          }
        }
        sql.exec(`DELETE FROM search_dirty WHERE kind = ? AND entity_id = ?`, kind, item.entity_id)
      })
      processed += 1
    }
  }
  return processed
}

const ExtraJsonSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
const decodeExtraJson = Schema.decodeUnknownOption(ExtraJsonSchema)

function parseExtra(extraJson: string): Readonly<Record<string, string>> | undefined {
  if (!extraJson || extraJson === "{}") return undefined
  const parsed = decodeExtraJson(extraJson)
  return Option.isSome(parsed) ? parsed.value : undefined
}

export function queryIndex(
  sql: SocialEngine.SqlStorageAdapter,
  profile: DomainProfile,
  input: SearchQueryInput,
): SearchResponse {
  const startedAt = Date.now()
  const now = input.now ?? startedAt
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100))
  const offset = Math.max(0, input.offset ?? 0)
  const trimmed = input.query.trim()

  const cache = cacheFor(sql)
  if (input.searchID) {
    const cached = cache.get(input.searchID)
    if (cached && now - cached.createdAt < CACHE_TTL_MS) {
      const page = cached.hits.slice(offset, offset + limit)
      return {
        searchID: cached.id,
        query: cached.query,
        total: cached.hits.length,
        offset,
        limit,
        hasMore: offset + page.length < cached.hits.length,
        tookMs: Math.max(0, Date.now() - startedAt),
        hits: page,
      }
    }
  }

  // Drain pending dirty writes so search is always read-your-writes consistent.
  drainDirtyQueue(sql, profile, DIRTY_BATCH_SIZE)

  if (trimmed.length === 0) {
    return {
      searchID: "",
      query: "",
      total: 0,
      offset,
      limit,
      hasMore: false,
      tookMs: Math.max(0, Date.now() - startedAt),
      hits: [],
    }
  }

  const tokens = tokenizeQuery(trimmed)
  const candidatesByRowID = new Map<number, { readonly row: MetaRow; readonly bm25Rank?: number }>()

  const filters: Array<string> = []
  const filterBindings: Array<unknown> = []
  if (input.kinds && input.kinds.length > 0) {
    filters.push(`m.kind IN (${input.kinds.map(() => "?").join(",")})`)
    filterBindings.push(...input.kinds)
  }
  if (input.scopeID) {
    filters.push(`m.scope_id = ?`)
    filterBindings.push(input.scopeID)
  }
  if (input.author) {
    filters.push(`instr(lower(m.author_name), ?) > 0`)
    filterBindings.push(input.author.toLowerCase())
  }
  if (input.after !== undefined) {
    filters.push(`m.updated_at >= ?`)
    filterBindings.push(input.after)
  }
  if (input.before !== undefined) {
    filters.push(`m.updated_at <= ?`)
    filterBindings.push(input.before)
  }
  const whereClause = filters.length > 0 ? `AND ${filters.join(" AND ")}` : ""

  if (tokens.length > 0) {
    const ftsQuery = buildFtsMatchQuery(tokens)
    // ORDER BY rowid DESC lets FTS5 stream the newest matching rowids directly without a temp B-tree
    // or joining search_meta for non-top-K matches.
    const ftsRows =
      filters.length === 0
        ? sql
            .exec<MetaRow>(
              `SELECT m.row_id, m.kind, m.entity_id, m.scope_id, m.title, m.author_name, m.snippet, m.updated_at, m.body_hash, m.truncated, m.extra_json
               FROM (
                 SELECT rowid
                 FROM search_fts
                 WHERE search_fts MATCH ?
                 ORDER BY rowid DESC
                 LIMIT ?
               ) f
               JOIN search_meta m ON m.row_id = f.rowid`,
              ftsQuery,
              FTS_CANDIDATE_LIMIT,
            )
            .toArray()
        : sql
            .exec<MetaRow>(
              `SELECT m.row_id, m.kind, m.entity_id, m.scope_id, m.title, m.author_name, m.snippet, m.updated_at, m.body_hash, m.truncated, m.extra_json
               FROM search_fts f
               JOIN search_meta m ON m.row_id = f.rowid
               WHERE search_fts MATCH ? ${whereClause}
               ORDER BY f.rowid DESC
               LIMIT ?`,
              ftsQuery,
              ...filterBindings,
              FTS_CANDIDATE_LIMIT,
            )
            .toArray()
    for (const row of ftsRows) candidatesByRowID.set(row.row_id, { row })
  }

  const trigramQuery = buildTrigramQuery(trimmed)
  if (trigramQuery && candidatesByRowID.size < FTS_CANDIDATE_LIMIT) {
    const triRows =
      filters.length === 0
        ? sql
            .exec<MetaRow>(
              `SELECT m.row_id, m.kind, m.entity_id, m.scope_id, m.title, m.author_name, m.snippet, m.updated_at, m.body_hash, m.truncated, m.extra_json
               FROM (
                 SELECT rowid FROM search_trigram WHERE search_trigram MATCH ? ORDER BY rowid DESC LIMIT ?
               ) t
               JOIN search_meta m ON m.row_id = t.rowid`,
              trigramQuery,
              TRIGRAM_CANDIDATE_LIMIT,
            )
            .toArray()
        : sql
            .exec<MetaRow>(
              `SELECT m.row_id, m.kind, m.entity_id, m.scope_id, m.title, m.author_name, m.snippet, m.updated_at, m.body_hash, m.truncated, m.extra_json
               FROM search_trigram t
               JOIN search_meta m ON m.row_id = t.rowid
               WHERE search_trigram MATCH ? ${whereClause}
               ORDER BY t.rowid DESC
               LIMIT ?`,
              trigramQuery,
              ...filterBindings,
              TRIGRAM_CANDIDATE_LIMIT,
            )
            .toArray()
    for (const row of triRows) {
      if (!candidatesByRowID.has(row.row_id)) candidatesByRowID.set(row.row_id, { row })
    }
  }

  const ranked: Array<{ readonly row: MetaRow; readonly hit: SearchHit }> = []
  for (const { row, bm25Rank } of candidatesByRowID.values()) {
    if (!isSearchKind(row.kind)) continue
    const kind = row.kind
    const score = scoreHit({
      kind,
      title: row.title,
      snippet: row.snippet,
      authorName: row.author_name,
      updatedAt: row.updated_at,
      query: trimmed,
      tokens,
      now,
      bm25Rank,
    })
    ranked.push({
      row,
      hit: {
        id: row.entity_id,
        kind,
        scopeID: row.scope_id,
        title: row.title,
        snippet: row.snippet,
        authorName: row.author_name,
        updatedAt: row.updated_at,
        score,
        extra: parseExtra(row.extra_json),
      },
    })
  }
  ranked.sort((a, b) => compareHits(a.hit, b.hit))

  // Deep-match centered snippet hydration for truncated rows whose match lies past 400 chars.
  const lowerNeedle = trimmed.toLowerCase()
  let hydrated = 0
  const allHits = ranked.slice(0, CACHE_TOP_N).map(({ row, hit }) => {
    if (
      row.truncated === 1 &&
      hydrated < MAX_DEEP_HYDRATIONS &&
      !hit.snippet.toLowerCase().includes(lowerNeedle) &&
      !hit.title.toLowerCase().includes(lowerNeedle)
    ) {
      hydrated += 1
      const canonical = loadCanonicalDoc(sql, profile, hit.kind, hit.id)
      if (canonical && canonical.body.length > 0) {
        return { ...hit, snippet: centeredSnippet(canonical.body, trimmed) }
      }
    }
    return hit
  })

  const searchID = `srch_${fnv1aHex(`${trimmed}:${now}:${allHits.length}`)}`
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey) cache.delete(oldestKey)
  }
  cache.set(searchID, { id: searchID, query: trimmed, createdAt: now, hits: allHits })

  const page = allHits.slice(offset, offset + limit)
  return {
    searchID,
    query: trimmed,
    total: allHits.length,
    offset,
    limit,
    hasMore: offset + page.length < allHits.length,
    tookMs: Math.max(0, Date.now() - startedAt),
    hits: page,
  }
}
