export * as LinearStore from "./store.js"

import { Issue } from "@bwf/schema/issue"
import { Linear } from "@bwf/schema/linear"
import { Option, Schema } from "effect"
import type { SocialEngine } from "@bwf/core/social/engine"

type Sql = SocialEngine.SqlStorageAdapter

const Connection = Schema.Struct({
  authorization: Schema.String,
  refreshToken: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
  /** Whose API key it is. Unset for a sign-in, which acts as the app. */
  keyOwner: Schema.optional(Schema.String),
  workspaceID: Schema.String,
  workspace: Schema.String,
  workspaceURL: Schema.String,
  state: Linear.State,
  team: Schema.optional(Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String })),
  connectedAt: Schema.Number,
  sendExisting: Schema.Boolean,
  /** Where the import stands: the next page, and the sort order of the last issue. */
  importAfter: Schema.optional(Schema.String),
  importOrder: Schema.optional(Schema.String),
  imported: Schema.Int,
  total: Schema.Int,
  /** Everything Linear changed before this time is here. */
  pulledAt: Schema.Number,
  /** Every issue up to this `sync_seq` was compared with Linear. */
  pushedSeq: Schema.Int,
  projectsChanged: Schema.Boolean,
  membersReadAt: Schema.Number,
  /** Issues that someone just opened, by their id here. */
  opened: Schema.Array(Schema.String),
  nextAt: Schema.optional(Schema.Number),
  failures: Schema.Int,
  lastSyncedAt: Schema.optional(Schema.Number),
  problem: Schema.optional(Schema.String),
  /** The last change that Linear did not take. */
  refused: Schema.optional(Schema.Struct({ id: Schema.String, message: Schema.String })),
})
export type Connection = typeof Connection.Type

const Attempt = Schema.Struct({
  nonce: Schema.String,
  verifier: Schema.String,
  redirectURI: Schema.String,
  userID: Schema.String,
  expiresAt: Schema.Number,
})
export type Attempt = typeof Attempt.Type

const nullable = Schema.NullOr(Schema.String)

const IssueBase = Schema.Struct({
  remote: Schema.Struct({
    title: Schema.String,
    description: Schema.String,
    status: Schema.String,
    priority: Schema.Number,
    assigneeID: nullable,
    parentID: nullable,
    projectID: nullable,
    labelIDs: Schema.Array(Schema.String),
    prURL: nullable,
    archived: Schema.Boolean,
  }),
  local: Schema.Struct({
    title: Schema.String,
    description: Schema.String,
    status: Issue.Status,
    priority: Issue.Priority,
    assigneeID: nullable,
    parentID: nullable,
    projectID: nullable,
    labelIDs: Schema.Array(Schema.String),
    prURL: nullable,
    archived: Schema.Boolean,
  }),
})
export type IssueBase = typeof IssueBase.Type

const TextBase = Schema.Struct({ remote: Schema.String, local: Schema.String })
const LabelValues = Schema.Struct({ name: Schema.String, color: Schema.String, groupID: nullable })
const LabelBase = Schema.Struct({ remote: LabelValues, local: LabelValues, ownedByTeam: Schema.Boolean })
const ProjectBase = Schema.Struct({
  remote: Schema.Struct({
    name: Schema.String,
    status: Schema.String,
    summary: Schema.String,
    /** Missing until the project's icon was looked at. */
    icon: Schema.optional(nullable),
  }),
  local: Schema.Struct({ name: Schema.String, status: Schema.String, summary: Schema.String }),
})

/**
 * What both sides held when they last agreed, per kind of thing. Comparing each side with its own half tells who changed
 * what, although the two sides write some values differently.
 */
const bases = {
  issue: IssueBase,
  comment: TextBase,
  label: LabelBase,
  label_group: TextBase,
  project: ProjectBase,
  user: TextBase,
}
export type Kind = keyof typeof bases
export type Base<K extends Kind> = (typeof bases)[K]["Type"]

export interface Link<K extends Kind> {
  readonly kind: K
  readonly remoteID: string
  readonly localID: string
  /** Unset while the thing is on its way to Linear for the first time. */
  readonly base: Base<K> | undefined
  readonly deleted: boolean
}

interface LinkRow extends Record<string, unknown> {
  readonly remote_id: string
  readonly local_id: string
  readonly base: string | null
  readonly deleted_at: number | null
}

