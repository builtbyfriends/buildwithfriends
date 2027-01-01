import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { SocialEngine } from "@bwf/core/social/engine"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { SocialRecovery } from "../src/social/recovery.js"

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

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const rows = db.query<Row, SQLQueryBindings[]>(query).all(...bindings.map(toSqlBinding))
      return { toArray: () => rows }
    },
  }
}

describe("SocialRecovery replay", () => {
  test("recovers in commit order across schema upgrades, duplicate writes, gaps and channel recreation", () => {
    const sql = sqliteAdapter()
    const tenantID = Tenant.ID.make("ten_local")
    const channelID = Channel.ID.make("chn_chat")
    const other = Channel.ID.make("chn_other")
    const author = new User.Author({ userID: User.ID.make("usr_alice"), name: "Alice" })
    const input = { author, tenantID, channelID, body: "first", clientMessageID: "one", now: 50 }
    sql.exec(`CREATE TABLE social_message (
      id TEXT PRIMARY KEY, tenant_id TEXT, channel_id TEXT, author_user_id TEXT, author_name TEXT,
      author_avatar_url TEXT, body TEXT, opencode_message_id TEXT, created_at INTEGER
    )`)
    sql.exec(
      `INSERT INTO social_message(id,tenant_id,channel_id,author_user_id,author_name,body,created_at)
      VALUES ('msg_legacy', ?, ?, ?, 'Alice', 'earlier', 1)`,
      tenantID,
      channelID,
      author.userID,
    )
    SocialEngine.migrateSocialSchema(sql)
    const initial = SocialRecovery.read(sql, channelID)
    expect(initial).toMatchObject({ kind: "snapshot", head: 0, messages: [{ id: "msg_legacy" }] })
    SocialEngine.appendMessage(sql, input)
    SocialEngine.appendMessage(sql, input)
    expect(SocialEngine.appendMessageIdempotent(sql, { ...input, invokeAgent: true }).conflict).toBe(true)
    SocialEngine.appendMessage(sql, { ...input, channelID: other })
    SocialEngine.appendMessage(sql, { ...input, body: "second", clientMessageID: "two", now: 10 })
    SocialEngine.migrateSocialSchema(sql)
    const changes = SocialRecovery.read(sql, channelID, initial)
    expect(changes).toMatchObject({ kind: "changes", head: 2, messages: [{ body: "first" }, { body: "second" }] })
    expect(SocialRecovery.alerts(sql, channelID, initial, 1)).toMatchObject({
      kind: "alerts",
      head: 1,
      messages: [{ body: "first" }],
    })
    expect(SocialRecovery.alerts(sql, channelID, { ...initial, head: 1 }, 2)?.messages.map((m) => m.body)).toEqual([
      "second",
    ])
    expect(SocialRecovery.alerts(sql, channelID, initial, 3)).toBeUndefined()
    expect(SocialRecovery.read(sql, channelID, changes)).toMatchObject({ kind: "changes", messages: [] })
    expect(SocialRecovery.read(sql, other, changes).kind).toBe("snapshot")
    expect(SocialRecovery.read(sql, channelID, { ...changes, head: 3 }).kind).toBe("snapshot")
    const firstMsgID = changes.kind === "changes" ? changes.messages[0]?.id : undefined
    sql.exec("DELETE FROM social_message WHERE channel_id = ? AND sync_seq = 1", channelID)
    expect(SocialRecovery.read(sql, channelID, initial)).toMatchObject({
      kind: "changes",
      messages: [{ body: "second" }],
      vanished: firstMsgID ? [firstMsgID] : [],
      fromHead: 0,
    })
    sql.exec("DELETE FROM social_message_tombstone WHERE channel_id = ?", channelID)
    expect(SocialRecovery.read(sql, channelID, initial).kind).toBe("snapshot")
    SocialEngine.deleteChannel(sql, channelID)
    const reset = SocialRecovery.read(sql, channelID, changes)
    expect(reset).toMatchObject({ kind: "snapshot", head: 0, messages: [] })
    expect(reset.epoch).not.toBe(changes.epoch)
    expect(SocialRecovery.alerts(sql, channelID, initial, 1)).toBeUndefined()
    expect(SocialRecovery.read(sql, other, "head").head).toBe(1)
    const old = SocialRecovery.read(sql, other, "head")
    sql.exec("DELETE FROM social_message WHERE channel_id = ?", other)
    expect(SocialRecovery.read(sql, other, old)).toMatchObject({ kind: "snapshot", head: 0, messages: [] })
  })

  test("limits snapshot size and makes discontinuities explicit", () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)
    const channel = Channel.ID.make("chn_history")
    const initial = SocialRecovery.read(sql, channel, "head")
    sql.exec(
      `INSERT INTO social_message(id, tenant_id, channel_id, author_user_id, author_name, body, created_at)
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2049)
      SELECT 'msg_' || i, 'ten_local', ?, 'usr_alice', 'Alice', 'message', i FROM n`,
      channel,
    )
    const reset = SocialRecovery.read(sql, channel, initial)
    expect(reset.kind).toBe("snapshot")
    if (!("messages" in reset)) throw new Error("expected snapshot")
    expect(reset.messages).toHaveLength(2048)
    expect(reset.messages[0].id).toBe(Channel.MessageID.make("msg_2"))
    expect(reset.head).toBe(2049)
    expect(SocialEngine.listRecentMessages(sql, channel, 100, reset.messages[0]).map((m) => m.id)).toEqual([
      Channel.MessageID.make("msg_1"),
    ])
    expect(SocialRecovery.read(sql, channel, "head")).toMatchObject({ firstID: "msg_1", head: 2049 })
    const alerts = SocialRecovery.alerts(sql, channel, initial, 2049)
    expect(alerts?.messages).toHaveLength(2048)
    expect(alerts?.messages[0].id).toBe(Channel.MessageID.make("msg_2"))
    expect(SocialRecovery.read(sql, channel, reset)).toMatchObject({ kind: "changes", messages: [] })
  })

  test("falls back to a bounded recent window for an oversized contiguous replay", () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)
    const channel = Channel.ID.make("chn_large")
    const before = SocialRecovery.read(sql, channel, "head")
    sql.exec(
      `INSERT INTO social_message(id, tenant_id, channel_id, author_user_id, author_name, body, created_at)
       WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5)
       SELECT 'msg_' || i, 'ten_local', ?, 'usr_alice', 'Alice', ?, i FROM n`,
      channel,
      "🚀".repeat(256 * 1024),
    )
    const page = SocialRecovery.read(sql, channel, before)
    if (page.kind !== "snapshot") throw new Error("expected a snapshot")
    expect(page.messages.map((message) => message.id)).toEqual(
      [3, 4, 5].map((id) => Channel.MessageID.make(`msg_${id}`)),
    )
    expect(page.head).toBe(5)
    const prior = SocialRecovery.earlier(sql, channel, { createdAt: 6, id: "msg_6" }, 100)
    expect(prior.more).toBe(true)
    expect(prior.messages.map((m) => m.id)).toEqual(page.messages.map((m) => m.id))
    const oldest = SocialRecovery.earlier(sql, channel, prior.messages[0], 100)
    expect(oldest.more).toBe(false)
    expect(oldest.messages.map((m) => m.id)).toEqual([Channel.MessageID.make("msg_1"), Channel.MessageID.make("msg_2")])
  })
})
