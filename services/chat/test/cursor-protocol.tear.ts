import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { assert, choice, host, test } from "@anomaly/tear/mbt"
import { SocialEngine } from "@bwf/core/social/engine"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Schema } from "effect"
import { handleSocketClose, handleSocketMessage, readAttachment, syncMemberAccess } from "../src/protocol.js"
import type { SocialHost, SocialSocket, SocketAttachment } from "../src/protocol.js"

const decodeBatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ events: Schema.Array(Channel.SocialEvent) })),
)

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

function sqliteAdapter(): { readonly sql: SocialEngine.SqlStorageAdapter; readonly close: () => void } {
  const db = new Database(":memory:")
  return {
    sql: {
      exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
        const statement = db.query<Row, SQLQueryBindings[]>(query)
        const params = bindings.map(toSqlBinding)
        if (/^\s*SELECT\b/i.test(query)) {
          return { toArray: () => statement.all(...params) }
        }
        statement.run(...params)
        return { toArray: () => [] }
      },
    },
    close: () => db.close(),
  }
}

interface TestSocket extends SocialSocket {
  readonly id: string
  readonly userID: User.ID
  readyState: number
  attachment: SocketAttachment | null
  received: Array<string>
}

function makeSocket(id: string, userID: User.ID, name: string, role: Tenant.Role): TestSocket {
  const sock: TestSocket = {
    id,
    userID,
    readyState: WebSocket.OPEN,
    attachment: { tenantID: Tenant.ID.make("ten_tearcur1"), userID, name, role },
    received: [],
    send(message: string) {
      this.received.push(message)
    },
    close() {
      this.readyState = WebSocket.CLOSED
    },
    serializeAttachment(value: SocketAttachment | null) {
      this.attachment = value
    },
    deserializeAttachment() {
      return this.attachment
    },
  }
  return sock
}

const PAGES = ["channel:chn_1", "issues"] as const
const VOICE_CH = Channel.ID.make("chn_voice1")

type Action =
  | { readonly kind: "page"; readonly peer: number; readonly page: string | null }
  | { readonly kind: "move"; readonly peer: number; readonly page: string; readonly x: number; readonly y: number }
  | { readonly kind: "leave"; readonly peer: number }
  | { readonly kind: "voice_join"; readonly peer: number }
  | { readonly kind: "voice_leave"; readonly peer: number }
  | { readonly kind: "revoke"; readonly peer: number }
  | { readonly kind: "close"; readonly peer: number }

interface App {
  readonly host: SocialHost
  readonly closeDb: () => void
  readonly sockets: Array<TestSocket>
  readonly alive: Array<boolean>
  readonly expectedPage: Array<string | null>
  readonly stepLog: Array<string>
}

type Snap = {
  readonly alive: boolean[]
  readonly actualPages: (string | null)[]
  readonly expectedPages: (string | null)[]
  readonly violation: string | null
}

function drainEvents(sockets: ReadonlyArray<TestSocket>): ReadonlyArray<ReadonlyArray<Channel.SocialEvent>> {
  return sockets.map((s) => {
    const raw = s.received.splice(0, s.received.length)
    return raw.flatMap((frame) => decodeBatch(frame).events)
  })
}