export function migrate(sql: Sql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS linear_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS linear_link (
      kind TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      base TEXT,
      deleted_at INTEGER,
      PRIMARY KEY (kind, remote_id)
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS linear_link_local_idx ON linear_link (kind, local_id)`)
}

function readState(sql: Sql, key: string): string | undefined {
  return sql.exec<{ readonly value: string }>(`SELECT value FROM linear_state WHERE key = ?`, key).toArray()[0]?.value
}

function writeState(sql: Sql, key: string, value: string): void {
  sql.exec(`INSERT OR REPLACE INTO linear_state (key, value) VALUES (?, ?)`, key, value)
}

const decodeConnection = Schema.decodeUnknownOption(Schema.fromJsonString(Connection))
const decodeAttempt = Schema.decodeUnknownOption(Schema.fromJsonString(Attempt))

export function connection(sql: Sql): Connection | undefined {
  return Option.getOrUndefined(decodeConnection(readState(sql, "connection")))
}

export function saveConnection(sql: Sql, value: Connection): Connection {
  writeState(sql, "connection", JSON.stringify(value))
  return value
}

/** Changes only what is given, so that a sync in progress and a request never undo each other. */
export function patch(sql: Sql, change: Partial<Connection>): Connection | undefined {
  const current = connection(sql)
  if (!current) return undefined
  return saveConnection(sql, { ...current, ...change })
}

export function disconnect(sql: Sql): void {
  sql.exec(`DELETE FROM linear_state WHERE key = 'connection'`)
}

export function saveAttempt(sql: Sql, attempt: Attempt): void {
  writeState(sql, "attempt", JSON.stringify(attempt))
}

/** Gives a sign-in attempt back once. */
export function takeAttempt(sql: Sql, nonce: string, now: number): Attempt | undefined {
  const attempt = Option.getOrUndefined(decodeAttempt(readState(sql, "attempt")))
  if (!attempt || attempt.nonce !== nonce) return undefined
  sql.exec(`DELETE FROM linear_state WHERE key = 'attempt'`)
  return attempt.expiresAt > now ? attempt : undefined
}

/** Links outlive a disconnect, so connecting the same team again goes on where it stopped. */
export function keepLinksOf(sql: Sql, teamID: string): void {
  if (readState(sql, "team") === teamID) return
  sql.exec(`DELETE FROM linear_link`)
  writeState(sql, "team", teamID)
}

function toLink<K extends Kind>(kind: K, row: LinkRow): Link<K> {
  const schema: Schema.Codec<Base<K>, unknown> = bases[kind]
  return {
    kind,
    remoteID: row.remote_id,
    localID: row.local_id,
    base: row.base === null ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(schema))(row.base),
    deleted: row.deleted_at !== null,
  }
}

export function links<K extends Kind>(sql: Sql, kind: K): ReadonlyArray<Link<K>> {
  return sql
    .exec<LinkRow>(`SELECT remote_id, local_id, base, deleted_at FROM linear_link WHERE kind = ?`, kind)
    .toArray()
    .map((row) => toLink(kind, row))
}

export function byRemote<K extends Kind>(sql: Sql, kind: K, remoteID: string): Link<K> | undefined {
  const row = sql
    .exec<LinkRow>(
      `SELECT remote_id, local_id, base, deleted_at FROM linear_link WHERE kind = ? AND remote_id = ?`,
      kind,
      remoteID,
    )
    .toArray()[0]
  return row && toLink(kind, row)
}

/** Several labels in Linear can be one label here; the team's own comes first. */
export function byLocal<K extends Kind>(sql: Sql, kind: K, localID: string): Link<K> | undefined {
  const rows = sql
    .exec<LinkRow>(
      `SELECT remote_id, local_id, base, deleted_at FROM linear_link WHERE kind = ? AND local_id = ?
       ORDER BY deleted_at IS NOT NULL, json_extract(base, '$.ownedByTeam') DESC`,
      kind,
      localID,
    )
    .toArray()
  return rows[0] && toLink(kind, rows[0])
}

export function saveLink<K extends Kind>(sql: Sql, link: Omit<Link<K>, "deleted">): void {
  sql.exec(
    `INSERT OR REPLACE INTO linear_link (kind, remote_id, local_id, base, deleted_at) VALUES (?, ?, ?, ?, NULL)`,
    link.kind,
    link.remoteID,
    link.localID,
    link.base === undefined ? null : JSON.stringify(link.base),
  )
}

/** Remembers that a thing was deleted here, so that Linear's copy does not bring it back. */
export function markDeleted(sql: Sql, kind: Kind, remoteID: string, now: number): void {
  sql.exec(`UPDATE linear_link SET deleted_at = ? WHERE kind = ? AND remote_id = ?`, now, kind, remoteID)
}

export function removeLink(sql: Sql, kind: Kind, remoteID: string): void {
  sql.exec(`DELETE FROM linear_link WHERE kind = ? AND remote_id = ?`, kind, remoteID)
}

export function unsentCount(sql: Sql): number {
  return (
    sql
      .exec<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM issue WHERE archived_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM linear_link WHERE kind = 'issue' AND local_id = issue.id AND base IS NOT NULL
         )`,
      )
      .toArray()[0]?.count ?? 0
  )
}

export function status(sql: Sql, signIn: boolean): Linear.Status {
  const current = connection(sql)
  if (!current) {
    return new Linear.Status({
      state: "disconnected",
      signIn,
      sendExisting: false,
      unsentCount: 0,
      imported: 0,
      total: 0,
    })
  }
  return new Linear.Status({
    state: current.state,
    signIn,
    workspace: current.workspace,
    workspaceURL: current.workspaceURL,
    team: current.team && new Linear.Team({ ...current.team, issueCount: current.total }),
    sendExisting: current.sendExisting,
    unsentCount: current.state === "connected" ? unsentCount(sql) : 0,
    imported: current.imported,
    total: current.total,
    lastSyncedAt: current.lastSyncedAt,
    problem: current.problem ?? current.refused?.message,
  })
}
