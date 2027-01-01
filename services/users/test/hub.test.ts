import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { HubEngine } from "@bwf/core/hub/engine"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Hub } from "@bwf/schema/hub"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { greet, handleMessage, publish } from "../src/protocol.js"
import type { HubHost, HubSocket, HubSocketAttachment } from "../src/protocol.js"

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Hub.ServerFrame))
const tenantID = Tenant.ID.make("ten_founders1")

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new Error(`Unsupported SQLite binding type: ${typeof value}`)
}

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const statement = db.query<Row, Array<SQLQueryBindings>>(query)
      const params = bindings.map(toSqlBinding)
      const upper = query.trim().toUpperCase()
      if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
        return { toArray: () => statement.all(...params) }
      }
      statement.run(...params)
      return { toArray: () => [] }
    },
  }
}

function makeSocket(): HubSocket & { readonly frames: () => Array<Hub.ServerFrame> } {
  let attachment: HubSocketAttachment | undefined
  const received: Array<string> = []
  return {
    frames: () => received.map((text) => decodeFrame(text)),
    send: (message) => {
      received.push(message)
    },
    serializeAttachment: (value) => {
      attachment = value
    },
    deserializeAttachment: () => attachment,
  }
}

function makeHost(): HubHost & { readonly sockets: Array<HubSocket> } {
  const sql = sqliteAdapter()
  HubEngine.migrate(sql)
  const sockets: Array<HubSocket> = []
  return { sql, sockets, getSockets: () => sockets, now: () => 1_000 }
}

const roleChanged = (role: Tenant.Role): Hub.Payload => ({ type: "tenant.role_changed", tenantID, role })

describe("@bwf/users", () => {
  test("replays missed events after the cursor, then delivers live ones", () => {
    const host = makeHost()
    publish(host, [roleChanged("member"), roleChanged("admin")])

    const socket = makeSocket()
    host.sockets.push(socket)
    greet(host, socket)
    const hello = socket.frames()[0]
    expect(hello).toMatchObject({ type: "hello", head: 2 })
    if (hello?.type !== "hello") throw new Error("expected hello")

    // Not resumed yet: a live event must wait for the replay.
    publish(host, [roleChanged("viewer")])
    expect(socket.frames()).toHaveLength(1)

    handleMessage(host, socket, JSON.stringify({ type: "resume", epoch: hello.epoch, after: 1 }))
    const replayed = socket.frames().slice(1)
    expect(replayed).toEqual([
      {
        type: "events",
        events: [
          { seq: 2, id: expect.any(String), at: 1_000, payload: roleChanged("admin") },
          { seq: 3, id: expect.any(String), at: 1_000, payload: roleChanged("viewer") },
        ],
      },
      { type: "live", head: 3 },
    ])

    publish(host, [roleChanged("owner")])
    expect(socket.frames().at(-1)).toEqual({
      type: "events",
      events: [{ seq: 4, id: expect.any(String), at: 1_000, payload: roleChanged("owner") }],
    })
  })

  test("asks for a snapshot when the cursor cannot be resumed", () => {
    const host = makeHost()
    publish(host, [roleChanged("member")])
    const socket = makeSocket()
    host.sockets.push(socket)
    greet(host, socket)
    const epoch = HubEngine.epoch(host.sql)

    handleMessage(host, socket, JSON.stringify({ type: "resume", after: 0 }))
    handleMessage(host, socket, JSON.stringify({ type: "resume", epoch: "ep_other", after: 1 }))
    handleMessage(host, socket, JSON.stringify({ type: "resume", epoch, after: 9 }))
    expect(socket.frames().slice(1)).toEqual([
      { type: "resync", epoch, head: 1 },
      { type: "resync", epoch, head: 1 },
      { type: "resync", epoch, head: 1 },
    ])

    // A resynced socket stays out of live delivery until it resumes from its snapshot.
    publish(host, [roleChanged("admin")])
    expect(socket.frames()).toHaveLength(4)
    handleMessage(host, socket, JSON.stringify({ type: "resume", epoch, after: 1 }))
    expect(socket.frames().at(-1)).toEqual({ type: "live", head: 2 })
  })

  test("answers pings and ignores frames it cannot read", () => {
    const host = makeHost()
    const socket = makeSocket()
    greet(host, socket)
    handleMessage(host, socket, "not json")
    handleMessage(host, socket, JSON.stringify({ type: "ping" }))
    expect(socket.frames().slice(1)).toEqual([{ type: "pong" }])
  })

  test("leases personal outbound actions, fences stale claims, and blocks cancel while processing", () => {
    const host = makeHost()
    const action = HubEngine.schedulePersonalOutboundAction(host.sql, {
      actor_user_id: "usr_1",
      action_kind: "reply",
      payload: { text: "ping" },
      undoWindowMs: 5_000,
      now: 1_000,
    })

    const first = HubEngine.claimDuePersonalOutboundActions(host.sql, 6_000, 60_000)
    expect(first).toHaveLength(1)
    expect(first[0]?.status).toBe("processing")
    expect(first[0]?.claimed_at).toBe(6_000)

    expect(HubEngine.claimDuePersonalOutboundActions(host.sql, 10_000, 60_000)).toHaveLength(0)
    expect(HubEngine.cancelPersonalOutboundAction(host.sql, action.id, 2_000).ok).toBe(false)

    const reclaimed = HubEngine.claimDuePersonalOutboundActions(host.sql, 66_000, 60_000)
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0]?.claimed_at).toBe(66_000)

    expect(HubEngine.recordPersonalOutboundAuditResult(host.sql, action.id, { dispatched: true }, 6_000, 66_001)).toBe(
      false,
    )
    expect(HubEngine.recordPersonalOutboundAuditResult(host.sql, action.id, { dispatched: true }, 66_000, 66_002)).toBe(
      true,
    )
    const final = HubEngine.getPersonalOutboundAction(host.sql, action.id)
    expect(final?.status).toBe("executed")
    expect(final?.executed_at).toBe(66_002)
  })
})
