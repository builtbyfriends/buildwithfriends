export * as LinearDocuments from "./documents.js"

import type { Linear } from "@bwf/schema/linear"
import type { SocialEngine } from "@bwf/core/social/engine"

type Sql = SocialEngine.SqlStorageAdapter

/** Bots find the documents next to the memory files of a project, in this folder. */
export const FOLDER = "linear/"

/** What one look at Linear says about a document, without its text. */
export interface Head {
  readonly id: string
  readonly projectID: string
  readonly kind: Linear.DocumentKind
  readonly title: string
  readonly issueKey?: string | undefined
  readonly url: string
  readonly updatedAt: number
  /** Differs when the text has to be read again. */
  readonly version: string
}

interface Row extends Record<string, unknown> {
  readonly id: string
  readonly project_id: string
  readonly kind: Linear.DocumentKind
  readonly title: string
  readonly issue_key: string | null
  readonly url: string
  readonly version: string
  readonly updated_at: number
}

const columns = `id, project_id, kind, title, issue_key, url, version, updated_at`

export function migrate(sql: Sql): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS linear_document (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      issue_key TEXT,
      url TEXT NOT NULL,
      content TEXT NOT NULL,
      version TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS linear_document_project_idx ON linear_document (project_id)`)
}

function toHead(row: Row): Head {
  return {
    id: row.id,
    projectID: row.project_id,
    kind: row.kind,
    title: row.title,
    issueKey: row.issue_key ?? undefined,
    url: row.url,
    updatedAt: row.updated_at,
    version: row.version,
  }
}

export function heads(sql: Sql): ReadonlyArray<Head> {
  return sql.exec<Row>(`SELECT ${columns} FROM linear_document`).toArray().map(toHead)
}

export function save(sql: Sql, head: Head, content: string): void {
  sql.exec(
    `INSERT OR REPLACE INTO linear_document (${columns}, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    head.id,
    head.projectID,
    head.kind,
    head.title,
    head.issueKey ?? null,
    head.url,
    head.version,
    head.updatedAt,
    content,
  )
}

export function remove(sql: Sql, id: string): void {
  sql.exec(`DELETE FROM linear_document WHERE id = ?`, id)
}

/** Takes all of them away, and gives back the projects that had any. */
export function clear(sql: Sql): ReadonlyArray<string> {
  const projects = [...new Set(heads(sql).map((head) => head.projectID))]
  sql.exec(`DELETE FROM linear_document`)
  return projects
}

/** What a project has to show, without what is empty in Linear. */
export function list(sql: Sql, projectID: string): ReadonlyArray<typeof Linear.Document.Encoded> {
  const rows = sql
    .exec<Row>(
      `SELECT ${columns} FROM linear_document WHERE project_id = ? AND (kind = 'link' OR content <> '')
       ORDER BY CASE kind WHEN 'overview' THEN 0 WHEN 'updates' THEN 1 WHEN 'document' THEN 2 ELSE 3 END,
         title COLLATE NOCASE, id`,
      projectID,
    )
    .toArray()
  const taken = new Map<string, number>()
  return rows.map((row) => {
    const name = row.title.replaceAll(/[\\/\s]+/gu, " ").trim()
    const same = (taken.get(name.toLowerCase()) ?? 0) + 1
    if (row.kind !== "link") taken.set(name.toLowerCase(), same)
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      ...(row.kind === "link" ? null : { path: `${FOLDER}${name}${same > 1 ? ` (${same})` : ""}.md` }),
      ...(row.issue_key === null ? null : { issueKey: row.issue_key }),
      url: row.url,
      updatedAt: row.updated_at,
    }
  })
}

export function read(sql: Sql, projectID: string, id: string): string | undefined {
  return sql
    .exec<{
      readonly content: string
    }>(`SELECT content FROM linear_document WHERE project_id = ? AND id = ? AND kind <> 'link'`, projectID, id)
    .toArray()[0]?.content
}
