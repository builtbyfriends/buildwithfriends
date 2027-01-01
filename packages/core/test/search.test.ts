import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { expect, test } from "bun:test"
import { ProjectStore } from "@bwf/core/project/store"
import { SearchEngine } from "@bwf/core/search/engine"
import { SocialEngine } from "@bwf/core/social/engine"
import { User } from "@bwf/schema/user"

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  ) {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

function memorySql(): { readonly db: Database; readonly sql: SocialEngine.SqlStorageAdapter } {
  const db = new Database(":memory:")
  return {
    db,
    sql: {
      exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
        const rows = db.query<Row, SQLQueryBindings[]>(query).all(...bindings.map(toSqlBinding))
        return { toArray: () => rows }
      },
    },
  }
}

const maya = User.ID.make("usr_maya")

function waiting(sql: SocialEngine.SqlStorageAdapter) {
  return sql.exec(`SELECT kind, entity_id, updated_at FROM search_dirty`).toArray()
}

test("a member who comes back before the index is read waits once, with the newest time", () => {
  const { sql } = memorySql()
  SocialEngine.migrateSocialSchema(sql)
  SearchEngine.migrateSearchSchema(sql, "social")
  SocialEngine.upsertMember(sql, maya, "owner", "Maya", 100)
  SocialEngine.upsertMember(sql, maya, "owner", "Maya", 200)
  expect(waiting(sql)).toEqual([{ kind: "member", entity_id: maya, updated_at: 200 }])
})

test("storage made with an older version gets upgraded triggers and prefix index", () => {
  const { sql } = memorySql()
  SocialEngine.migrateSocialSchema(sql)
  SearchEngine.migrateSearchSchema(sql, "social")
  sql.exec(`DROP TRIGGER search_dirty_member_ins`)
  sql.exec(`CREATE TRIGGER search_dirty_member_ins AFTER INSERT ON social_member BEGIN
    INSERT OR REPLACE INTO search_dirty(kind, entity_id, updated_at) VALUES ('member', NEW.user_id, NEW.updated_at);
  END`)
  sql.exec(`UPDATE search_state SET value = '1' WHERE key = 'schema_version'`)
  SearchEngine.migrateSearchSchema(sql, "social")
  SocialEngine.upsertMember(sql, maya, "owner", "Maya", 100)
  SocialEngine.upsertMember(sql, maya, "owner", "Maya", 200)
  expect(waiting(sql)).toHaveLength(1)
  expect(SearchEngine.queryIndex(sql, "social", { query: "ma" }).hits.map((h) => h.id)).toContain(maya)
})

test("indexes board cards and MCP decisions", () => {
  const { sql } = memorySql()
  SocialEngine.migrateSocialSchema(sql)
  ProjectStore.migrateProjectSchema(sql)
  SearchEngine.migrateSearchSchema(sql, "social")

  sql.exec(
    `INSERT INTO project_board_card (id, project_id, key, title, description, status, branch, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    "card_1",
    "prj_1",
    "BWF-9",
    "Add commit search",
    "Wire Braid changes and GitHub commit history into unified search",
    "in_progress",
    "feat/commit-search",
    1_000,
    2_000,
  )
  sql.exec(
    `INSERT INTO mcp_decision_queue (id, dedup_key, agent_token_id, owner_user_id, space_id, title, context, card_digest, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    "dec_mcp_1",
    "dedup_1",
    "tok_1",
    maya,
    "ten_1",
    "Approve production rollout",
    "Deploy FTS5 schema v3 with prefix index",
    "digest_1",
    1_000,
    3_000,
    9_000,
  )

  const cardRes = SearchEngine.queryIndex(sql, "social", { query: "commit-search", kinds: ["card"] })
  expect(cardRes.hits).toHaveLength(1)
  expect(cardRes.hits[0]?.id).toBe("card_1")

  const decRes = SearchEngine.queryIndex(sql, "social", { query: "rollout", kinds: ["decision"] })
  expect(decRes.hits).toHaveLength(1)
  expect(decRes.hits[0]?.id).toBe("dec_mcp_1")
})

test("preserves Unicode letters during tokenization and matches diacritics", () => {
  expect(SearchEngine.tokenizeQuery("café diseño búsqueda")).toEqual(["café", "diseño", "búsqueda"])

  const { sql } = memorySql()
  SocialEngine.migrateSocialSchema(sql)
  SearchEngine.migrateSearchSchema(sql, "social")
  sql.exec(
    `INSERT INTO social_message (id, tenant_id, channel_id, author_user_id, author_name, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    "msg_es",
    "ten_1",
    "ch_1",
    maya,
    "Sofía",
    "Revisamos el diseño de búsqueda rápida",
    1_000,
  )

  const hits = SearchEngine.queryIndex(sql, "social", { query: "busqueda" }).hits
  expect(hits.map((h) => h.id)).toContain("msg_es")
})

test("search_dirty uses updated_at index without a temp B-tree sort", () => {
  const { db, sql } = memorySql()
  SocialEngine.migrateSocialSchema(sql)
  SearchEngine.migrateSearchSchema(sql, "social")
  const plan = db
    .query<{ readonly detail: string }, []>(
      `EXPLAIN QUERY PLAN SELECT kind, entity_id FROM search_dirty ORDER BY updated_at DESC LIMIT 64`,
    )
    .all()
  expect(plan.some((step) => step.detail.includes("search_dirty_updated_idx"))).toBe(true)
  expect(plan.some((step) => step.detail.includes("TEMP B-TREE"))).toBe(false)
})
