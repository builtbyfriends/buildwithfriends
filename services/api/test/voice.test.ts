import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Voice } from "@bwf/schema/voice"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"
import type { UpstreamTargets, VoiceOptions } from "../src/gateway.js"

const domains = {
  appDomain: "app.bwf.example",
  previewDomain: "bwf-preview.example",
}

const VOICE_SIGNING_SECRET = "voice-test-signing-secret-32bytes"

const alice = {
  userID: User.ID.make("usr_alice1"),
  email: "alice@bwf.example",
  name: "Alice",
  avatarURL: "https://cdn.bwf.example/alice.png",
}

const viewer = {
  userID: User.ID.make("usr_viewer1"),
  email: "viewer@bwf.example",
  name: "Vera Viewer",
}

const outsider = {
  userID: User.ID.make("usr_bob1"),
  email: "bob@bwf.example",
  name: "Bob",
}

const noopTargets: UpstreamTargets = {
  forwardOpenCode: async () => Response.json({ ok: true }),
  forwardSocial: async () => Response.json({ ok: true }),
  forwardPreview: async () => new Response("preview ok", { status: 200 }),
  forwardSandbox: async () => Response.json({ ok: true }),
  forwardUserHub: async () => Response.json({ epoch: "ep1", head: 0 }),
}

function makeTestGateway(voice?: VoiceOptions) {
  const authLayer = Layer.succeed(
    OpenAuth.Service,
    OpenAuth.Service.of({
      verifyToken: (token) => {
        if (token === "tok_alice") return Effect.succeed(alice)
        if (token === "tok_viewer") return Effect.succeed(viewer)
        if (token === "tok_bob") return Effect.succeed(outsider)
        return Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
      },
    }),
  )
  const storeLayer = MemoryControlPlaneStore.layer()
  const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
  const runtimeLayer = Layer.mergeAll(
    authLayer,
    storeLayer,
    controlLayer,
    GitHubApp.unconfiguredLayer,
    Braid.unconfiguredLayer,
  )
  const scope = Scope.makeUnsafe()

  const build = Effect.runPromise(
    makeGateway({ domains, targets: noopTargets, voice }).pipe(
      Effect.provide(runtimeLayer),
      Effect.provideService(Scope.Scope, scope),
    ),
  )

  return {
    gateway: build,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> {
  const padded = segment.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (segment.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function verifyHs256Jwt(token: string, secret: string) {
  const parts = token.split(".")
  expect(parts).toHaveLength(3)
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  )
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  expect(valid).toBe(true)
  const header = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
    new TextDecoder().decode(decodeBase64Url(parts[0])),
  )
  const rawPayload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])))
  const claims = Schema.decodeUnknownSync(Voice.TokenClaims)(rawPayload)
  return { header, claims }
}

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Channel.Info))
const decodeInvite = Schema.decodeUnknownSync(Tenant.Invite)

async function seedTenantAndChannels(gateway: (req: Request) => Promise<Response>) {
  const tenantRes = await gateway(
    new Request("https://app.bwf.example/api/tenants", {
      method: "POST",
      headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
      body: JSON.stringify({ name: "Voice Crew", slug: "voice-crew" }),
    }),
  )
  expect(tenantRes.status).toBe(200)
  const tenant = decodeTenantSummary(await tenantRes.json())

  const channelsRes = await gateway(
    new Request(`https://app.bwf.example/api/tenants/${tenant.id}/channels`, {
      headers: { authorization: "Bearer tok_alice" },
    }),
  )
  expect(channelsRes.status).toBe(200)
  const channels = decodeChannels(await channelsRes.json())
  const voiceChannel = channels.find((ch) => ch.kind === "voice")
  const textChannel = channels.find((ch) => ch.kind === "text")
  if (!voiceChannel || !textChannel) {
    throw new Error("Expected default voice and text channels to exist.")
  }

  const inviteRes = await gateway(
    new Request(`https://app.bwf.example/api/tenants/${tenant.id}/invites`, {
      method: "POST",
      headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
      body: JSON.stringify({ email: viewer.email, role: "viewer" }),
    }),
  )
  expect(inviteRes.status).toBe(200)
  const invite = decodeInvite(await inviteRes.json())

  const acceptRes = await gateway(
    new Request(`https://app.bwf.example/api/invites/${invite.id}/accept`, {
      method: "POST",
      headers: { authorization: "Bearer tok_viewer" },
    }),
  )
  expect(acceptRes.status).toBe(200)

  return { tenantID: tenant.id, voiceChannelID: voiceChannel.id, textChannelID: textChannel.id }
}

