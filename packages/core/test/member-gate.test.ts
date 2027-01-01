import { describe, expect, test } from "bun:test"
import { User } from "@bwf/schema/user"
import { Schema } from "effect"
import { MemberGate } from "../src/gateway/member-gate.js"

const USER = Schema.decodeSync(User.ID)("usr_zookie")

function memoryStorage(): MemberGate.Storage {
  const map = new Map<string, MemberGate.StorageValue>()
  return {
    get: async (key: string) => map.get(key),
    put: async (key: string, value: MemberGate.StorageValue) => {
      map.set(key, value)
    },
    delete: async (key: string) => map.delete(key),
  }
}

describe("MemberGate monotonic authEpoch fencing", () => {
  test("advances authEpoch on prepare/commit and fences stale epochs immediately", async () => {
    const storage = memoryStorage()
    expect(await MemberGate.currentEpoch(storage, USER)).toBe(0)

    const staleBefore = new Request("https://social.internal/sync/chn_1", {
      headers: { [MemberGate.epochHeader]: "0" },
    })
    expect(await MemberGate.fence(storage, USER, staleBefore)).toBe(false)

    const prepareReq = new Request("https://social.internal/internal/members/usr_zookie/change", {
      method: "POST",
      headers: {
        [MemberGate.header]: "chg_1",
        [MemberGate.phaseHeader]: "prepare",
        [MemberGate.deadlineHeader]: String(Date.now() + 10_000),
        [MemberGate.epochHeader]: "5",
      },
    })
    const prepRes = await MemberGate.change(storage, USER, prepareReq, () => {})
    expect(prepRes.status).toBe(204)
    expect(prepRes.headers.get(MemberGate.epochHeader)).toBe("5")
    expect(await MemberGate.currentEpoch(storage, USER)).toBe(5)

    // Any request carrying an older epoch (< 5) is fenced immediately in O(1).
    expect(
      await MemberGate.fence(
        storage,
        USER,
        new Request("https://social.internal/sync/chn_1", { headers: { [MemberGate.epochHeader]: "4" } }),
      ),
    ).toBe(true)
    expect(
      await MemberGate.fence(
        storage,
        USER,
        new Request("https://social.internal/sync/chn_1", { headers: { [MemberGate.epochHeader]: "5" } }),
      ),
    ).toBe(false)

    // Commit advances monotonically even without a higher incoming epoch.
    const commitReq = new Request("https://social.internal/internal/members/usr_zookie/change", {
      method: "POST",
      headers: {
        [MemberGate.header]: "chg_1",
        [MemberGate.phaseHeader]: "commit",
        [MemberGate.epochHeader]: "5",
      },
    })
    const commitRes = await MemberGate.change(storage, USER, commitReq, () => {})
    expect(commitRes.status).toBe(204)
    expect(await MemberGate.currentEpoch(storage, USER)).toBe(6)
    expect(
      await MemberGate.fence(
        storage,
        USER,
        new Request("https://social.internal/sync/chn_1", { headers: { [MemberGate.epochHeader]: "5" } }),
      ),
    ).toBe(true)
  })
})
