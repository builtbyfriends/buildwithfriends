import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import type { MemberGate } from "@bwf/core/gateway/member-gate"
import { IssueStore } from "../src/issue/store.js"
import { LinearDocuments } from "../src/linear/documents.js"
import { ProjectStore } from "@bwf/core/project/store"
import { SocialEngine } from "@bwf/core/social/engine"
import { SocialRecovery } from "../src/social/recovery.js"
import { Channel } from "@bwf/schema/channel"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Predicate, Schema } from "effect"
import worker, { TenantSocialDO } from "../src/index.js"
import type { SocialEnv } from "../src/index.js"
import { handleProjectPublicRoute } from "../src/project-routes.js"
import type { SessionWakeInput } from "../src/project-routes.js"
import {
  broadcastPresence,
  deleteChannel,
  handleSocketClose,
  handleSocketMessage,
  sendInitialSnapshot,
  syncChannelSession,
  syncMemberAccess,
} from "../src/protocol.js"
import type { SocialHost, SocialSocket } from "../src/protocol.js"

function fakeDurableObjectId(name: string): DurableObjectId {
  return {
    name,
    toString: () => name,
    equals: (other: DurableObjectId) => other.toString() === name,
  }
}

function noopBinding() {
  return {
    idFromName: fakeDurableObjectId,
    get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
  }
}

function makeTestEnv(overrides?: Partial<SocialEnv>): SocialEnv {
  return {
    SOCIAL_TENANT: noopBinding(),
    OPENCODE_TENANT: noopBinding(),
    ...overrides,
  }
}

function makeTestStorage(sql: SocialEngine.SqlStorageAdapter, kv = new Map<string, MemberGate.StorageValue>()) {
  return {
    sql,
    get: async (key: string): Promise<MemberGate.StorageValue | undefined> => kv.get(key),
    put: async (key: string, value: MemberGate.StorageValue) => {
      kv.set(key, value)
    },
    delete: async (key: string) => kv.delete(key),
  }
}

function toSqlBindings(bindings: ReadonlyArray<unknown>): Array<string | number | null | Uint8Array> {
  return bindings.map((v) => {
    if (v === null || typeof v === "string" || typeof v === "number") return v
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    if (typeof v === "boolean") return v ? 1 : 0
    return v === undefined ? null : String(v)
  })
}

const decodeSocialBatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ events: Schema.Array(Channel.SocialEvent) })),
)

function parseLastBatch(socket: { readonly received: ReadonlyArray<string> }) {
  const last = socket.received.at(-1)
  if (!last) throw new Error("Expected at least one received WebSocket frame")
  return decodeSocialBatch(last)
}

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const statement = db.query<Row, Array<string | number | null | Uint8Array>>(query)
      const params = toSqlBindings(bindings)
      const upper = query.trim().toUpperCase()
      if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
        return { toArray: () => statement.all(...params) }
      }
      statement.run(...params)
      return { toArray: () => [] }
    },
  }
}

function migrateProjectSnapshot(sql: SocialEngine.SqlStorageAdapter): void {
  ProjectStore.migrateProjectSchema(sql)
  IssueStore.migrateIssueSchema(sql)
  LinearDocuments.migrate(sql)
}

function makeSocket(initial: SocialEngine.ConnectionAttachment): SocialSocket & { readonly received: Array<string> } {
  let attachment: object | null = initial
  const received: Array<string> = []
  return {
    received,
    readyState: WebSocket.OPEN,
    send: (message) => {
      received.push(message)
    },
    close: () => {},
    serializeAttachment: (value) => {
      attachment = typeof value === "object" && value !== null ? value : null
    },
    deserializeAttachment: () => attachment,
  }
}

