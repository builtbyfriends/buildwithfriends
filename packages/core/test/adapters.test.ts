import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { SocialEngine } from "@bwf/core/social/engine"
import { TenantBlobStore } from "@bwf/core/storage/r2-blob-store"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect } from "effect"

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
      const statement = db.query<Row, SQLQueryBindings[]>(query)
      const params = bindings.map(toSqlBinding)
      const trimmed = query.trim().toUpperCase()
      if (trimmed.startsWith("SELECT")) {
        return { toArray: () => statement.all(...params) }
      }
      statement.run(...params)
      return { toArray: () => [] }
    },
  }
}

describe("TenantBlobStore", () => {
  test("isolates blobs by tenant prefix and supports range reads and deletion", async () => {
    const bucket = TenantBlobStore.memoryObjectBucket()
    const layer = TenantBlobStore.bucketLayer(bucket)
    const tenantA = Tenant.ID.make("ten_alpha1")
    const tenantB = Tenant.ID.make("ten_beta1")
    const bytes = new TextEncoder().encode("hello-multiplayer-world")

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const blobs = yield* TenantBlobStore.Service
        const staged = yield* blobs.stage(tenantA, bytes, { contentType: "text/plain" })
        const slice = yield* blobs.read(tenantA, staged.hash, { offset: 6, length: 11 })
        const crossTenantExit = yield* Effect.exit(blobs.read(tenantB, staged.hash))
        yield* blobs.remove(tenantA, staged.hash)
        const afterDelete = yield* blobs.head(tenantA, staged.hash)
        return { staged, slice, crossTenantExit, afterDelete }
      }).pipe(Effect.provide(layer)),
    )

    expect(outcome.staged.key).toBe(`${tenantA}/blobs/${outcome.staged.hash}`)
    expect(new TextDecoder().decode(outcome.slice.bytes)).toBe("multiplayer")
    expect(outcome.crossTenantExit._tag).toBe("Failure")
    expect(outcome.afterDelete).toBeUndefined()
  })
})

describe("AgentSandbox", () => {
  test("derives a deterministic DNS-safe sandbox ID per tenant and workspace", () => {
    const tenantID = Tenant.ID.make("ten_founders1")
    const id = AgentSandbox.sandboxID(tenantID, "wrk_Site_Main")
    expect(id).toMatch(/^wrk-site-main-[a-z0-9]+-ten-founders1$/)
    expect(AgentSandbox.sandboxID(tenantID, "wrk_Site_Main")).toBe(id)
    expect(AgentSandbox.sandboxID(tenantID, "wrk_site_main")).not.toBe(id)
  })
})