const cursorHost = host<App, Action, { readonly violation: string | null }, Snap>({
  open: () => {
    const { sql, close } = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)
    const sockets = [
      makeSocket("alice", User.ID.make("usr_alice1"), "Alice", "member"),
      makeSocket("bob", User.ID.make("usr_bob1"), "Bob", "viewer"),
      makeSocket("carol", User.ID.make("usr_carol1"), "Carol", "member"),
    ]
    const socialHost: SocialHost = {
      tenantID: Tenant.ID.make("ten_tearcur1"),
      sql,
      getSockets: () => sockets.filter((s) => s.readyState === WebSocket.OPEN),
      dispatchAgentPrompt: async () => {},
    }
    return {
      host: socialHost,
      closeDb: close,
      sockets,
      alive: [true, true, true],
      expectedPage: [null, null, null],
      stepLog: [],
    }
  },
  act: async (app, action) => {
    drainEvents(app.sockets)
    const sock = app.sockets[action.peer]
    if (!sock || !app.alive[action.peer]) return { violation: null }

    const prevPage = app.expectedPage[action.peer]
    let violation: string | null = null

    if (action.kind === "page") {
      await handleSocketMessage(app.host, sock, JSON.stringify({ type: "cursor.page", page: action.page }))
      app.expectedPage[action.peer] = action.page
      const batches = drainEvents(app.sockets)
      if (prevPage !== null && prevPage !== action.page) {
        app.sockets.forEach((other, idx) => {
          if (idx === action.peer || !app.alive[idx]) return
          const gotLeft =
            batches[idx]?.some((e) => e.type === "cursor.left" && e.page === prevPage && e.userID === sock.userID) ??
            false
          const shouldGet = app.expectedPage[idx] === prevPage
          if (gotLeft !== shouldGet) {
            violation = `page switch: peer ${other.id} gotLeft=${gotLeft} expected=${shouldGet} on ${prevPage}`
          }
        })
      }
    } else if (action.kind === "move") {
      await handleSocketMessage(
        app.host,
        sock,
        JSON.stringify({ type: "cursor.move", page: action.page, x: action.x, y: action.y }),
      )
      app.expectedPage[action.peer] = action.page
      const batches = drainEvents(app.sockets)
      app.sockets.forEach((other, idx) => {
        if (!app.alive[idx]) return
        const gotUpdated =
          batches[idx]?.some(
            (e) => e.type === "cursor.updated" && e.page === action.page && e.userID === sock.userID,
          ) ?? false
        const shouldGet = idx !== action.peer && app.expectedPage[idx] === action.page
        if (gotUpdated !== shouldGet) {
          violation = `move: peer ${other.id} gotUpdated=${gotUpdated} expected=${shouldGet} on ${action.page}`
        }
      })
    } else if (action.kind === "leave") {
      await handleSocketMessage(app.host, sock, JSON.stringify({ type: "cursor.leave" }))
      const batches = drainEvents(app.sockets)
      if (prevPage !== null) {
        app.sockets.forEach((other, idx) => {
          if (idx === action.peer || !app.alive[idx]) return
          const gotLeft =
            batches[idx]?.some((e) => e.type === "cursor.left" && e.page === prevPage && e.userID === sock.userID) ??
            false
          const shouldGet = app.expectedPage[idx] === prevPage
          if (gotLeft !== shouldGet) {
            violation = `leave: peer ${other.id} gotLeft=${gotLeft} expected=${shouldGet} on ${prevPage}`
          }
        })
      }
    } else if (action.kind === "voice_join") {
      await handleSocketMessage(app.host, sock, JSON.stringify({ type: "voice.join", channelID: VOICE_CH }))
    } else if (action.kind === "voice_leave") {
      await handleSocketMessage(app.host, sock, JSON.stringify({ type: "voice.leave", channelID: VOICE_CH }))
    } else if (action.kind === "revoke") {
      await syncMemberAccess(app.host, sock.userID, null, "commit")
      app.alive[action.peer] = false
      app.expectedPage[action.peer] = null
      const batches = drainEvents(app.sockets)
      if (prevPage !== null) {
        app.sockets.forEach((other, idx) => {
          if (idx === action.peer || !app.alive[idx]) return
          const gotLeft =
            batches[idx]?.some((e) => e.type === "cursor.left" && e.page === prevPage && e.userID === sock.userID) ??
            false
          const shouldGet = app.expectedPage[idx] === prevPage
          if (gotLeft !== shouldGet) {
            violation = `revoke: peer ${other.id} gotLeft=${gotLeft} expected=${shouldGet} on ${prevPage}`
          }
        })
      }
    } else if (action.kind === "close") {
      sock.readyState = WebSocket.CLOSED
      await handleSocketClose(app.host, sock)
      app.alive[action.peer] = false
      app.expectedPage[action.peer] = null
      const batches = drainEvents(app.sockets)
      if (prevPage !== null) {
        app.sockets.forEach((other, idx) => {
          if (idx === action.peer || !app.alive[idx]) return
          const gotLeft =
            batches[idx]?.some((e) => e.type === "cursor.left" && e.page === prevPage && e.userID === sock.userID) ??
            false
          const shouldGet = app.expectedPage[idx] === prevPage
          if (gotLeft !== shouldGet) {
            violation = `close: peer ${other.id} gotLeft=${gotLeft} expected=${shouldGet} on ${prevPage}`
          }
        })
      }
    }

    if (violation) app.stepLog.push(violation)
    return { violation }
  },
  observe: (app) => ({
    alive: [...app.alive],
    actualPages: app.sockets.map((s, i) => (app.alive[i] ? (readAttachment(s)?.cursorPage ?? null) : null)),
    expectedPages: [...app.expectedPage],
    violation: app.stepLog.at(-1) ?? null,
  }),
  close: (app) => app.closeDb(),
})

export default test({
  id: "cursor-protocol-invariants",
  hosts: { social: cursorHost },
  maxSteps: 14,
  choices: (w) => {
    const snap = w.snapshots.social
    const actions: Array<Action> = []
    for (let peer = 0; peer < snap.alive.length; peer++) {
      if (!snap.alive[peer]) continue
      for (const page of PAGES) {
        actions.push({ kind: "page", peer, page })
        actions.push({ kind: "move", peer, page, x: 0.25 + peer * 0.2, y: 0.5 })
      }
      actions.push({ kind: "page", peer, page: null })
      actions.push({ kind: "leave", peer })
      actions.push({ kind: "voice_join", peer })
      actions.push({ kind: "voice_leave", peer })
      actions.push({ kind: "revoke", peer })
      actions.push({ kind: "close", peer })
    }
    return actions.map((a) => choice(a))
  },
  act(w, action) {
    w.hosts.social.send(action)
  },
  check(w) {
    const snap = w.snapshots.social
    assert(snap.violation === null, `protocol-invariant-violated: ${snap.violation ?? ""}`)
    for (let i = 0; i < snap.alive.length; i++) {
      if (!snap.alive[i]) continue
      assert(
        snap.actualPages[i] === snap.expectedPages[i],
        `peer-${i}-cursorPage-drifted: actual=${snap.actualPages[i]} expected=${snap.expectedPages[i]}`,
      )
    }
  },
})