describe("@bwf/chat", () => {
  test("joining and leaving voice works when socket events arrive without the object's name", async () => {
    const tenantID = Tenant.ID.create()
    const userID = User.ID.create()
    const channelID = Channel.ID.create()
    const socket = makeSocket({ userID, name: "Robin", role: "member" })
    socket.serializeAttachment({ tenantID, userID, name: "Robin", role: "member" })
    const sql = sqliteAdapter()
    const owner = new TenantSocialDO(
      {
        id: { toString: () => "unnamed" },
        storage: makeTestStorage(sql),
        blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
        acceptWebSocket: () => {},
        getWebSockets: () => [socket],
      },
      makeTestEnv(),
    )
    const roster = () => {
      const events = socket.received.splice(0).flatMap((frame) => decodeSocialBatch(frame).events)
      const last = events.findLast((event) => event.type === "voice.roster")
      return last?.type === "voice.roster" ? last.participants : undefined
    }

    for (let round = 0; round < 2; round++) {
      await owner.webSocketMessage(socket, JSON.stringify({ type: "voice.join", channelID }))
      expect(roster()).toMatchObject([{ userID, name: "Robin" }])
      await owner.webSocketMessage(socket, JSON.stringify({ type: "voice.leave" }))
      expect(roster()).toEqual([])
    }
  })

  test("a stale status change preserves newer card details and sends no invalidation", async () => {
    const sql = sqliteAdapter()
    ProjectStore.migrateProjectSchema(sql)
    const projectID = "prj_garden"
    const path = `/projects/${projectID}/cards/status`
    const initial = ProjectStore.upsertCard(sql, { projectID, title: "Old title" })
    const id = initial.id
    const updated = ProjectStore.upsertCard(sql, { projectID, id, title: "New title", description: "Keep this" })
    const changes: string[] = []
    const change = (expectedVersion: number, sync = "1") =>
      handleProjectPublicRoute(
        sql,
        new Request(`https://social.internal${path}`, {
          method: "POST",
          headers: { "x-bwf-sync": sync, "x-bwf-tenant-role": "member" },
          body: JSON.stringify({ id, expectedVersion, status: "done" }),
        }),
        path,
        { notifyProjectChanged: (project, kind) => changes.push(`${project}/${kind}`) },
      )
    expect((await change(updated.version, ""))?.status).toBe(404)
    expect((await change(initial.version))?.status).toBe(409)
    expect(ProjectStore.getCard(sql, projectID, id)).toEqual(updated)
    expect(changes).toEqual([])
    expect((await change(updated.version))?.status).toBe(200)
    expect(ProjectStore.getCard(sql, projectID, id)).toMatchObject({
      title: "New title",
      description: "Keep this",
      status: "done",
      version: updated.version + 1,
    })
    expect(changes).toEqual([`${projectID}/cards`])
  })

  test("requires gateway authorization and streams project snapshots past the 4 MiB UTF-8 threshold", async () => {
    const sql = sqliteAdapter()
    migrateProjectSnapshot(sql)
    const projectID = "prj_founders1"
    const path = `/projects/${projectID}/sync`
    const read = (sync: string) =>
      handleProjectPublicRoute(
        sql,
        new Request(`https://social.internal${path}`, { headers: { "x-bwf-sync": sync } }),
        path,
      )
    expect((await read(""))?.status).toBe(404)
    const update = (content: string, expectedVersion: number) =>
      ProjectStore.updateMemory(sql, {
        projectID,
        path: "MEMORY.md",
        content,
        expectedVersion,
        updatedBy: "Alice",
        now: 10,
      })
    expect(update("a", 0).ok).toBe(true)
    const first = await read("1")
    if (!first) throw new Error("Missing project snapshot")
    const bytes = (await first.arrayBuffer()).byteLength
    const size = SocialRecovery.byteLimit - bytes + 1
    const content = "a".repeat(size)
    expect(update(content, 1).ok).toBe(true)
    const full = await read("1")
    expect((await full?.arrayBuffer())?.byteLength).toBe(SocialRecovery.byteLimit)
    const oversized = content.slice(1) + "é"
    expect(update(oversized, 2).ok).toBe(true)
    const streamed = await read("1")
    expect(streamed?.status).toBe(200)
    const body = await streamed?.arrayBuffer()
    expect(body?.byteLength).toBe(SocialRecovery.byteLimit + 1)
    expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({
      projectID,
      memory: [{ content: oversized, version: 3 }],
    })
    expect(update("smaller", 3).ok).toBe(true)
    expect(await (await read("1"))?.json()).toMatchObject({
      projectID,
      issues: [],
      decisions: [],
      status: null,
      threads: [],
      memory: [{ content: "smaller", version: 4 }],
    })
  })

  test("requires complete thread listings and streams large escaped checklists and decision options", async () => {
    const sql = sqliteAdapter()
    migrateProjectSnapshot(sql)
    const projectID = "prj_founders1"
    const path = `/projects/${projectID}/sync`
    const thread = {
      threadID: "thr_live",
      sessionID: "ses_live",
      mode: "readonly" as const,
      title: "Live",
      updatedAt: 1,
    }
    const read = (failure?: "unavailable") =>
      handleProjectPublicRoute(
        sql,
        new Request(`https://social.internal${path}`, { headers: { "x-bwf-sync": "1" } }),
        path,
        { listProjectThreads: async () => failure ?? [thread] },
      )
    expect((await read("unavailable"))?.status).toBe(503)
    const checklist = (text: string) =>
      ProjectStore.upsertThreadChecklist(sql, {
        projectID,
        threadID: thread.threadID,
        sessionID: "ses_old",
        checklist: text,
        now: 2,
      })
    const largeDescription = "題".repeat(200_000)
    ProjectStore.createDecision(sql, {
      projectID,
      sessionID: thread.sessionID,
      question: "Proceed?",
      options: [{ id: "yes", label: "Yes", description: largeDescription }],
    })
    const largeChecklist = '"\n\\'.repeat(600_000)
    checklist(largeChecklist)
    const largeRes = await read()
    expect(largeRes?.status).toBe(200)
    if (!largeRes) throw new Error("Expected snapshot response")
    const parsed = await largeRes.json<{
      threads: Array<{ checklist?: string }>
      decisions: Array<{ options: Array<{ description?: string }> }>
    }>()
    expect(parsed.threads[0]?.checklist).toBe(largeChecklist)
    expect(parsed.decisions[0]?.options[0]?.description).toBe(largeDescription)
    checklist("Done")
    const nextRes = await read()
    if (!nextRes) throw new Error("Expected snapshot response")
    expect((await nextRes.json<{ threads: unknown[] }>()).threads).toEqual([
      { ...thread, updatedAt: 2, checklist: "Done" },
    ])
  })

  test("coordinates multiplayer human chat, OpenCode agent dispatch, RBAC, and voice rosters", async () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const tenantID = Tenant.ID.make("ten_founders1")
    const textChannel = Channel.ID.make("chn_general1")
    const voiceChannel = Channel.ID.make("chn_voice1")

    const aliceSocket = makeSocket({ userID: User.ID.make("usr_alice1"), name: "Alice", role: "owner" })
    const bobSocket = makeSocket({ userID: User.ID.make("usr_bob1"), name: "Bob", role: "member" })
    const viewerSocket = makeSocket({ userID: User.ID.make("usr_view1"), name: "Guest", role: "viewer" })

    const sockets: Array<SocialSocket> = [aliceSocket, bobSocket, viewerSocket]
    const dispatched: Array<{ sessionID: string; payload: SocialEngine.AgentPromptPayload }> = []

    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => sockets,
      dispatchAgentPrompt: async (sessionID, payload) => {
        dispatched.push({ sessionID, payload })
      },
    }

    // Client WebSockets cannot directly mutate channel session bindings; Control Plane is authoritative.
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "channel.bind_session", channelID: textChannel, openCodeSessionID: "ses_spoofed" }),
    )
    expect(SocialEngine.getChannelSession(sql, textChannel)).toBeUndefined()

    // Authoritative Control Plane sync binds the OpenCode session and broadcasts to connected clients.
    syncChannelSession(host, textChannel, "ses_team1")
    expect(SocialEngine.getChannelSession(sql, textChannel)).toBe("ses_team1")

    // Normal human message does not invoke the agent.
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "chat.send", channelID: textChannel, body: "Let's tweak the navbar" }),
    )
    expect(dispatched.length).toBe(0)
    const first = JSON.parse(bobSocket.received.at(-1) ?? "{}").events[0]
    expect(first).toMatchObject({
      type: "chat.message",
      position: { epoch: expect.stringMatching(/^[0-9a-f]{32}$/), head: 1 },
    })

    // Viewer cannot post chat messages or invoke the agent, and receives an explicit delivery error.
    await handleSocketMessage(
      host,
      viewerSocket,
      JSON.stringify({
        type: "chat.send",
        channelID: textChannel,
        body: "@agent drop everything",
        clientMessageID: "cmsg_viewer_1",
      }),
    )
    expect(dispatched.length).toBe(0)
    const viewerErr = parseLastBatch(viewerSocket)
    expect(viewerErr.events[0]?.type).toBe("chat.error")
    if (viewerErr.events[0]?.type === "chat.error") {
      expect(viewerErr.events[0].kind).toBe("delivery")
      expect(viewerErr.events[0].clientMessageID).toBe("cmsg_viewer_1")
    }

    // Bob mentions @agent; message persists, broadcasts, and dispatches verified-author prompt to OpenCode DO.
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({
        type: "chat.send",
        channelID: textChannel,
        body: "@agent make navbar sticky",
        clientMessageID: "cmsg_bob_1",
      }),
    )
    expect(dispatched.length).toBe(1)
    expect(dispatched[0].sessionID).toBe("ses_team1")
    const committed = JSON.parse(aliceSocket.received.at(-1) ?? "{}").events[0]
    expect(committed.position).toEqual({ epoch: first.position.epoch, head: 2 })
    const broadcasts = aliceSocket.received.length
    expect(typeof dispatched[0].payload.text).toBe("string")
    expect(dispatched[0].payload.metadata.bwfAuthor.userID).toBe(User.ID.make("usr_bob1"))

    // Retrying an already-dispatched clientMessageID does not duplicate the message or re-run the agent.
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({
        type: "chat.send",
        channelID: textChannel,
        body: "@agent make navbar sticky",
        clientMessageID: "cmsg_bob_1",
      }),
    )
    expect(dispatched.length).toBe(1)
    expect(aliceSocket.received).toHaveLength(broadcasts)
    const echo = JSON.parse(bobSocket.received.at(-1) ?? "{}").events[0]
    expect(echo).toMatchObject({ type: "chat.message", message: committed.message })
    expect(echo).not.toHaveProperty("position")

    // A retry cannot substitute another message or trigger a different agent command.
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({
        type: "chat.send",
        channelID: textChannel,
        body: "@agent changed content",
        clientMessageID: "cmsg_bob_1",
      }),
    )
    expect(JSON.parse(bobSocket.received.at(-1) ?? "{}").events[0]).toMatchObject({
      type: "chat.error",
      kind: "delivery",
      clientMessageID: "cmsg_bob_1",
    })
    expect(dispatched).toHaveLength(1)
    expect(SocialEngine.listRecentMessages(sql, textChannel)).toHaveLength(2)

    // Rapid identical bursts with fresh clientMessageIDs do not duplicate messages, broadcasts, or agent runs.
    for (const id of ["cmsg_bob_burst_2", "cmsg_bob_burst_3", "cmsg_bob_burst_4"]) {
      await handleSocketMessage(
        host,
        bobSocket,
        JSON.stringify({
          type: "chat.send",
          channelID: textChannel,
          body: "@agent make navbar sticky",
          clientMessageID: id,
        }),
      )
    }
    expect(dispatched).toHaveLength(1)
    expect(aliceSocket.received).toHaveLength(broadcasts)
    expect(SocialEngine.listRecentMessages(sql, textChannel)).toHaveLength(2)

    // Rebinding the channel to a new OpenCode session passes full earlier channel history to the new session.
    syncChannelSession(host, textChannel, "ses_team2")
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({
        type: "chat.send",
        channelID: textChannel,
        body: "@agent summarize our earlier navbar discussion",
        clientMessageID: "cmsg_alice_rebound",
      }),
    )
    expect(dispatched.length).toBe(2)
    expect(dispatched[1].sessionID).toBe("ses_team2")
    expect(String(dispatched[1].payload.text)).toContain("Let's tweak the navbar")

    // Viewer joins voice channel; a newly connected socket receives both presence and active voice rosters immediately.
    await handleSocketMessage(host, viewerSocket, JSON.stringify({ type: "voice.join", channelID: voiceChannel }))
    const lastBeforeLeave = parseLastBatch(aliceSocket)
    expect(lastBeforeLeave.events[0]?.type).toBe("voice.roster")
    if (lastBeforeLeave.events[0]?.type === "voice.roster") {
      expect(lastBeforeLeave.events[0].participants.length).toBe(1)
    }

    const lateJoiner = makeSocket({ userID: User.ID.make("usr_carol1"), name: "Carol", role: "member" })
    sockets.push(lateJoiner)
    broadcastPresence(host, { skipRecipient: lateJoiner })
    sendInitialSnapshot(host, lateJoiner)
    const alicePresenceAfterCarol = parseLastBatch(aliceSocket)
    expect(alicePresenceAfterCarol.events[0]?.type).toBe("presence.updated")
    if (alicePresenceAfterCarol.events[0]?.type === "presence.updated") {
      expect(alicePresenceAfterCarol.events[0].onlineUserIDs).toContain(User.ID.make("usr_carol1"))
    }
    const initialFrame = decodeSocialBatch(lateJoiner.received[0])
    expect(initialFrame.events[0]?.type).toBe("sync.heads")
    if (initialFrame.events[0]?.type === "sync.heads") {
      expect(initialFrame.events[0].channels).toContainEqual({
        channelID: textChannel,
        epoch: expect.stringMatching(/^[0-9a-f]{32}$/),
        head: SocialEngine.listRecentMessages(sql, textChannel).length,
      })
    }
    await handleSocketMessage(host, lateJoiner, JSON.stringify({ type: "sync.check" }))
    expect(decodeSocialBatch(lateJoiner.received[1])).toEqual(initialFrame)
    expect(initialFrame.events.some((e) => e.type === "presence.updated")).toBe(true)
    expect(
      initialFrame.events.some(
        (e) => e.type === "voice.roster" && e.channelID === voiceChannel && e.participants.length === 1,
      ),
    ).toBe(true)

    sockets.splice(sockets.indexOf(lateJoiner), 1)
    sockets.splice(sockets.indexOf(viewerSocket), 1)
    await handleSocketClose(host, viewerSocket)
    const afterLeave = parseLastBatch(aliceSocket)
    expect(afterLeave.events[0]?.type).toBe("presence.updated")
    if (afterLeave.events[0]?.type === "presence.updated") {
      expect(afterLeave.events[0].onlineUserIDs).toEqual([User.ID.make("usr_alice1"), User.ID.make("usr_bob1")])
    }

    const bob = User.ID.make("usr_bob1")
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "voice.join", channelID: voiceChannel }))
    await syncMemberAccess(host, bob, "viewer", "prepare")
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "chat.send", channelID: textChannel, body: "blocked" }),
    )
    expect(parseLastBatch(bobSocket).events[0]?.type).toBe("chat.error")
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "chat.send", channelID: textChannel, body: "during" }),
    )
    const duringEvent = parseLastBatch(bobSocket).events[0]
    expect(duringEvent?.type === "chat.message" ? duringEvent.message.body : undefined).toBe("during")
    sendInitialSnapshot(host, bobSocket)
    expect(parseLastBatch(bobSocket).events).toMatchObject([
      { type: "sync.heads" },
      { type: "read.state" },
      { type: "presence.updated", onlineUserIDs: ["usr_alice1", "usr_bob1"] },
      { type: "presence.people", whole: true },
      { type: "voice.roster", participants: [{ userID: bob }] },
    ])
    await syncMemberAccess(host, bob, "viewer")

    // Between prepare and commit (even if commit never arrives), both
    // directions are blocked. A queued command must not restore presence.
    await syncMemberAccess(host, bob, null, "prepare")
    expect(parseLastBatch(aliceSocket).events).toMatchObject([
      { type: "presence.updated", onlineUserIDs: ["usr_alice1"] },
      { type: "presence.people", whole: false, people: [{ userID: "usr_bob1", online: false }] },
      { type: "voice.roster", channelID: voiceChannel, participants: [], floorState: "idle", aiRaisedHand: false },
    ])
    const count = SocialEngine.listRecentMessages(sql, textChannel).length
    const received = bobSocket.received.length
    broadcastPresence(host)
    const beforeCommands = aliceSocket.received.length
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "typing.set", channelID: textChannel, typing: true }),
    )
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "voice.join", channelID: voiceChannel }))
    expect(aliceSocket.received).toHaveLength(beforeCommands)
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "sync.check" }))
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "chat.send", channelID: textChannel, body: "late" }),
    )
    expect(SocialEngine.listRecentMessages(sql, textChannel)).toHaveLength(count)
    expect(bobSocket.received).toHaveLength(received)
    await syncMemberAccess(host, User.ID.make("usr_bob1"), null)
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "sync.check" }))
    broadcastPresence(host)
    expect(bobSocket.received).toHaveLength(received)
    sendInitialSnapshot(host, aliceSocket)
    const finalPresence = parseLastBatch(aliceSocket).events.find((event) => event.type === "presence.updated")
    expect(finalPresence?.type === "presence.updated" ? finalPresence.onlineUserIDs : undefined).toEqual([
      User.ID.make("usr_alice1"),
    ])

    // Deleting a channel forgets its messages and binding, and tells connected clients to drop it.
    deleteChannel(host, textChannel)
    expect(SocialEngine.getChannelSession(sql, textChannel)).toBeUndefined()
    expect(SocialEngine.listRecentMessages(sql, textChannel)).toEqual([])
    const afterDelete = parseLastBatch(aliceSocket)
    expect(afterDelete.events).toEqual([{ type: "channel.deleted", channelID: textChannel }])
  })

  test("keeps who a message mentions, in the broadcast and in history", async () => {
    const sql = sqliteAdapter()
    // A space from before mentions gets the column on its next start.
    SocialEngine.migrateSocialSchema(sql)
    sql.exec("ALTER TABLE social_message DROP COLUMN mentions")
    SocialEngine.migrateSocialSchema(sql)

    const channelID = Channel.ID.make("chn_general1")
    const alice = makeSocket({ userID: User.ID.make("usr_alice1"), name: "Alice", role: "owner" })
    const bob = makeSocket({ userID: User.ID.make("usr_bob1"), name: "Bob Ray", role: "member" })
    const host: SocialHost = {
      tenantID: Tenant.ID.make("ten_founders1"),
      sql,
      getSockets: () => [alice, bob],
      dispatchAgentPrompt: async () => {},
    }
    const mention = { userID: User.ID.make("usr_bob1"), name: "Bob Ray" }
    const send = (body: string, mentions?: ReadonlyArray<unknown>) =>
      handleSocketMessage(host, alice, JSON.stringify({ type: "chat.send", channelID, body, mentions }))
    const latest = () => {
      const event = parseLastBatch(bob).events[0]
      if (!event || event.type !== "chat.message") throw new Error("Expected chat.message")
      return event.message
    }

    // Naming someone twice is one mention whatever the case, and someone the text leaves out is none.
    await send("@Bob Ray can you look, @bob ray?", [mention, mention, { userID: "usr_carol1", name: "Carol" }])
    expect(latest().mentions).toEqual([mention])

    await send("No one in particular")
    expect(latest()).not.toHaveProperty("mentions")

    expect(SocialEngine.listRecentMessages(sql, channelID).map((message) => message.mentions)).toEqual([
      [{ userID: User.ID.make("usr_bob1"), name: "Bob Ray" }],
      undefined,
    ])
  })

  test("BWF-3170 & BWF-3184: handles direct member thread lifecycle routes and structured decision wake dispatch", async () => {
    const sql = sqliteAdapter()
    ProjectStore.migrateProjectSchema(sql)

    const changed: Array<{ readonly projectID: string; readonly resource: string }> = []
    const wakes: Array<SessionWakeInput> = []
    const steered: Array<{
      readonly projectID: string
      readonly sessionID: string
      readonly note: string
      readonly authorUserID: string
    }> = []
    const stopped: Array<{ readonly projectID: string; readonly sessionID: string }> = []

    const hooks = {
      notifyProjectChanged: (projectID: string, resource: string) => {
        changed.push({ projectID, resource })
      },
      wakeSession: async (input: SessionWakeInput) => {
        wakes.push(input)
      },
      steerProjectThread: async (input: {
        readonly projectID: string
        readonly sessionID: string
        readonly note: string
        readonly authorUserID: string
      }) => {
        if (input.sessionID !== "ses_mem_1") return false
        steered.push(input)
        return true
      },
      stopProjectThread: async (input: { readonly projectID: string; readonly sessionID: string }) => {
        if (input.sessionID !== "ses_mem_1") return false
        stopped.push(input)
        return true
      },
      sideQueryProjectThread: async (input: {
        readonly projectID: string
        readonly sessionID: string
        readonly question: string
        readonly from: string
      }) =>
        input.sessionID === "ses_mem_1"
          ? { sessionID: input.sessionID, text: `Answer for ${input.from}: green`, tokens: { input: 10, output: 5 } }
          : undefined,
    }

    const memberHeaders = {
      "content-type": "application/json",
      "x-bwf-tenant-role": "member",
      "x-bwf-user-id": "usr_alice1",
      "x-bwf-user-name": "Alice",
    }

    // Only the project's coordinator starts threads, so no member can.
    const startRes = await handleProjectPublicRoute(
      sql,
      new Request("https://social.internal/projects/prj_1/threads", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ title: "Build auth", brief: "Add OAuth callback" }),
      }),
      "/projects/prj_1/threads",
      hooks,
    )
    expect(startRes).toBeUndefined()

    // Steer, stop, and side-query routes.
    const steerRes = await handleProjectPublicRoute(
      sql,
      new Request("https://social.internal/projects/prj_1/threads/ses_mem_1/steer", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ note: "Use PKCE" }),
      }),
      "/projects/prj_1/threads/ses_mem_1/steer",
      hooks,
    )
    expect(steerRes?.status).toBe(200)
    expect(steered).toEqual([
      { projectID: "prj_1", sessionID: "ses_mem_1", note: "Use PKCE", authorUserID: "usr_alice1" },
    ])

    const steerMissing = await handleProjectPublicRoute(
      sql,
      new Request("https://social.internal/projects/prj_1/threads/ses_missing/steer", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ note: "Nope" }),
      }),
      "/projects/prj_1/threads/ses_missing/steer",
      hooks,
    )
    expect(steerMissing?.status).toBe(404)

    const stopRes = await handleProjectPublicRoute(
      sql,
      new Request("https://social.internal/projects/prj_1/threads/ses_mem_1/stop", {
        method: "POST",
        headers: memberHeaders,
      }),
      "/projects/prj_1/threads/ses_mem_1/stop",
      hooks,
    )
    expect(stopRes?.status).toBe(200)
    expect(stopped).toEqual([{ projectID: "prj_1", sessionID: "ses_mem_1" }])

    const sqRes = await handleProjectPublicRoute(
      sql,
      new Request("https://social.internal/projects/prj_1/threads/ses_mem_1/side-query", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ question: "Are tests passing?" }),
      }),
      "/projects/prj_1/threads/ses_mem_1/side-query",
      hooks,
    )
    expect(sqRes?.status).toBe(200)
    expect(await sqRes!.json()).toEqual({
      sessionID: "ses_mem_1",
      text: "Answer for usr_alice1: green",
      tokens: { input: 10, output: 5 },
    })

    // Decision answer dispatches a structured SessionWakeInput to the coordinator.
    const decision = ProjectStore.createDecision(sql, {
      projectID: "prj_1",
      sessionID: "ses_coord_1",
      question: "Deploy to staging?",
      options: [{ id: "yes", label: "Deploy now" }],
    })
    const answerRes = await handleProjectPublicRoute(
      sql,
      new Request(`https://social.internal/projects/prj_1/decisions/${decision.id}/answer`, {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ optionID: "yes" }),
      }),
      `/projects/prj_1/decisions/${decision.id}/answer`,
      hooks,
    )
    expect(answerRes?.status).toBe(200)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      sessionID: "ses_coord_1",
      reason: "decision",
      userID: "usr_alice1",
      messageID: decision.id,
    })
    expect(wakes[0]?.body).toContain('Decision "Deploy to staging?" answered by Alice')
    expect(wakes[0]?.body).not.toContain("<wake")

    // An answer in the person's own words is as good as an option, and stays saved when the bot can't be woken.
    const open = ProjectStore.createDecision(sql, {
      projectID: "prj_1",
      sessionID: "ses_gone",
      question: "Which day?",
      options: [{ id: "mon", label: "Monday" }],
    })
    const ownWords = await handleProjectPublicRoute(
      sql,
      new Request(`https://social.internal/projects/prj_1/decisions/${open.id}/answer`, {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ text: "Friday, after lunch" }),
      }),
      `/projects/prj_1/decisions/${open.id}/answer`,
      {
        ...hooks,
        wakeSession: async () => {
          throw new Error("No such session")
        },
      },
    )
    expect(ownWords?.status).toBe(200)
    expect(await ownWords!.json()).toMatchObject({ status: "answered", resolution: "Friday, after lunch" })
  })

  test("a reply from the inbox reaches its thread's session, and one that fails goes back to its item", async () => {
    const sql = sqliteAdapter()
    const tenantID = Tenant.ID.create()
    const userID = User.ID.create()
    const steered: Array<unknown> = []
    const changes: Array<unknown> = []
    const owner = new TenantSocialDO(
      {
        id: { toString: () => tenantID, name: tenantID },
        storage: makeTestStorage(sql),
        blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
        acceptWebSocket: () => {},
        getWebSockets: () => [],
      },
      makeTestEnv({
        OPENCODE_TENANT: {
          idFromName: fakeDurableObjectId,
          get: () => ({
            fetch: async (request: Request) => {
              const input = await request.json<{ readonly sessionID: string }>()
              steered.push(input)
              return new Response(null, { status: input.sessionID === "ses_real" ? 200 : 404 })
            },
          }),
        },
        USER_HUB: {
          idFromName: fakeDurableObjectId,
          get: () => ({
            fetch: async (request: Request) => {
              if (request.url.endsWith("/attention/action")) changes.push(await request.json())
              return Response.json({})
            },
          }),
        },
      }),
    )
    SocialEngine.upsertMember(sql, userID, "member", "Alice")
    ProjectStore.upsertThreadChecklist(sql, {
      projectID: "prj_1",
      threadID: "thd_1",
      sessionID: "ses_real",
      checklist: "Import",
    })
    const reply = (threadID: string, attentionID: string, ago: number) =>
      ProjectStore.scheduleOutboundAction(sql, {
        tenantID,
        actorUserID: userID,
        actionKind: "reply",
        attentionID,
        threadID,
        payload: { text: "Keep both", project_id: "prj_1", author: { name: "Alice", role: "member" } },
        now: Date.now() - ago,
      })
    reply("thd_1", "att_1", 60_000)
    reply("ses_gone", "att_2", 50_000)

    await owner.alarm()

    expect(steered).toMatchObject([
      { sessionID: "ses_real", note: "Keep both", authorUserID: userID },
      { sessionID: "ses_gone" },
    ])
    expect(changes).toEqual([
      { id: "att_1", action: "set_bucket", bucket: "in_progress" },
      { id: "att_2", action: "set_draft", draft_text: "Keep both" },
    ])
  })

  test("chat.edit, chat.delete, chat.react, channel.read, typing name, and voice channel delete cleanup", async () => {
    const tenantID = Tenant.ID.create()
    const channelID = Channel.ID.create()
    const voiceChannelID = Channel.ID.create()
    const aliceID = User.ID.create()
    const bobID = User.ID.create()
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const aliceSocket = makeSocket({ userID: aliceID, name: "Alice", role: "member" })
    const bobSocket = makeSocket({ userID: bobID, name: "Bob", role: "owner" })
    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => [aliceSocket, bobSocket],
      dispatchAgentPrompt: async () => {},
    }
    const drain = (socket: ReturnType<typeof makeSocket>) =>
      socket.received.splice(0).flatMap((frame) => decodeSocialBatch(frame).events)

    // Typing includes sender display name.
    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "typing.set", channelID, typing: true }))
    expect(drain(bobSocket)).toEqual([
      { type: "typing.updated", channelID, userID: aliceID, name: "Alice", typing: true },
    ])
    expect(drain(aliceSocket)).toEqual([])

    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "hello world" }))
    const sent = drain(aliceSocket).find((event) => event.type === "chat.message")
    expect(sent?.type).toBe("chat.message")
    if (!sent || sent.type !== "chat.message") throw new Error("expected chat.message")
    const messageID = sent.message.id
    drain(bobSocket)

    // Initial snapshot reports 1 unread for Bob and 0 for Alice (own message).
    sendInitialSnapshot(host, bobSocket)
    const bobSnapshot = drain(bobSocket).find((event) => event.type === "read.state")
    expect(bobSnapshot).toEqual({
      type: "read.state",
      channels: [{ channelID, lastReadSeq: 0, unreadCount: 1 }],
    })
    sendInitialSnapshot(host, aliceSocket)
    const aliceSnapshot = drain(aliceSocket).find((event) => event.type === "read.state")
    expect(aliceSnapshot).toEqual({
      type: "read.state",
      channels: [{ channelID, lastReadSeq: 0, unreadCount: 0 }],
    })

    // Bob marks channel read -> read.updated sent only to Bob's sockets.
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 1, unreadCount: 0 }])
    expect(drain(aliceSocket)).toEqual([])

    // Bob cannot edit Alice's message; Alice can.
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "chat.edit", channelID, messageID, body: "hijack" }),
    )
    expect(drain(bobSocket)[0]?.type).toBe("chat.error")
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "chat.edit", channelID, messageID, body: "hello edited" }),
    )
    const updated = drain(bobSocket).find((event) => event.type === "chat.updated")
    expect(updated?.type).toBe("chat.updated")
    if (updated?.type === "chat.updated") {
      expect(updated.message.body).toBe("hello edited")
      expect(typeof updated.message.editedAt).toBe("number")
    }
    drain(aliceSocket)

    // Reactions toggle on and off and hydrate on reads & recovery.
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "chat.react", channelID, messageID, emoji: "👍" }),
    )
    expect(drain(aliceSocket)).toEqual([
      { type: "chat.reaction", channelID, messageID, emoji: "👍", userID: bobID, added: true },
    ])
    drain(bobSocket)
    const recent = SocialEngine.listRecentMessages(sql, channelID)
    expect(recent[0]?.reactions).toEqual([{ emoji: "👍", userIDs: [bobID] }])
    const recovered = SocialRecovery.read(sql, channelID)
    expect(recovered.kind).toBe("snapshot")
    if (recovered.kind === "snapshot") {
      expect(recovered.messages[0]?.editedAt).toBeDefined()
      expect(recovered.messages[0]?.reactions).toEqual([{ emoji: "👍", userIDs: [bobID] }])
    }
    await handleSocketMessage(
      host,
      bobSocket,
      JSON.stringify({ type: "chat.react", channelID, messageID, emoji: "👍" }),
    )
    expect(drain(aliceSocket)).toEqual([
      { type: "chat.reaction", channelID, messageID, emoji: "👍", userID: bobID, added: false },
    ])
    drain(bobSocket)

    // Owner (channel.manage) can delete Alice's message; recovery still succeeds cleanly.
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "chat.delete", channelID, messageID }))
    expect(drain(aliceSocket)).toEqual([{ type: "chat.deleted", channelID, messageID }])
    drain(bobSocket)
    expect(SocialEngine.listRecentMessages(sql, channelID)).toEqual([])
    const afterDelete = SocialRecovery.read(sql, channelID)
    expect(afterDelete.kind).toBe("snapshot")

    // Deleting a voice channel clears voiceChannelID on live sockets and emits empty voice.roster + channel.deleted.
    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "voice.join", channelID: voiceChannelID }))
    drain(aliceSocket)
    drain(bobSocket)
    deleteChannel(host, voiceChannelID)
    expect(drain(bobSocket)).toEqual([
      { type: "voice.roster", channelID: voiceChannelID, participants: [] },
      { type: "channel.deleted", channelID: voiceChannelID },
    ])
    const aliceAttachment = aliceSocket.deserializeAttachment()
    expect(
      Predicate.hasProperty(aliceAttachment, "voiceChannelID") ? aliceAttachment.voiceChannelID : undefined,
    ).toBeUndefined()
  })

  test("PATCH /internal/channels/:channelID broadcasts channel.updated", async () => {
    const tenantID = Tenant.ID.create()
    const userID = User.ID.create()
    const channelID = Channel.ID.create()
    const socket = makeSocket({ userID, name: "Alice", role: "owner" })
    socket.serializeAttachment({ tenantID, userID, name: "Alice", role: "owner" })
    const sql = sqliteAdapter()
    const owner = new TenantSocialDO(
      {
        id: { toString: () => tenantID, name: tenantID },
        storage: makeTestStorage(sql),
        blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
        acceptWebSocket: () => {},
        getWebSockets: () => [socket],
      },
      makeTestEnv(),
    )
    const updatedChannel = new Channel.Info({
      id: channelID,
      tenantID,
      slug: Slug.make("renamed"),
      name: "Renamed",
      kind: "text",
      createdAt: 1000,
      updatedAt: 2000,
    })
    const res = await owner.fetch(
      new Request(`https://social.internal/internal/channels/${channelID}`, {
        method: "PATCH",
        headers: { "x-bwf-tenant-id": tenantID, "content-type": "application/json" },
        body: JSON.stringify(updatedChannel),
      }),
    )
    expect(res.status).toBe(200)
    const events = socket.received.flatMap((frame) => decodeSocialBatch(frame).events)
    expect(events).toEqual([
      { type: "channel.updated", channel: expect.objectContaining({ id: channelID, name: "Renamed" }) },
    ])
  })

  test("resets read state when deleting the last message in a channel and upgrades existing empty-channel triggers", async () => {
    const tenantID = Tenant.ID.create()
    const channelID = Channel.ID.create()
    const aliceID = User.ID.create()
    const bobID = User.ID.create()
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    // Simulate an older schema whose social_message_empty trigger only cleared social_channel_sync.
    sql.exec(`DROP TRIGGER IF EXISTS social_message_empty`)
    sql.exec(`CREATE TRIGGER social_message_empty AFTER DELETE ON social_message
      WHEN NOT EXISTS (SELECT 1 FROM social_message WHERE channel_id = OLD.channel_id)
      BEGIN DELETE FROM social_channel_sync WHERE channel_id = OLD.channel_id; END`)

    // Running migration again upgrades the trigger idempotently.
    SocialEngine.migrateSocialSchema(sql)
    SocialEngine.migrateSocialSchema(sql)

    const aliceSocket = makeSocket({ userID: aliceID, name: "Alice", role: "member" })
    const bobSocket = makeSocket({ userID: bobID, name: "Bob", role: "owner" })
    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => [aliceSocket, bobSocket],
      dispatchAgentPrompt: async () => {},
    }
    const drain = (socket: ReturnType<typeof makeSocket>) =>
      socket.received.splice(0).flatMap((frame) => decodeSocialBatch(frame).events)

    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 1" }))
    const first = drain(aliceSocket).find((event) => event.type === "chat.message")
    if (!first || first.type !== "chat.message") throw new Error("expected first chat.message")

    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 2" }))
    const second = drain(aliceSocket).find((event) => event.type === "chat.message")
    if (!second || second.type !== "chat.message") throw new Error("expected second chat.message")
    drain(bobSocket)

    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 2, unreadCount: 0 }])

    // Deleting both messages retires the epoch and clears stale read markers.
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "chat.delete", channelID, messageID: first.message.id }),
    )
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "chat.delete", channelID, messageID: second.message.id }),
    )
    drain(aliceSocket)
    drain(bobSocket)

    // Posting a new message in the fresh epoch (sync_seq = 1) must appear as unread for Bob.
    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "fresh msg" }))
    drain(aliceSocket)
    drain(bobSocket)

    expect(SocialEngine.listReadStates(sql, bobID)).toEqual([{ channelID, lastReadSeq: 0, unreadCount: 1 }])
    sendInitialSnapshot(host, bobSocket)
    const snapshot = drain(bobSocket).find((event) => event.type === "read.state")
    expect(snapshot).toEqual({
      type: "read.state",
      channels: [{ channelID, lastReadSeq: 0, unreadCount: 1 }],
    })
  })

  test("clamps channel.read seq to [0, head] while preserving monotonicity", async () => {
    const tenantID = Tenant.ID.create()
    const channelID = Channel.ID.create()
    const aliceID = User.ID.create()
    const bobID = User.ID.create()
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const aliceSocket = makeSocket({ userID: aliceID, name: "Alice", role: "member" })
    const bobSocket = makeSocket({ userID: bobID, name: "Bob", role: "member" })
    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => [aliceSocket, bobSocket],
      dispatchAgentPrompt: async () => {},
    }
    const drain = (socket: ReturnType<typeof makeSocket>) =>
      socket.received.splice(0).flatMap((frame) => decodeSocialBatch(frame).events)

    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 1" }))
    drain(aliceSocket)
    drain(bobSocket)

    // Future seq is clamped to current head (1) so subsequent messages are not hidden.
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID, seq: 999999 }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 1, unreadCount: 0 }])

    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 2" }))
    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 3" }))
    await handleSocketMessage(host, aliceSocket, JSON.stringify({ type: "chat.send", channelID, body: "msg 4" }))
    drain(aliceSocket)
    drain(bobSocket)

    expect(SocialEngine.listReadStates(sql, bobID)).toEqual([{ channelID, lastReadSeq: 1, unreadCount: 3 }])

    // Advance to seq 2, then verify lower/negative seq does not regress lastReadSeq.
    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID, seq: 2 }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 2, unreadCount: 2 }])

    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID, seq: 1 }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 2, unreadCount: 2 }])

    await handleSocketMessage(host, bobSocket, JSON.stringify({ type: "channel.read", channelID, seq: -5 }))
    expect(drain(bobSocket)).toEqual([{ type: "read.updated", channelID, lastReadSeq: 2, unreadCount: 2 }])
  })

  test("enforces TenantSocialDO epoch-fenced voice authority, secret auth, SQLite re-hydration, and AI turn broadcasts", async () => {
    const sql = sqliteAdapter()

    const kv = new Map<string, MemberGate.StorageValue>()
    const tenantID = Tenant.ID.make("ten_voice1")
    const channelID = Channel.ID.make("chn_voice1")
    const aliceID = User.ID.make("usr_alice1")
    const bobID = User.ID.make("usr_bob1")
    const signingSecret = "super-secret-voice-key"

    const sockets: Array<SocialSocket> = []
    const env = makeTestEnv({
      SOCIAL_TENANT: {
        idFromName: fakeDurableObjectId,
        get: () => ({ fetch: (req: Request) => doInstance.fetch(req) }),
      },
      OPENCODE_TENANT: {
        idFromName: fakeDurableObjectId,
        get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
      },
      VOICE_SIGNING_SECRET: signingSecret,
    })

    const makeDO = (): TenantSocialDO => {
      const ctx = {
        id: { toString: () => tenantID, name: tenantID },
        storage: makeTestStorage(sql, kv),
        blockConcurrencyWhile: async (cb: () => Promise<void>) => cb(),
        acceptWebSocket: (ws: SocialSocket) => {
          sockets.push(ws)
        },
        getWebSockets: () => sockets,
      }
      return new TenantSocialDO(ctx, env)
    }

    let doInstance: TenantSocialDO = makeDO()

    // 1. Worker /internal/voice/* rejects missing/bad secret (401) and missing/invalid tenant (400).
    const noSecret = await worker.fetch(new Request("https://social.internal/internal/voice/rooms"), env)
    expect(noSecret.status).toBe(401)

    const badSecret = await worker.fetch(
      new Request("https://social.internal/internal/voice/rooms", {
        headers: { "x-bwf-voice-secret": "wrong", "x-bwf-tenant-id": tenantID },
      }),
      env,
    )
    expect(badSecret.status).toBe(401)

    const noTenant = await worker.fetch(
      new Request("https://social.internal/internal/voice/rooms", {
        headers: { "x-bwf-voice-secret": signingSecret },
      }),
      env,
    )
    expect(noTenant.status).toBe(400)

    const callWorker = (path: string, method: "GET" | "POST", body?: unknown) =>
      worker.fetch(
        new Request(`https://social.internal${path}`, {
          method,
          headers: {
            "x-bwf-voice-secret": signingSecret,
            "x-bwf-tenant-id": tenantID,
            ...(body === undefined ? null : { "content-type": "application/json" }),
          },
          ...(body === undefined ? null : { body: JSON.stringify(body) }),
        }),
        env,
      )

    // Empty rooms initially; GET specific room returns 404.
    const emptyRooms = await (await callWorker("/internal/voice/rooms", "GET")).json()
    expect(emptyRooms).toEqual({ rooms: [] })
    expect((await callWorker(`/internal/voice/rooms/${channelID}`, "GET")).status).toBe(404)

    // Connect Alice's WebSocket observer to capture live broadcasts.
    const aliceSocket = makeSocket({ userID: aliceID, name: "Alice", role: "owner" })
    sockets.push(aliceSocket)

    // 2. Join via internal HTTP allocates monotonic SSRC & issues resume token.
    const joinAlice = await callWorker(`/internal/voice/rooms/${channelID}/join`, "POST", {
      userID: aliceID,
      name: "Alice",
      role: "owner",
      sfuID: "sfu-primary-1",
      sfuEndpoint: "127.0.0.1:50000",
      homeNodeID: "gw-local-1",
    })
    expect(joinAlice.status).toBe(200)
    const joinAliceBody = await joinAlice.json<{
      epoch: number
      member: SocialEngine.VoiceMemberSnapshot
      room: SocialEngine.VoiceRoomSnapshot
    }>()
    expect(joinAliceBody.epoch).toBe(1)
    expect(joinAliceBody.member.ssrc).toBe(10000)
    expect(joinAliceBody.member.resumeToken).toBeDefined()

    // Bob joins with expectedEpoch=1 -> epoch=2, ssrc=10001.
    const joinBob = await callWorker(`/internal/voice/rooms/${channelID}/join`, "POST", {
      userID: bobID,
      name: "Bob",
      role: "member",
      expectedEpoch: 1,
    })
    expect(joinBob.status).toBe(200)
    const joinBobBody = await joinBob.json<{
      epoch: number
      member: SocialEngine.VoiceMemberSnapshot
    }>()
    expect(joinBobBody.epoch).toBe(2)
    expect(joinBobBody.member.ssrc).toBe(10001)

    // 3. Stale expectedEpoch on /floor returns 409 Conflict with authoritative snapshot.
    const staleFloor = await callWorker(`/internal/voice/rooms/${channelID}/floor`, "POST", {
      expectedEpoch: 1,
      floorState: "human_speaking",
      floorHolderUserID: aliceID,
    })
    expect(staleFloor.status).toBe(409)
    const conflictBody = await staleFloor.json<{
      conflict: boolean
      currentEpoch: number
      room: SocialEngine.VoiceRoomSnapshot
    }>()
    expect(conflictBody.conflict).toBe(true)
    expect(conflictBody.currentEpoch).toBe(2)
    expect(conflictBody.room.members).toHaveLength(2)

    // Valid floor update with expectedEpoch=2 succeeds (epoch=3).
    const validFloor = await callWorker(`/internal/voice/rooms/${channelID}/floor`, "POST", {
      expectedEpoch: 2,
      floorState: "human_speaking",
      floorHolderUserID: aliceID,
      allocateMigrationID: true,
    })
    expect(validFloor.status).toBe(200)
    const floorBody = await validFloor.json<{ epoch: number; room: SocialEngine.VoiceRoomSnapshot }>()
    expect(floorBody.epoch).toBe(3)
    expect(floorBody.room.floorHolderSSRC).toBe(10000)
    expect(floorBody.room.migrationID).toBe(1)

    // 4. Simulated DO eviction / restart: new TenantSocialDO instance re-hydrates from SQLite.
    doInstance = makeDO()
    const hydratedRooms = await (await callWorker("/internal/voice/rooms", "GET")).json()
    expect(hydratedRooms).toMatchObject({
      rooms: [{ channelID, epoch: 3, floorHolderUserID: aliceID, migrationID: 1 }],
    })

    // Bob transient leave -> resume with invalid token -> 401 -> resume with valid token -> 200.
    const transientLeave = await callWorker(`/internal/voice/rooms/${channelID}/leave`, "POST", {
      userID: bobID,
      explicit: false,
      expectedEpoch: 3,
    })
    expect(transientLeave.status).toBe(200)

    const badResume = await callWorker(`/internal/voice/rooms/${channelID}/resume`, "POST", {
      resumeToken: "rtok_wrong",
    })
    expect(badResume.status).toBe(401)

    const goodResume = await callWorker(`/internal/voice/rooms/${channelID}/resume`, "POST", {
      resumeToken: joinBobBody.member.resumeToken,
      homeNodeID: "gw-local-2",
    })
    expect(goodResume.status).toBe(200)
    const resumeBody = await goodResume.json<{ epoch: number; member: SocialEngine.VoiceMemberSnapshot }>()
    expect(resumeBody.epoch).toBe(5)
    expect(resumeBody.member.ssrc).toBe(10001)

    // 5. WebSocket commands: push_to_address, ai.invite, floor.claim/release, ai.dismiss + ai-event HTTP.
    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => sockets,
      dispatchAgentPrompt: async () => {},
    }
    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "voice.push_to_address", channelID, active: true }),
    )
    const ptaFrame = JSON.parse(aliceSocket.received.at(-1) ?? "{}")
    expect(ptaFrame.events[0]).toMatchObject({
      type: "voice.push_to_address",
      channelID,
      userID: aliceID,
      ssrc: 10000,
      active: true,
      epoch: 6,
    })

    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "voice.ai.invite", channelID, aiID: "bwf-ai-1", model: "gemini-live-1" }),
    )
    const inviteRoom = await (await callWorker(`/internal/voice/rooms/${channelID}`, "GET")).json()
    expect(inviteRoom).toMatchObject({
      epoch: 7,
      aiInvited: true,
    })

    // AI events from ai_bridge.blood broadcast voice.ai_thought, voice.ai_hand, voice.floor.
    const thoughtRes = await callWorker(`/internal/voice/rooms/${channelID}/ai-event`, "POST", {
      type: "thought",
      aiID: "bwf-ai-1",
      turnEpoch: 1,
      turnID: 4,
      thoughtText: "Waiting for explicit turn.",
      confidence: 0.72,
      timestampMs: 1700000000000,
    })
    expect(thoughtRes.status).toBe(200)

    const handRes = await callWorker(`/internal/voice/rooms/${channelID}/ai-event`, "POST", {
      type: "raise_hand",
      aiID: "bwf-ai-1",
      turnEpoch: 1,
      topic: "Index hint",
      confidence: 0.89,
      raised: true,
      timestampMs: 1700000000100,
      expectedEpoch: 7,
    })
    expect(handRes.status).toBe(200)

    const bargeRes = await callWorker(`/internal/voice/rooms/${channelID}/ai-event`, "POST", {
      type: "speculative_barge_in",
      phase: "pause_duck",
      speakerUserID: aliceID,
      speakerSSRC: 10000,
      expectedEpoch: 8,
    })
    expect(bargeRes.status).toBe(200)

    await handleSocketMessage(
      host,
      aliceSocket,
      JSON.stringify({ type: "voice.ai.dismiss", channelID, aiID: "bwf-ai-1" }),
    )
    const afterDismiss = await (await callWorker(`/internal/voice/rooms/${channelID}`, "GET")).json()
    expect(afterDismiss).toMatchObject({
      epoch: 10,
      aiInvited: false,
      aiRaisedHand: false,
    })

    // Every emitted SocialEvent across all received batches decodes against Channel.SocialEvent.
    const decodeEvent = Schema.decodeUnknownOption(Channel.SocialEvent)
    const allEvents = aliceSocket.received.flatMap((raw) => decodeSocialBatch(raw).events)
    expect(allEvents.some((ev) => ev.type === "voice.ai_thought")).toBe(true)
    expect(allEvents.some((ev) => ev.type === "voice.ai_hand")).toBe(true)
    expect(allEvents.some((ev) => ev.type === "voice.floor")).toBe(true)
    allEvents.forEach((ev) => {
      expect(decodeEvent(ev)._tag).toBe("Some")
    })

    // WebSocket close cleans up WS-joined voice member from SQLite when socket had voiceChannelID.
    const carolSocket = makeSocket({ userID: User.ID.make("usr_carol1"), name: "Carol", role: "member" })
    sockets.push(carolSocket)
    await handleSocketMessage(host, carolSocket, JSON.stringify({ type: "voice.join", channelID }))
    expect(SocialEngine.getVoiceMember(sql, channelID, "usr_carol1")?.connected).toBe(true)
    sockets.splice(sockets.indexOf(carolSocket), 1)
    await handleSocketClose(host, carolSocket)
    expect(SocialEngine.getVoiceMember(sql, channelID, "usr_carol1")).toBeUndefined()
  })

  test("everyone learns where a person is, when they are away and when they were last here", async () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)
    const sockets: Array<ReturnType<typeof makeSocket>> = []
    const host: SocialHost = {
      tenantID: Tenant.ID.make("ten_people1"),
      sql,
      getSockets: () => sockets,
      dispatchAgentPrompt: async () => {},
    }
    const [alice, bob] = [User.ID.make("usr_alice1"), User.ID.make("usr_bob1")]
    SocialEngine.upsertMember(sql, bob, "member")
    const aliceSocket = makeSocket({ userID: alice, name: "Alice", role: "member" })
    const laptop = makeSocket({ userID: bob, name: "Bob", role: "member" })
    const phone = makeSocket({ userID: bob, name: "Bob", role: "member" })
    sockets.push(aliceSocket, laptop, phone)
    const say = (socket: SocialSocket, place: string | null, away = false) =>
      handleSocketMessage(host, socket, JSON.stringify({ type: "presence.set", place, away }))
    const told = () => parseLastBatch(aliceSocket).events.find((event) => event.type === "presence.people")

    await say(laptop, "channel:ch_1")
    expect(told()).toEqual({
      type: "presence.people",
      whole: false,
      people: [{ userID: bob, online: true, place: "channel:ch_1" }],
    })
    // Nothing new, so nothing is sent. What is too long is refused.
    const quiet = aliceSocket.received.length
    await say(laptop, "channel:ch_1")
    await say(laptop, "x".repeat(257))
    expect(aliceSocket.received).toHaveLength(quiet)

    // A cursor or a voice room doesn't lose the place.
    await handleSocketMessage(host, laptop, JSON.stringify({ type: "cursor.page", page: "issues" }))
    await handleSocketMessage(host, laptop, JSON.stringify({ type: "cursor.page", page: null }))
    await handleSocketMessage(host, laptop, JSON.stringify({ type: "voice.join", channelID: "chn_voice1" }))
    await handleSocketMessage(host, laptop, JSON.stringify({ type: "voice.leave" }))

    // Away at one of two windows is still here. Away at both is away.
    await say(phone, null, true)
    expect(told()).toMatchObject({ people: [{ userID: bob, online: true, place: "channel:ch_1" }] })
    await say(laptop, "channel:ch_1", true)
    expect(told()).toMatchObject({ people: [{ online: true, awaySince: expect.any(Number) }] })

    sockets.splice(sockets.indexOf(phone), 1)
    await handleSocketClose(host, phone)
    expect(told()).toMatchObject({ people: [{ userID: bob, online: true }] })
    sockets.splice(sockets.indexOf(laptop), 1)
    await handleSocketClose(host, laptop)
    const gone = { userID: bob, online: false, lastSeen: expect.any(Number) }
    expect(told()).toMatchObject({ whole: false, people: [gone] })

    sendInitialSnapshot(host, aliceSocket)
    expect(told()).toMatchObject({ whole: true, people: [{ userID: alice, online: true }, gone] })
    await syncMemberAccess(host, bob, null)
    sendInitialSnapshot(host, aliceSocket)
    expect(told()).toEqual({ type: "presence.people", whole: true, people: [{ userID: alice, online: true }] })
  })

  test("cursor events fan out only to peers on the same page and clean up on switch or close", async () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)
    const tenantID = Tenant.ID.make("ten_cursor1")
    const sockets: Array<ReturnType<typeof makeSocket>> = []
    const host: SocialHost = {
      tenantID,
      sql,
      getSockets: () => sockets,
      dispatchAgentPrompt: async () => {},
    }

    const alice = makeSocket({ userID: User.ID.make("usr_alice1"), name: "Alice", role: "member" })
    const bob = makeSocket({ userID: User.ID.make("usr_bob1"), name: "Bob", role: "viewer" })
    const carol = makeSocket({ userID: User.ID.make("usr_carol1"), name: "Carol", role: "member" })
    sockets.push(alice, bob, carol)

    // Bob subscribes to channel:ch_1 without moving; Carol is on another page.
    await handleSocketMessage(host, bob, JSON.stringify({ type: "cursor.page", page: "channel:ch_1" }))
    await handleSocketMessage(host, carol, JSON.stringify({ type: "cursor.page", page: "issues" }))
    expect(alice.received).toHaveLength(0)

    // Alice moves on channel:ch_1 with an anchor; only Bob receives it.
    await handleSocketMessage(
      host,
      alice,
      JSON.stringify({
        type: "cursor.move",
        page: "channel:ch_1",
        x: 0.42,
        y: 128.5,
        anchor: "msg_1",
        ax: 0.25,
        ay: 0.75,
      }),
    )
    expect(alice.received).toHaveLength(0)
    expect(carol.received).toHaveLength(0)
    expect(parseLastBatch(bob).events).toEqual([
      {
        type: "cursor.updated",
        page: "channel:ch_1",
        userID: User.ID.make("usr_alice1"),
        name: "Alice",
        x: 0.42,
        y: 128.5,
        anchor: "msg_1",
        ax: 0.25,
        ay: 0.75,
      },
    ])

    // Alice switches to issues -> Bob gets cursor.left on channel:ch_1.
    await handleSocketMessage(host, alice, JSON.stringify({ type: "cursor.page", page: "issues" }))
    expect(parseLastBatch(bob).events).toEqual([
      {
        type: "cursor.left",
        page: "channel:ch_1",
        userID: User.ID.make("usr_alice1"),
      },
    ])

    // Alice disconnects while on issues -> Carol gets cursor.left on issues.
    sockets.splice(sockets.indexOf(alice), 1)
    await handleSocketClose(host, alice)
    const carolEvents = carol.received.flatMap((raw) => decodeSocialBatch(raw).events)
    expect(carolEvents).toContainEqual({
      type: "cursor.left",
      page: "issues",
      userID: User.ID.make("usr_alice1"),
    })
  })

  test("deduplicates case-insensitive duplicate labels and groups before creating unique indexes", () => {
    const sql = sqliteAdapter()
    sql.exec(`
      CREATE TABLE issue_label_group (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        exclusive INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE issue_label (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#6b7280',
        group_id TEXT REFERENCES issue_label_group(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL
      )
    `)
    sql.exec(`INSERT INTO issue_label_group (id, name, created_at) VALUES (?, ?, ?)`, "grp111aaa", "Priority", 1)
    sql.exec(`INSERT INTO issue_label_group (id, name, created_at) VALUES (?, ?, ?)`, "grp222bbb", "priority", 2)
    sql.exec(`INSERT INTO issue_label (id, name, created_at) VALUES (?, ?, ?)`, "lbl111aaa", "Bug", 1)
    sql.exec(`INSERT INTO issue_label (id, name, created_at) VALUES (?, ?, ?)`, "lbl222bbb", "bug", 2)

    IssueStore.migrateIssueSchema(sql)

    const groups = sql
      .exec<{ readonly id: string; readonly name: string }>(`SELECT id, name FROM issue_label_group ORDER BY rowid`)
      .toArray()
    expect(groups).toEqual([
      { id: "grp111aaa", name: "Priority" },
      { id: "grp222bbb", name: "priority (grp222)" },
    ])
    const labels = sql
      .exec<{ readonly id: string; readonly name: string }>(`SELECT id, name FROM issue_label ORDER BY rowid`)
      .toArray()
    expect(labels).toEqual([
      { id: "lbl111aaa", name: "Bug" },
      { id: "lbl222bbb", name: "bug (lbl222)" },
    ])
  })

  test("POST /issues/reset requires tenant.manage, purges archived issues, renumbers active keys from 1, and resets counter", async () => {
    const sql = sqliteAdapter()
    IssueStore.migrateIssueSchema(sql)

    const a = IssueStore.createIssue(sql, { title: "Old 1", keyPrefix: "BWF", now: 100 })
    const b = IssueStore.createIssue(sql, { title: "Old 2", keyPrefix: "BWF", now: 200 })
    const c = IssueStore.createIssue(sql, { title: "Keep 1", keyPrefix: "BWF", now: 300 })
    const d = IssueStore.createIssue(sql, { title: "Keep 2", keyPrefix: "BWF", now: 400 })
    if (!a.ok || !b.ok || !c.ok || !d.ok) throw new Error("expected creates to succeed")

    IssueStore.deleteIssue(sql, a.issue.id, { mode: "archive", expectedVersion: a.issue.version, now: 500 })
    IssueStore.deleteIssue(sql, b.issue.id, { mode: "archive", expectedVersion: b.issue.version, now: 501 })

    const { handleIssuePublicRoute } = await import("../src/issue-routes.js")
    const { LinearStore } = await import("../src/linear/store.js")
    const resetURL = new URL("https://social.internal/issues/reset")
    const forbidden = await handleIssuePublicRoute(
      sql,
      new Request(resetURL, {
        method: "POST",
        headers: { "x-bwf-tenant-role": "member" },
      }),
      resetURL,
      { keyPrefix: "BWF" },
    )
    expect(forbidden?.status).toBe(403)

    LinearStore.migrate(sql)
    LinearStore.saveConnection(sql, {
      authorization: "lin_api_test",
      workspaceID: "org_1",
      workspace: "Build Lab",
      workspaceURL: "https://linear.app/build-lab",
      state: "connected",
      team: { id: "team_1", key: "BWF", name: "BWF" },
      connectedAt: 550,
      sendExisting: false,
      imported: 0,
      total: 0,
      pulledAt: 0,
      pushedSeq: 0,
      projectsChanged: false,
      membersReadAt: 0,
      opened: [],
      failures: 0,
    })
    const linearBlocked = await handleIssuePublicRoute(
      sql,
      new Request(resetURL, {
        method: "POST",
        headers: { "x-bwf-tenant-role": "owner" },
      }),
      resetURL,
      { keyPrefix: "BWF" },
    )
    expect(linearBlocked?.status).toBe(409)
    LinearStore.disconnect(sql)

    let notifiedSeq = 0
    const res = await handleIssuePublicRoute(
      sql,
      new Request(resetURL, {
        method: "POST",
        headers: { "x-bwf-tenant-role": "owner" },
      }),
      resetURL,
      {
        keyPrefix: "BWF",
        notifyIssuesChanged: (seq) => {
          notifiedSeq = seq
        },
      },
    )
    expect(res?.status).toBe(200)
    const body = await res?.json()
    expect(body).toMatchObject({
      ok: true,
      purgedCount: 2,
      renumberedCount: 2,
      nextSeq: 2,
      syncSeq: notifiedSeq,
    })
    expect(notifiedSeq).toBeGreaterThan(0)

    const listed = IssueStore.listIssues(sql, { includeArchived: true })
    expect(
      listed.issues.map((i) => ({ key: i.key, title: i.title })).sort((x, y) => x.key.localeCompare(y.key)),
    ).toEqual([
      { key: "BWF-1", title: "Keep 1" },
      { key: "BWF-2", title: "Keep 2" },
    ])

    const next = IssueStore.createIssue(sql, { title: "Next after reset", keyPrefix: "BWF", now: 600 })
    if (!next.ok) throw new Error("expected next create to succeed")
    expect(next.issue.key).toBe("BWF-3")
  })
})
