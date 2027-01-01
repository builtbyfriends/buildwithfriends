import { describe, expect, test } from "bun:test"
import { PromptAuthor } from "@bwf/core/gateway/author"
import { FeatureFlags } from "@bwf/core/flag/flags"
import { Rbac } from "@bwf/core/policy/rbac"
import { User } from "@bwf/schema/user"

describe("RBAC policy", () => {
  test("enforces role permissions across tenant, agent, voice, and preview actions", () => {
    expect(Rbac.allows("viewer", "tenant.read")).toBe(true)
    expect(Rbac.allows("viewer", "preview.view")).toBe(true)
    expect(Rbac.allows("viewer", "voice.join")).toBe(true)
    expect(Rbac.allows("viewer", "agent.prompt")).toBe(false)
    expect(Rbac.allows("viewer", "agent.approve_permission")).toBe(false)

    expect(Rbac.allows("member", "agent.prompt")).toBe(true)
    expect(Rbac.allows("member", "agent.approve_permission")).toBe(true)
    expect(Rbac.allows("member", "member.manage")).toBe(false)

    expect(Rbac.allows("admin", "member.manage")).toBe(true)
    expect(Rbac.allows("owner", "tenant.manage")).toBe(true)
  })
})

describe("PromptAuthor", () => {
  test("overwrites spoofed client author metadata while preserving other metadata", () => {
    const author = new User.Author({
      userID: User.ID.make("usr_real1"),
      name: "Alice",
      avatarURL: "https://cdn.bwf.example/alice.png",
    })
    const stamped = PromptAuthor.stampPromptPayload(
      {
        parts: [{ type: "text", text: "Update the landing page" }],
        metadata: {
          channelID: "chn_1",
          bwfAuthor: { userID: "usr_spoofed", name: "Evil" },
        },
      },
      author,
    )
    expect(stamped?.metadata).toEqual({
      channelID: "chn_1",
      bwfAuthor: {
        userID: "usr_real1",
        name: "Alice",
        avatarURL: "https://cdn.bwf.example/alice.png",
      },
    })
  })
})

describe("FeatureFlags", () => {
  test("forces all flags on in development, defaults off in prod, and honors BWF_FLAGS in prod", () => {
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "local" })).toBe(true)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "dev" })).toBe(true)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "dev", raw: "-email-sign-in" })).toBe(true)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "local", raw: "all,-email-sign-in" })).toBe(true)
    expect(FeatureFlags.resolve({ CF_VERSION_METADATA: { id: "" }, BWF_FLAGS: "-braid-gate-chats" })).toEqual({
      "email-sign-in": { enabled: true, source: "dev" },
      "braid-gate-chats": { enabled: true, source: "dev" },
    })

    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "prod" })).toBe(false)
    expect(FeatureFlags.isEnabled("email-sign-in", { CF_VERSION_METADATA: { id: "ver-123" } })).toBe(false)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "prod", raw: "email-sign-in" })).toBe(true)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "prod", raw: "all" })).toBe(true)
    expect(FeatureFlags.isEnabled("email-sign-in", { channel: "prod", raw: "all,-email-sign-in" })).toBe(false)
    expect(FeatureFlags.resolve({ CF_VERSION_METADATA: { id: "ver-123" }, BWF_FLAGS: "braid-gate-chats" })).toEqual({
      "email-sign-in": { enabled: false, source: "default" },
      "braid-gate-chats": { enabled: true, source: "env" },
    })
  })
})
