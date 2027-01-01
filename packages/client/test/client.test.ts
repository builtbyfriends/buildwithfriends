import { describe, expect, test } from "bun:test"
import { BwfClient } from "@bwf/client"
import { Channel } from "@bwf/schema/channel"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"

describe("@bwf/client", () => {
  test("builds tenant URLs, calls typed control plane endpoints, and encodes/decodes social frames", async () => {
    const tenantID = Tenant.ID.make("ten_alpha1")
    const channelID = Channel.ID.make("chn_gen1")
    const userID = User.ID.make("usr_alice1")

    const client = BwfClient.create({
      baseURL: "https://app.bwf.example/",
      token: "tok_test",
      fetch: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : "url" in input ? input.url : input.toString()
          const headers = new Headers(init?.headers)
          expect(headers.get("authorization")).toBe("Bearer tok_test")

          if (url.endsWith("/api/tenants")) {
            return new Response(
              JSON.stringify([
                {
                  id: tenantID,
                  slug: "founders",
                  name: "Founders",
                  plan: "free",
                  role: "owner",
                  createdAt: 1,
                  updatedAt: 1,
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }

          if (url.endsWith("/api/voice/token")) {
            expect(init?.method).toBe("POST")
            expect(JSON.parse(String(init?.body))).toEqual({ tenantID, channelID })
            return new Response(
              JSON.stringify({
                url: "wss://voice.bwf.example",
                roomName: `${tenantID}:${channelID}`,
                token: "hdr.payload.sig",
                expiresAt: 1_700_000_300_000,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }

          return new Response(JSON.stringify({ message: "Not found" }), { status: 404 })
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    })

    expect(client.openCodeURL(tenantID)).toBe(`https://app.bwf.example/t/${tenantID}`)
    expect(client.socialWebSocketURL(tenantID)).toBe(`wss://app.bwf.example/t/${tenantID}/social/ws`)

    const tenants = await client.listTenants()
    expect(tenants.length).toBe(1)
    expect(tenants[0].slug).toBe(Slug.make("founders"))

    const voiceToken = await client.mintVoiceToken(tenantID, channelID)
    expect(voiceToken.url).toBe("wss://voice.bwf.example")
    expect(voiceToken.roomName).toBe(`${tenantID}:${channelID}`)
    expect(voiceToken.token).toBe("hdr.payload.sig")

    const encoded = BwfClient.encodeSocialCommand({
      type: "chat.send",
      channelID,
      body: "@agent ship it",
    })
    expect(JSON.parse(encoded).type).toBe("chat.send")

    const events = BwfClient.decodeSocialBatch(
      JSON.stringify({
        type: "batch",
        events: [
          { type: "presence.updated", onlineUserIDs: [userID] },
          { type: "future.unknown_event", payload: 123 },
        ],
      }),
    )
    expect(events).toEqual([{ type: "presence.updated", onlineUserIDs: [userID] }])
  })
})
