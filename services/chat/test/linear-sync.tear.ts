import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt"
import { IssueStore } from "../src/issue/store.js"
import { LinearDocuments } from "../src/linear/documents.js"
import { LinearStore } from "../src/linear/store.js"
import { LinearSync } from "../src/linear/sync.js"
import type { SocialEngine } from "@bwf/core/social/engine"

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

type Action =
  | { readonly kind: "connect" }
  | { readonly kind: "choose-team"; readonly teamID: string }
  | { readonly kind: "create-issue"; readonly seq: number }
  | { readonly kind: "open-issue"; readonly index: number }
  | { readonly kind: "wake"; readonly offsetMs: number }
  | { readonly kind: "disconnect" }

interface App {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly closeDb: () => void
  readonly memory: LinearSync.Memory
  readonly issueIDs: string[]
  now: number
}

interface Snap {
  readonly connected: boolean
  readonly state: string | null
  readonly teamID: string | null
  readonly nextAt: number | null
  readonly openedCount: number
}

const syncHost = host<App, Action, { readonly ok: boolean }, Snap>({
  open() {
    const { sql, close } = sqliteAdapter()
    IssueStore.migrateIssueSchema(sql)
    LinearStore.migrate(sql)
    LinearDocuments.migrate(sql)
    return {
      sql,
      closeDb: close,
      memory: { openedAt: new Map() },
      issueIDs: [],
      now: 1_700_000_000_000,
    }
  },

  async act(app, action) {
    app.now += 1_000
    if (action.kind === "connect") {
      LinearStore.saveConnection(app.sql, {
        authorization: "Bearer lin_test",
        workspaceID: "ws_1",
        workspace: "BWF",
        workspaceURL: "https://linear.app/bwf",
        state: "choosing_team",
        connectedAt: app.now,
        sendExisting: true,
        imported: 0,
        total: 0,
        pulledAt: 0,
        pushedSeq: 0,
        projectsChanged: false,
        membersReadAt: 0,
        opened: [],
        failures: 0,
      })
      return { ok: true }
    }
    if (action.kind === "choose-team") {
      const hostObj: LinearSync.Host = {
        sql: app.sql,
        endpoint: {
          url: "https://api.linear.app",
          fetch: async () =>
            new Response(
              JSON.stringify({
                data: {
                  viewer: { id: "usr_lin_1", name: "Zack", displayName: "Zack" },
                  organization: { id: "ws_1", name: "BWF", urlKey: "bwf" },
                  teams: {
                    nodes: [
                      { id: "team_a", key: "BWF", name: "Build", issueCount: 3 },
                      { id: "team_b", key: "OPS", name: "Ops", issueCount: 1 },
                    ],
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
        clientID: undefined,
        directory: {
          members: async () => [],
          projects: async () => [],
          createProject: async () => {
            throw new Error("unused")
          },
          updateProject: async () => {},
        },
        memory: app.memory,
        online: () => true,
        issuesChanged: () => {},
        projectsChanged: () => {},
        documentsChanged: () => {},
        statusChanged: () => {},
      }
      const ok = await LinearSync.chooseTeam(hostObj, action.teamID, app.now)
      return { ok }
    }
    if (action.kind === "create-issue") {
      const created = IssueStore.createIssue(app.sql, { title: `Issue ${action.seq}` })
      if (created.ok) app.issueIDs.push(created.issue.id)
      return { ok: created.ok }
    }
    if (action.kind === "open-issue") {
      const id = app.issueIDs[action.index]
      if (!id) return { ok: false }
      return { ok: LinearSync.opened(app.sql, app.memory, id, app.now) }
    }
    if (action.kind === "wake") {
      return { ok: LinearSync.wake(app.sql, app.now + action.offsetMs) }
    }
    LinearStore.disconnect(app.sql)
    app.memory.openedAt.clear()
    return { ok: true }
  },

  observe(app) {
    const conn = LinearStore.connection(app.sql)
    return {
      connected: conn !== undefined,
      state: conn?.state ?? null,
      teamID: conn?.team?.id ?? null,
      nextAt: conn?.nextAt ?? null,
      openedCount: conn?.opened.length ?? 0,
    }
  },

  close(app) {
    app.closeDb()
  },
})

interface State {
  seq: number
  connected: boolean
  teamID: string | null
  issueCount: number
}

export default test<Action, State, { sync: typeof syncHost }>({
  id: "linear-sync-lifecycle",
  hosts: { sync: syncHost },
  maxSteps: 16,
  state: () => ({ seq: 1, connected: false, teamID: null, issueCount: 0 }),

  choices(w) {
    const out: ReturnType<typeof choice<Action>>[] = [
      choice<Action>({ kind: "create-issue", seq: w.state.seq }),
      choice<Action>({ kind: "wake", offsetMs: 5_000 }),
      choice<Action>({ kind: "wake", offsetMs: 60_000 }),
    ]
    if (!w.state.connected) {
      out.push(choice<Action>({ kind: "connect" }))
    } else {
      out.push(
        choice<Action>({ kind: "choose-team", teamID: "team_a" }),
        choice<Action>({ kind: "choose-team", teamID: "team_b" }),
        choice<Action>({ kind: "disconnect" }),
      )
    }
    for (let i = 0; i < w.state.issueCount && i < 2; i++) {
      out.push(choice<Action>({ kind: "open-issue", index: i }))
    }
    return out
  },

  act(w, action) {
    w.hosts.sync.send(action)
  },

  reply(w, sent, rawReply) {
    const action = sent.action
    const ok =
      typeof rawReply === "object" && rawReply !== null && "ok" in rawReply && typeof rawReply.ok === "boolean"
        ? rawReply.ok
        : false
    if (action.kind === "connect") {
      w.state.connected = true
      w.state.teamID = null
      return
    }
    if (action.kind === "disconnect") {
      w.state.connected = false
      w.state.teamID = null
      return
    }
    if (action.kind === "create-issue") {
      w.state.seq += 1
      w.state.issueCount += 1
      return
    }
    if (action.kind === "choose-team") {
      if (w.state.connected) {
        assert(ok, "choose-team-succeeds-when-connected")
        w.state.teamID = action.teamID
      }
      return
    }
    if (action.kind === "wake" && !w.state.connected) {
      assert(!ok, "wake-noop-when-disconnected")
    }
  },

  check(w) {
    const snap = w.snapshots.sync
    expect(snap.connected, "connection-state-matches").toEqual(w.state.connected)
    expect(snap.teamID, "team-id-matches").toEqual(w.state.teamID)
    if (!snap.connected) {
      assert(snap.nextAt === null && snap.openedCount === 0, "disconnected-clears-sync-state")
    }
  },
})
