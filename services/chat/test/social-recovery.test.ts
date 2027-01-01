import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { collect, gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Schema } from "effect"
import { SocialEngine } from "@bwf/core/social/engine"
import { SocialRecovery } from "../src/social/recovery.js"

const TENANT_ID = Schema.decodeSync(Tenant.ID)("ten_recovery")
const CHANNEL_ID = Schema.decodeSync(Channel.ID)("chn_recovery")
const AUTHOR = new User.Author({ userID: Schema.decodeSync(User.ID)("usr_alice"), name: "Alice" })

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

const opGen = gen.oneOf(
  gen.constant({ kind: "insert" as const }),
  gen.int(0, 12).map((index) => ({ kind: "delete" as const, index })),
  gen.constant({ kind: "sync" as const }),
)

propTest(
  "SocialRecovery.read converges across arbitrary inserts and deletes using VANISHED tombstones without snapshot fallback",
  { profile: "pr" },
  property(gen.array(opGen, { minLength: 2, maxLength: 28 }), (ops) => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const liveIDs: Channel.MessageID[] = []
    const clientView = new Map<string, Channel.Message>()
    let cursor: { epoch: string; head: number } | undefined
    let seq = 0

    // Seed initial message so channel has an active epoch before random operations.
    const seed = SocialEngine.appendMessageIdempotent(sql, {
      tenantID: TENANT_ID,
      channelID: CHANNEL_ID,
      author: AUTHOR,
      body: "seed-0",
      now: 1000,
    })
    liveIDs.push(seed.message.id)
    const initial = SocialRecovery.read(sql, CHANNEL_ID)
    expect(initial.kind).toBe("snapshot")
    if (initial.kind === "snapshot") {
      for (const m of initial.messages) clientView.set(m.id, m)
      cursor = { epoch: initial.epoch, head: initial.head }
    }

    for (const op of ops) {
      if (op.kind === "insert") {
        collect("insert")
        seq += 1
        const appended = SocialEngine.appendMessageIdempotent(sql, {
          tenantID: TENANT_ID,
          channelID: CHANNEL_ID,
          author: AUTHOR,
          body: `msg-${seq}`,
          now: 1000 + seq,
        })
        liveIDs.push(appended.message.id)
        continue
      }
      if (op.kind === "delete") {
        if (liveIDs.length <= 1) continue
        collect("delete")
        const idx = op.index % liveIDs.length
        const target = liveIDs.splice(idx, 1)[0]
        if (!target) continue
        const deleted = SocialEngine.deleteMessage(sql, {
          channelID: CHANNEL_ID,
          messageID: target,
          actorUserID: AUTHOR.userID,
          allowManage: true,
        })
        expect(deleted.ok).toBe(true)
        continue
      }
      collect("sync")
      const page = SocialRecovery.read(sql, CHANNEL_ID, cursor)
      // Because at least 1 message always remains live, deletes produce tombstones and NEVER force a snapshot fallback.
      expect(page.kind).toBe("changes")
      if (page.kind === "changes") {
        for (const m of page.messages) clientView.set(m.id, m)
        for (const id of page.vanished ?? []) clientView.delete(id)
        cursor = { epoch: page.epoch, head: page.head }
      }
      const truth = SocialRecovery.read(sql, CHANNEL_ID)
      expect(truth.kind).toBe("snapshot")
      if (truth.kind === "snapshot") {
        const expectedIDs = truth.messages.map((m) => m.id).sort()
        const actualIDs = Array.from(clientView.keys()).sort()
        expect(actualIDs).toEqual(expectedIDs)
      }
    }

    const finalPage = SocialRecovery.read(sql, CHANNEL_ID, cursor)
    expect(finalPage.kind).toBe("changes")
    if (finalPage.kind === "changes") {
      for (const m of finalPage.messages) clientView.set(m.id, m)
      for (const id of finalPage.vanished ?? []) clientView.delete(id)
    }
    const finalSnapshot = SocialRecovery.read(sql, CHANNEL_ID)
    if (finalSnapshot.kind === "snapshot") {
      expect(Array.from(clientView.keys()).sort()).toEqual(finalSnapshot.messages.map((m) => m.id).sort())
    }
  }),
)