describe("voice.token", () => {
  test("enforces auth, tenant RBAC, voice-channel scope, and mints verified HS256 JWT", async () => {
    const harness = makeTestGateway({
      url: "wss://voice.bwf.example",
      signingSecret: VOICE_SIGNING_SECRET,
    })
    try {
      const gateway = await harness.gateway
      const { tenantID, voiceChannelID, textChannelID } = await seedTenantAndChannels(gateway)

      const unauthRes = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: voiceChannelID }),
        }),
      )
      expect(unauthRes.status).toBe(401)

      const bobRes = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { authorization: "Bearer tok_bob", "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: voiceChannelID }),
        }),
      )
      expect(bobRes.status).toBe(403)

      const textChannelRes = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: textChannelID }),
        }),
      )
      expect(textChannelRes.status).toBe(404)

      const ownerRes = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: voiceChannelID }),
        }),
      )
      expect(ownerRes.status).toBe(200)
      const ownerToken = Schema.decodeUnknownSync(Voice.TokenResponse)(await ownerRes.json())
      expect(ownerToken.url).toBe("wss://voice.bwf.example")
      expect(ownerToken.roomName).toBe(`${tenantID}:${voiceChannelID}`)

      const verifiedOwner = await verifyHs256Jwt(ownerToken.token, VOICE_SIGNING_SECRET)
      expect(verifiedOwner.header).toEqual({ alg: "HS256", typ: "JWT" })
      expect(verifiedOwner.claims.iss).toBe("bwf-edge-gateway")
      expect(verifiedOwner.claims.aud).toBe("bwf-voice")
      expect(verifiedOwner.claims.sub).toBe(alice.userID)
      expect(verifiedOwner.claims.room).toBe(`${tenantID}:${voiceChannelID}`)
      expect(verifiedOwner.claims.tenantID).toBe(tenantID)
      expect(verifiedOwner.claims.channelID).toBe(voiceChannelID)
      expect(verifiedOwner.claims.role).toBe("owner")
      expect(verifiedOwner.claims.name).toBe(alice.name)
      expect(verifiedOwner.claims.avatarURL).toBe(alice.avatarURL)
      expect(verifiedOwner.claims.exp - verifiedOwner.claims.iat).toBe(300)
      expect(ownerToken.expiresAt).toBe(verifiedOwner.claims.exp * 1000)

      const viewerRes = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { authorization: "Bearer tok_viewer", "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: voiceChannelID }),
        }),
      )
      expect(viewerRes.status).toBe(200)
      const viewerBody = Schema.decodeUnknownSync(Voice.TokenResponse)(await viewerRes.json())
      const verifiedViewer = await verifyHs256Jwt(viewerBody.token, VOICE_SIGNING_SECRET)
      expect(verifiedViewer.claims.sub).toBe(viewer.userID)
      expect(verifiedViewer.claims.role).toBe("viewer")
      expect(verifiedViewer.claims.room).toBe(`${tenantID}:${voiceChannelID}`)
    } finally {
      await harness.close()
    }
  })

  test("returns 503 without configured voice signing credentials", async () => {
    const harness = makeTestGateway()
    try {
      const gateway = await harness.gateway
      const { tenantID, voiceChannelID } = await seedTenantAndChannels(gateway)

      const res = await gateway(
        new Request("https://app.bwf.example/api/voice/token", {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ tenantID, channelID: voiceChannelID }),
        }),
      )
      expect(res.status).toBe(503)
    } finally {
      await harness.close()
    }
  })
})