describe("SocialEngine", () => {
  test("persists channel messages, binds OpenCode sessions, detects agent mentions, and derives rosters", () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const tenantID = Tenant.ID.make("ten_founders1")
    const textChannel = Channel.ID.make("chn_general1")
    const voiceChannel = Channel.ID.make("chn_voice1")
    const alice = new User.Author({ userID: User.ID.make("usr_alice1"), name: "Alice" })
    const bob = new User.Author({ userID: User.ID.make("usr_bob1"), name: "Bob" })

    SocialEngine.bindChannelSession(sql, textChannel, "ses_live1", 1000)
    expect(SocialEngine.getChannelSession(sql, textChannel)).toBe("ses_live1")

    const first = SocialEngine.appendMessageIdempotent(sql, {
      tenantID,
      channelID: textChannel,
      author: alice,
      body: "Ready to ship?",
      clientMessageID: "cmsg_1",
      now: 1001,
    })
    const duplicate = SocialEngine.appendMessageIdempotent(sql, {
      tenantID,
      channelID: textChannel,
      author: alice,
      body: "Ready to ship?",
      clientMessageID: "cmsg_1",
      now: 1001,
    })
    expect(first.inserted).toBe(true)
    expect(duplicate.inserted).toBe(false)
    expect(duplicate.message.id).toBe(first.message.id)

    // Rapid identical bursts with distinct clientMessageIDs collapse within the 2s dedup window.
    const burst = [1200, 1450, 1700, 1900].map((now, i) =>
      SocialEngine.appendMessageIdempotent(sql, {
        tenantID,
        channelID: textChannel,
        author: alice,
        body: "Ready to ship?",
        clientMessageID: `cmsg_burst_${i + 2}`,
        now,
      }),
    )
    for (const repeat of burst) {
      expect(repeat.inserted).toBe(false)
      expect(repeat.message.id).toBe(first.message.id)
    }

    // Same body from a different author within 2s still inserts.
    const bobSameBody = SocialEngine.appendMessageIdempotent(sql, {
      tenantID,
      channelID: textChannel,
      author: bob,
      body: "Ready to ship?",
      clientMessageID: "cmsg_bob_same",
      now: 1500,
    })
    expect(bobSameBody.inserted).toBe(true)
    expect(bobSameBody.message.id).not.toBe(first.message.id)

    // Same author after the 2s window inserts a fresh message.
    const afterWindow = SocialEngine.appendMessageIdempotent(sql, {
      tenantID,
      channelID: textChannel,
      author: alice,
      body: "Ready to ship?",
      clientMessageID: "cmsg_after_window",
      now: 3002,
    })
    expect(afterWindow.inserted).toBe(true)
    expect(afterWindow.message.id).not.toBe(first.message.id)

    SocialEngine.appendMessage(sql, {
      tenantID,
      channelID: textChannel,
      author: bob,
      body: "@agent update the hero gradient",
      now: 3003,
    })

    const recent = SocialEngine.listRecentMessages(sql, textChannel, 10)
    expect(recent.length).toBe(4)
    expect(recent[0].body).toBe("Ready to ship?")
    expect(SocialEngine.shouldInvokeAgent("Ready to ship?")).toBe(false)
    expect(SocialEngine.shouldInvokeAgent("@agent update the hero gradient")).toBe(true)

    const prompt = SocialEngine.buildAgentPromptPayload({
      tenantID,
      channelID: textChannel,
      openCodeSessionID: "ses_live1",
      author: bob,
      prompt: "@agent update the hero gradient",
      recentMessages: [recent[0]],
    })
    expect(typeof prompt.text === "string" ? prompt.text : "").toContain("[Alice]: Ready to ship?")
    expect(prompt.metadata).toMatchObject({ bwfAuthor: { userID: bob.userID } })

    const attachments: ReadonlyArray<SocialEngine.ConnectionAttachment> = [
      { userID: alice.userID, name: alice.name, role: "owner", voiceChannelID: voiceChannel },
      { userID: alice.userID, name: alice.name, role: "owner", voiceChannelID: voiceChannel },
      { userID: bob.userID, name: bob.name, role: "member" },
    ]
    expect(SocialEngine.onlineUsers(attachments)).toEqual([alice.userID, bob.userID])
    expect(SocialEngine.voiceRoster(attachments, voiceChannel).map((entry) => entry.userID)).toEqual([alice.userID])
  })

  test("enforces epoch-fenced voice authority, monotonic SSRC/migration counters, and resume tokens", () => {
    const sql = sqliteAdapter()
    SocialEngine.migrateSocialSchema(sql)

    const voiceChannel = Channel.ID.make("chn_voiceauth1")
    const aliceID = User.ID.make("usr_alice1")
    const bobID = User.ID.make("usr_bob1")

    const j1 = SocialEngine.joinVoiceRoom(sql, {
      channelID: voiceChannel,
      userID: aliceID,
      name: "Alice",
      role: "owner",
      sfuID: "sfu-primary-1",
      sfuEndpoint: "10.0.1.10:50000",
      homeNodeID: "gw-local-1",
      now: 1000,
    })
    expect(j1.conflict).toBe(false)
    if (j1.conflict) throw new Error("unexpected conflict")
    expect(j1.epoch).toBe(1)
    expect(j1.member?.ssrc).toBe(10000)
    expect(j1.member?.resumeToken).toBeDefined()

    // Stale expectedEpoch fails with conflict + authoritative state.
    const staleJoin = SocialEngine.joinVoiceRoom(sql, {
      channelID: voiceChannel,
      userID: bobID,
      name: "Bob",
      role: "member",
      expectedEpoch: 99,
      now: 1001,
    })
    expect(staleJoin).toMatchObject({ conflict: true, currentEpoch: 1 })

    const j2 = SocialEngine.joinVoiceRoom(sql, {
      channelID: voiceChannel,
      userID: bobID,
      name: "Bob",
      role: "member",
      expectedEpoch: 1,
      now: 1002,
    })
    expect(j2.conflict).toBe(false)
    if (j2.conflict) throw new Error("unexpected conflict")
    expect(j2.epoch).toBe(2)
    expect(j2.member?.ssrc).toBe(10001)

    // Non-transient drop marks connected=false while preserving resumeToken and SSRC.
    const transient = SocialEngine.leaveVoiceRoom(sql, {
      channelID: voiceChannel,
      userID: bobID,
      explicit: false,
      expectedEpoch: 2,
      now: 1003,
    })
    expect(transient.conflict).toBe(false)
    if (transient.conflict) throw new Error("unexpected conflict")
    expect(transient.epoch).toBe(3)
    expect(transient.state?.members.find((m) => m.userID === bobID)?.connected).toBe(false)

    // Invalid resume token fails; valid resume token restores connected=true and preserves SSRC.
    const badResume = SocialEngine.resumeVoiceMember(sql, {
      channelID: voiceChannel,
      resumeToken: "rtok_invalid",
      now: 1004,
    })
    expect(badResume).toMatchObject({ ok: false, reason: "invalid_token", currentEpoch: 3 })

    const goodResume = SocialEngine.resumeVoiceMember(sql, {
      channelID: voiceChannel,
      resumeToken: j2.member!.resumeToken!,
      homeNodeID: "gw-local-2",
      now: 1005,
    })
    expect(goodResume.ok).toBe(true)
    if (!goodResume.ok) throw new Error("expected resume ok")
    expect(goodResume.epoch).toBe(4)
    expect(goodResume.member.ssrc).toBe(10001)
    expect(goodResume.member.connected).toBe(true)
    expect(goodResume.member.homeNodeID).toBe("gw-local-2")

    // Migration ID allocation and floor update with epoch fence.
    const floorUpdate = SocialEngine.updateVoiceFloor(sql, {
      channelID: voiceChannel,
      expectedEpoch: 4,
      floorState: "human_speaking",
      floorHolderUserID: aliceID,
      allocateMigrationID: true,
      sfuID: "sfu-backup-1",
      sfuEndpoint: "10.0.2.20:50001",
      pushToAddress: { userID: aliceID, active: true },
      now: 1006,
    })
    expect(floorUpdate?.conflict).toBe(false)
    if (!floorUpdate || floorUpdate.conflict) throw new Error("unexpected conflict")
    expect(floorUpdate.epoch).toBe(5)
    expect(floorUpdate.state.migrationID).toBe(1)
    expect(floorUpdate.state.floorHolderSSRC).toBe(10000)
    expect(floorUpdate.state.members.find((m) => m.userID === aliceID)?.pushToAddress).toBe(true)

    // Explicit leave by all members removes room; next SSRC never collides with 10000 or 10001.
    SocialEngine.leaveVoiceRoom(sql, { channelID: voiceChannel, userID: aliceID, explicit: true })
    const finalLeave = SocialEngine.leaveVoiceRoom(sql, { channelID: voiceChannel, userID: bobID, explicit: true })
    expect(finalLeave.conflict).toBe(false)
    expect(finalLeave.state).toBeUndefined()
    expect(SocialEngine.listVoiceRooms(sql)).toEqual([])
    expect(SocialEngine.allocateVoiceSsrc(sql)).toBe(10002)
  })
})
