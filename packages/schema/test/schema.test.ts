import { describe, expect, test } from "bun:test"
import { Channel } from "@bwf/schema/channel"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Voice } from "@bwf/schema/voice"
import { Schema } from "effect"

describe("@bwf/schema", () => {
  test("generated identifiers are lowercase and DNS/DO safe", () => {
    const ids: ReadonlyArray<string> = [User.ID.create(), Tenant.ID.create(), Channel.ID.create()]
    ids.forEach((id) => {
      expect(id).toBe(id.toLowerCase())
      expect(id).toMatch(/^[a-z]{3}_[a-z0-9]+$/u)
    })
  })

  test("rejects uppercase or malformed tenant identifiers", () => {
    const decodeTenant = Schema.decodeUnknownOption(Tenant.ID)

    expect(decodeTenant("ten_abc123")._tag).toBe("Some")
    expect(decodeTenant("ten_ABC123")._tag).toBe("None")
    expect(decodeTenant("wrk_abc123")._tag).toBe("None")
  })

  test("validates lowercase kebab-case slugs", () => {
    const decodeSlug = Schema.decodeUnknownOption(Slug)
    expect(decodeSlug("build-with-friends")._tag).toBe("Some")
    expect(decodeSlug("a")._tag).toBe("Some")
    expect(decodeSlug("Bad-Slug")._tag).toBe("None")
    expect(decodeSlug("-leading")._tag).toBe("None")
    expect(decodeSlug("trailing-")._tag).toBe("None")
  })

  test("accepts build, text, and voice channel kinds", () => {
    const decodeKind = Schema.decodeUnknownOption(Channel.Kind)
    expect(decodeKind("build")._tag).toBe("Some")
    expect(decodeKind("text")._tag).toBe("Some")
    expect(decodeKind("voice")._tag).toBe("Some")
    expect(decodeKind("server")._tag).toBe("None")
  })

  test("validates Voice.RoomScope and Voice.TokenClaims", () => {
    const decodeScope = Schema.decodeUnknownOption(Voice.RoomScope)
    const decodeClaims = Schema.decodeUnknownOption(Voice.TokenClaims)

    expect(decodeScope({ tenantID: "ten_abc123", channelID: "chn_voice1" })._tag).toBe("Some")
    expect(decodeScope({ tenantID: "bad_id", channelID: "chn_voice1" })._tag).toBe("None")

    expect(
      decodeClaims({
        iss: "bwf-edge-gateway",
        aud: "bwf-voice",
        sub: "usr_alice1",
        room: "ten_abc123:chn_voice1",
        tenantID: "ten_abc123",
        channelID: "chn_voice1",
        role: "owner",
        name: "Alice",
        iat: 1700000000,
        nbf: 1700000000,
        exp: 1700000300,
      })._tag,
    ).toBe("Some")

    expect(
      decodeClaims({
        iss: "bwf-edge-gateway",
        aud: "wrong-aud",
        sub: "usr_alice1",
        room: "ten_abc123:chn_voice1",
        tenantID: "ten_abc123",
        channelID: "chn_voice1",
        role: "owner",
        name: "Alice",
        iat: 1700000000,
        nbf: 1700000000,
        exp: 1700000300,
      })._tag,
    ).toBe("None")
  })

  test("decodes and encodes voice turn-taking SocialEvent variants and extended voice.roster", () => {
    const decodeEvent = Schema.decodeUnknownOption(Channel.SocialEvent)
    const encodeEvent = Schema.encodeUnknownSync(Channel.SocialEvent)

    const rosterLegacy = {
      type: "voice.roster",
      channelID: "chn_voice1",
      participants: [{ userID: "usr_alice1", name: "Alice" }],
    }
    expect(decodeEvent(rosterLegacy)._tag).toBe("Some")

    const rosterExtended = {
      type: "voice.roster" as const,
      channelID: "chn_voice1",
      participants: [{ userID: "usr_alice1", name: "Alice" }],
      epoch: 3,
      floorState: "human_speaking",
      floorHolderUserID: "usr_alice1",
      aiRaisedHand: true,
      participantMeta: [
        { userID: "usr_alice1", ssrc: 10000, isAI: false, pushToAddress: true },
        { userID: "bwf-ai-1", ssrc: 900001, isAI: true, pushToAddress: false },
      ],
    }
    const decodedRoster = decodeEvent(rosterExtended)
    expect(decodedRoster._tag).toBe("Some")
    if (decodedRoster._tag === "Some") {
      expect(encodeEvent(decodedRoster.value)).toEqual(rosterExtended)
    }

    const floor = {
      type: "voice.floor",
      channelID: "chn_voice1",
      epoch: 4,
      floorState: "speculative_duck",
      holderUserID: "usr_alice1",
      holderSSRC: 10000,
      aiRaisedHand: false,
    }
    expect(decodeEvent(floor)._tag).toBe("Some")

    const thought = {
      type: "voice.ai_thought",
      channelID: "chn_voice1",
      turnEpoch: 2,
      turnID: 7,
      aiID: "bwf-ai-1",
      thoughtText: "Humans are debating database migration.",
      confidence: 0.84,
      timestampMs: 1700000000123,
    }
    expect(decodeEvent(thought)._tag).toBe("Some")

    const hand = {
      type: "voice.ai_hand",
      channelID: "chn_voice1",
      turnEpoch: 2,
      aiID: "bwf-ai-1",
      topic: "SQLite index hint",
      confidence: 0.91,
      raised: true,
      timestampMs: 1700000000456,
    }
    expect(decodeEvent(hand)._tag).toBe("Some")

    const pta = {
      type: "voice.push_to_address",
      channelID: "chn_voice1",
      userID: "usr_alice1",
      ssrc: 10000,
      active: true,
      epoch: 5,
    }
    expect(decodeEvent(pta)._tag).toBe("Some")
    expect(decodeEvent({ ...pta, userID: "bad_id" })._tag).toBe("None")
  })
})
