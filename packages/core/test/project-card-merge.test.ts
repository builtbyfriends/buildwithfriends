import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { ProjectStore } from "../src/project/store.js"
import type { SocialEngine } from "../src/social/engine.js"

function toSqlBindings(bindings: ReadonlyArray<unknown>): Array<string | number | null | Uint8Array> {
  return bindings.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) {
      return value
    }
    return value === undefined ? null : String(value)
  })
}

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const statement = db.query<Row, Array<string | number | null | Uint8Array>>(query)
      const params = toSqlBindings(bindings)
      const trimmed = query.trim().toUpperCase()
      if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
        return { toArray: () => statement.all(...params) }
      }
      statement.run(...params)
      return { toArray: () => [] }
    },
  }
}

const statusGen = gen.constantFrom<ProjectStore.CardStatus>("queued", "working", "needs_you", "done", "blocked")

propTest(
  "ProjectStore.patchCardFields merges concurrent disjoint title and status edits cleanly",
  { profile: "pr" },
  property(statusGen, gen.string({ minLength: 1, maxLength: 24, charset: "ascii" }), (nextStatus, nextTitle) => {
    const sql = sqliteAdapter()
    ProjectStore.migrateProjectSchema(sql)
    const created = ProjectStore.upsertCard(sql, {
      projectID: "prj_merge",
      title: "Initial title",
      status: "queued",
      now: 1000,
    })

    // Alice edits only the title from v1 -> v2.
    const alice = ProjectStore.patchCardFields(sql, {
      projectID: "prj_merge",
      id: created.id,
      expectedVersion: created.version,
      title: nextTitle,
      now: 1001,
    })
    expect(alice.ok).toBe(true)

    // Ben moves the status from stale v1 concurrently -> merges cleanly instead of 409!
    const ben = ProjectStore.patchCardFields(sql, {
      projectID: "prj_merge",
      id: created.id,
      expectedVersion: created.version,
      status: nextStatus,
      now: 1002,
    })
    expect(ben.ok).toBe(true)
    if (ben.ok) {
      expect(ben.card.title).toBe(nextTitle)
      expect(ben.card.status).toBe(nextStatus)
      expect(ben.merged).toBe(true)
      expect(ben.card.rank).toBeDefined()
    }
  }),
)

describe("ProjectStore.patchCardFields same-field conflict detection", () => {
  test("returns conflict with conflicting field name when two clients change status from same version", () => {
    const sql = sqliteAdapter()
    ProjectStore.migrateProjectSchema(sql)
    const created = ProjectStore.upsertCard(sql, {
      projectID: "prj_conflict",
      title: "Deploy sync",
      status: "queued",
      now: 1000,
    })

    const alice = ProjectStore.patchCardFields(sql, {
      projectID: "prj_conflict",
      id: created.id,
      expectedVersion: 1,
      status: "working",
      now: 1001,
    })
    expect(alice.ok).toBe(true)

    const ben = ProjectStore.patchCardFields(sql, {
      projectID: "prj_conflict",
      id: created.id,
      expectedVersion: 1,
      status: "done",
      now: 1002,
    })
    expect(ben.ok).toBe(false)
    if (!ben.ok) {
      expect(ben.reason).toBe("conflict")
      expect(ben.conflictField).toBe("status")
      expect(ben.current?.status).toBe("working")
    }
  })
})
