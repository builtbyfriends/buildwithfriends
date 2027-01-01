import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"
import type { UpstreamTargets } from "../src/gateway.js"
import { invalidateMembership, setCachedMembership } from "../src/membership-cache.js"

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeChannel = Schema.decodeUnknownSync(Channel.Info)
const decodeInvite = Schema.decodeUnknownSync(Tenant.Invite)
const decodePendingInvites = Schema.decodeUnknownSync(Schema.Array(Tenant.PendingInvite))
const decodePromptBody = Schema.decodeUnknownSync(
  Schema.Struct({ metadata: Schema.Struct({ bwfAuthor: Schema.Unknown }) }),
)

const domains = {
  appDomain: "app.bwf.example",
  previewDomain: "bwf-preview.example",
}

const alice = {
  userID: User.ID.make("usr_alice1"),
  email: "alice@bwf.example",
  name: "Alice 🚀 東京",
  avatarURL: "https://cdn.bwf.example/alice.png",
}

const outsider = {
  userID: User.ID.make("usr_bob1"),
  email: "bob@bwf.example",
  name: "Bob",
}

describe("@bwf/api", () => {
  test("authenticates control plane, enforces tenant isolation, stamps prompt author, and gates preview origins", async () => {
    const capturedPrompts: Array<{ tenantID: string; authHeader: string | null; body: unknown }> = []
    const capturedPreviews: Array<{
      channelID: string
      tenantID: string
      port: string | null
      userID: string | null
      avatar: string | null
      sandboxKey: string
      url: string
      cookie: string | null
    }> = []
    const capturedWorkspaceSessions: Array<{ tenantID: string; body: unknown }> = []
    const capturedSocialSyncs: Array<{ tenantID: string; path: string; body: unknown }> = []
    const opening = Promise.withResolvers<void>()
    const register = Promise.withResolvers<void>()
    const closed: Array<string | null> = []
    const cancelled: Array<string | null> = []

    const targets: UpstreamTargets = {
      forwardOpenCode: async (tenantID, request) => {
        const url = new URL(request.url)
        if (url.pathname === "/__bwf_internal__/member-events" && request.method === "DELETE") {
          if (request.headers.get("x-bwf-member-phase") === "prepare") closed.push(request.headers.get("x-bwf-user-id"))
          return new Response(null, { status: 204, headers: request.headers })
        }
        if (url.pathname === "/api/event" && url.searchParams.has("opening")) {
          opening.resolve()
          await register.promise
          const stream = new ReadableStream({ cancel: () => void cancelled.push(request.headers.get("x-bwf-user-id")) })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (url.pathname === "/__bwf_internal__/workspace-session" && request.method === "POST") {
          capturedWorkspaceSessions.push({ tenantID, body: await request.json() })
          return new Response(JSON.stringify({ id: "ses_build_multi1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        const body = await request.json().catch(() => undefined)
        capturedPrompts.push({ tenantID, authHeader: request.headers.get("authorization"), body })
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
      forwardSocial: async (tenantID, request) => {
        const url = new URL(request.url)
        if (url.pathname.startsWith("/sync/") || url.pathname === "/heads")
          expect(request.headers.get("x-bwf-sync")).toBe("1")
        if (url.pathname.startsWith("/messages/")) {
          return Response.json({
            window: request.headers.get("x-bwf-sync"),
            actor: request.headers.get("x-bwf-user-id"),
          })
        }
        if (url.pathname.startsWith("/internal/")) {
          const body = await request.json().catch(() => undefined)
          capturedSocialSyncs.push({ tenantID, path: url.pathname, body })
          if (url.pathname.endsWith("/change")) return new Response(null, { status: 204, headers: request.headers })
        }
        return new Response(JSON.stringify({ tenantID, userID: request.headers.get("x-bwf-user-id") }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
      forwardPreview: async (channelID, tenantID, request, sandboxKey) => {
        capturedPreviews.push({
          channelID,
          tenantID,
          port: request.headers.get("x-bwf-preview-port"),
          userID: request.headers.get("x-bwf-user-id"),
          avatar: request.headers.get("x-bwf-user-avatar"),
          sandboxKey,
          url: request.url,
          cookie: request.headers.get("cookie"),
        })
        return new Response("preview ok", { status: 200 })
      },
      forwardSandbox: async () => Response.json({ ok: true }),
      forwardUserHub: async () => new Response(JSON.stringify({ head: 0 }), { status: 200 }),
    }

    const authLayer = Layer.succeed(
      OpenAuth.Service,
      OpenAuth.Service.of({
        verifyToken: (token) => {
          if (token === "tok_alice") return Effect.succeed(alice)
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

    const sentInviteEmails: Array<{ to: string; tenantName: string; inviterName: string; role: string }> = []
    const scope = Scope.makeUnsafe()
    try {
      const gateway = await Effect.runPromise(
        makeGateway({
          domains,
          targets,
          sendInviteEmail: async (input) => {
            sentInviteEmails.push(input)
          },
        }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, scope)),
      )

      // Unauthenticated control plane request fails with 401.
      const unauth = await gateway(new Request("https://app.bwf.example/api/tenants"))
      expect(unauth.status).toBe(401)

      // Alice creates a tenant.
      const createTenantRes = await gateway(
        new Request("https://app.bwf.example/api/tenants", {
          method: "POST",
          headers: {
            authorization: "Bearer tok_alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "BWF Founders", slug: "bwf-founders" }),
        }),
      )
      expect(createTenantRes.status).toBe(200)
      const tenant = decodeTenantSummary(await createTenantRes.json())
      expect(tenant.role).toBe("owner")

      // Alice creates a Build channel: an AI chat with its own compute and a preview origin for it.
      const createSiteRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/channels`, {
          method: "POST",
          headers: {
            authorization: "Bearer tok_alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Main Site", slug: "main-site", kind: "build" }),
        }),
      )
      expect(createSiteRes.status).toBe(200)
      const site = decodeChannel(await createSiteRes.json())
      const sitePreviewURL = site.previewURL ?? ""
      const siteHost = `${site.id.slice("chn_".length)}-${tenant.id.slice("ten_".length)}.bwf-preview.example`
      expect(sitePreviewURL).toBe(`https://${siteHost}`)
      expect(site.openCodeSessionID).toBe("ses_build_multi1")
      const recover = (channel: string, token: string) =>
        gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/social/sync/${channel}?after=head`, {
            headers: { authorization: `Bearer ${token}`, "x-bwf-user-id": "usr_fake" },
          }),
        )
      expect((await recover(site.id, "tok_bob")).status).toBe(403)
      expect((await recover("chn_missing", "tok_alice")).status).toBe(404)
      expect((await recover("invalid", "tok_alice")).status).toBe(400)
      expect(await (await recover(site.id, "tok_alice")).json()).toEqual({ tenantID: tenant.id, userID: alice.userID })
      const heads = (token: string, method = "GET") =>
        gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/social/heads`, {
            method,
            headers: { authorization: `Bearer ${token}`, "x-bwf-user-id": "usr_fake" },
          }),
        )
      expect((await heads("tok_bob")).status).toBe(403)
      expect((await heads("tok_alice", "POST")).status).toBe(405)
      expect(await (await heads("tok_alice")).json()).toEqual({ tenantID: tenant.id, userID: alice.userID })
      // The session is created in the channel's sandbox workspace, the one its preview origin serves.
      const siteWorkspaceID = `wrk_${site.id.slice("chn_".length)}`
      expect(capturedWorkspaceSessions).toEqual([
        { tenantID: tenant.id, body: { workspaceID: siteWorkspaceID, title: "Main Site" } },
      ])

      // Non-JSON or malformed prompt submissions are rejected instead of forwarding unstamped.
      const badPromptRes = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/api/session/ses_1/prompt`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "text/plain" },
          body: "not json",
        }),
      )
      expect(badPromptRes.status).toBe(400)

      // Alice sends a prompt with spoofed author metadata; Edge Gateway strips auth and stamps verified author.
      const promptRes = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/api/session/ses_1/prompt`, {
          method: "POST",
          headers: {
            authorization: "Bearer tok_alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            parts: [{ type: "text", text: "Ship the hero" }],
            metadata: { bwfAuthor: { userID: "usr_fake", name: "Fake" } },
          }),
        }),
      )
      expect(promptRes.status).toBe(200)
      expect(capturedPrompts).toHaveLength(1)
      expect(capturedPrompts[0].authHeader).toBeNull()
      expect(decodePromptBody(capturedPrompts[0].body).metadata.bwfAuthor).toEqual({
        userID: alice.userID,
        name: alice.name,
        avatarURL: alice.avatarURL,
      })

      // Non-member Bob is blocked from OpenCode, Social, and Preview origins.
      const bobOpenCode = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/api/session`, {
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(bobOpenCode.status).toBe(403)

      const bobSocial = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/social/ws`, {
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(bobSocial.status).toBe(403)

      const bobPreview = await gateway(
        new Request(sitePreviewURL, {
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(bobPreview.status).toBe(403)

      // The desktop's OpenCode client sends the token as a Basic password; only the OpenCode route takes it.
      const basicOpenCode = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/api/session`, {
          headers: { authorization: `Basic ${btoa("opencode:tok_alice")}` },
        }),
      )
      expect(basicOpenCode.status).toBe(200)
      const basicSocial = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/social/messages/chn_x`, {
          headers: { authorization: `Basic ${btoa("opencode:tok_alice")}` },
        }),
      )
      expect(basicSocial.status).toBe(401)

      // OpenCode's clients open a terminal with a ticket and no sign-in. Only that one request gets through, unsigned.
      const terminal = (path: string, headers: Record<string, string> = { upgrade: "websocket" }) =>
        gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/api/experimental/persistent-pty/${path}`, { headers }),
        )
      const forwardedBefore = capturedPrompts.length
      expect(
        (await terminal("pty_1/connect?ticket=t1", { upgrade: "websocket", "x-bwf-user-id": "usr_fake" })).status,
      ).toBe(200)
      expect(capturedPrompts).toHaveLength(forwardedBefore + 1)
      expect((await terminal("pty_1/connect")).status).toBe(401)
      expect((await terminal("pty_1/connect?ticket=t1", {})).status).toBe(401)
      expect((await terminal("pty_1/snapshot?ticket=t1")).status).toBe(401)
      expect((await terminal("shutdown?ticket=t1")).status).toBe(401)

      // Basic is rejected everywhere else; standard Bearer token is accepted on preview origins.
      const legacyBasicPreview = await gateway(
        new Request(sitePreviewURL, {
          headers: { authorization: `Basic ${btoa("opencode:tok_alice")}` },
        }),
      )
      expect(legacyBasicPreview.status).toBe(401)

      // Reserved sandbox internal paths are rejected on previews while user apps can serve /internal/*.
      const previewInternal = await gateway(
        new Request(`${sitePreviewURL}/__bwf_internal__/exec`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ argv: ["id"] }),
        }),
      )
      expect(previewInternal.status).toBe(404)

      // Initial ?auth_token= preview visit exchanges into an HttpOnly preview cookie and redirects cleanly.
      const previewSwap = await gateway(new Request(`${sitePreviewURL}/page?x=1&auth_token=tok_alice`))
      expect(previewSwap.status).toBe(302)
      expect(previewSwap.headers.get("location")).toBe(`${sitePreviewURL}/page?x=1`)
      const previewCookie = previewSwap.headers.get("set-cookie") ?? ""
      expect(previewCookie).toContain("bwf_preview_token=")
      expect(previewCookie).toContain("HttpOnly")

      // The preview reaches the linked sandbox with no preview cookie or spoofed x-bwf-* actor header forwarded.
      const alicePreview = await gateway(
        new Request(`${sitePreviewURL}/page?x=1`, {
          headers: {
            "x-bwf-user-avatar": "https://evil.example/spoof.png",
            cookie: `theme=dark; ${previewCookie.split(";")[0]}`,
          },
        }),
      )
      expect(alicePreview.status).toBe(200)
      expect(capturedPreviews).toHaveLength(1)
      expect(capturedPreviews[0].channelID).toBe(site.id)
      expect(capturedPreviews[0].tenantID).toBe(tenant.id)
      expect(capturedPreviews[0].userID).toBe(alice.userID)
      expect(capturedPreviews[0].avatar).toBe(encodeURIComponent(alice.avatarURL))
      expect(capturedPreviews[0].sandboxKey).toBe(AgentSandbox.sandboxID(Tenant.ID.make(tenant.id), siteWorkspaceID))
      expect(capturedPreviews[0].url).toBe(`${sitePreviewURL}/page?x=1`)
      expect(capturedPreviews[0].cookie).toBe("theme=dark")

      // Preview query strings preserve Vite valueless flags (`?raw`, `?url`) verbatim without adding `=`.
      const viteRawRes = await gateway(
        new Request(`${sitePreviewURL}/src/logo.svg?raw`, {
          headers: { cookie: previewCookie.split(";")[0] },
        }),
      )
      expect(viteRawRes.status).toBe(200)
      expect(capturedPreviews[1].url).toBe(`${sitePreviewURL}/src/logo.svg?raw`)
      expect(capturedPreviews[1].cookie).toBeNull()

      // External callers cannot invoke internal Social DO sync routes directly.
      const externalInternalSocial = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/social/internal/channels/chn_fake1/bind-session`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ openCodeSessionID: "ses_bad" }),
        }),
      )
      expect(externalInternalSocial.status).toBe(404)

      // Control Plane channel creation & session binding propagate authoritatively to Tenant Social DO.
      const createChannelRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/channels`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ name: "Design Review", slug: "design-review", kind: "text" }),
        }),
      )
      expect(createChannelRes.status).toBe(200)
      const createdChannel = decodeChannel(await createChannelRes.json())

      const bindRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/channels/${createdChannel.id}/session`, {
          method: "PUT",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ openCodeSessionID: "ses_shared99" }),
        }),
      )
      expect(bindRes.status).toBe(200)
      expect(capturedSocialSyncs).toEqual([
        {
          tenantID: tenant.id,
          path: "/internal/members/usr_alice1/change",
          body: { role: "owner" },
        },
        {
          tenantID: tenant.id,
          path: `/internal/channels/${site.id}/bind-session`,
          body: { openCodeSessionID: "ses_build_multi1" },
        },
        {
          tenantID: tenant.id,
          path: "/internal/channels",
          body: site,
        },
        { tenantID: tenant.id, path: "/internal/inventory", body: undefined },
        {
          tenantID: tenant.id,
          path: "/internal/channels",
          body: createdChannel,
        },
        {
          tenantID: tenant.id,
          path: `/internal/channels/${createdChannel.id}/bind-session`,
          body: { openCodeSessionID: "ses_shared99" },
        },
      ])

      // Creating a Build channel automatically provisions a multiplayer OpenCode session in TenantOpenCodeDO.
      const createBuildRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/channels`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ name: "Build", slug: "build", kind: "build" }),
        }),
      )
      expect(createBuildRes.status).toBe(200)
      const buildChannel = decodeChannel(await createBuildRes.json())
      expect(buildChannel.kind).toBe("build")
      expect(buildChannel.openCodeSessionID).toBe("ses_build_multi1")
      const buildWorkspaceID = `wrk_${buildChannel.id.slice("chn_".length)}`
      expect(capturedWorkspaceSessions.at(-1)).toEqual({
        tenantID: tenant.id,
        body: { workspaceID: buildWorkspaceID, title: "Build" },
      })

      // A port prefix on the preview host reaches any port the agent serves; no port means the sandbox default.
      const previewsBefore = capturedPreviews.length
      const portURL = new URL(buildChannel.previewURL ?? "")
      portURL.hostname = `3000-${portURL.hostname}`
      await gateway(new Request(`${buildChannel.previewURL}/`, { headers: { authorization: "Bearer tok_alice" } }))
      await gateway(new Request(portURL, { headers: { authorization: "Bearer tok_alice" } }))
      const buildSandbox = AgentSandbox.sandboxID(Tenant.ID.make(tenant.id), buildWorkspaceID)
      expect(capturedPreviews.slice(previewsBefore).map((preview) => [preview.sandboxKey, preview.port])).toEqual([
        [buildSandbox, null],
        [buildSandbox, "3000"],
      ])

      // Channels without compute have no preview origin.
      const textHost = `${createdChannel.id.slice("chn_".length)}-${tenant.id.slice("ten_".length)}.bwf-preview.example`
      const textPreview = await gateway(
        new Request(`https://${textHost}/`, { headers: { authorization: "Bearer tok_alice" } }),
      )
      expect(textPreview.status).toBe(404)

      // The internal session route is not reachable through the public tenant path.
      const external = await gateway(
        new Request(`https://app.bwf.example/t/${tenant.id}/__bwf_internal__/workspace-session`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
          body: JSON.stringify({ workspaceID: buildWorkspaceID, title: "x" }),
        }),
      )
      expect(external.status).toBe(404)
      expect(capturedSocialSyncs).toHaveLength(8)
      expect(capturedSocialSyncs[6]).toEqual({
        tenantID: tenant.id,
        path: `/internal/channels/${buildChannel.id}/bind-session`,
        body: { openCodeSessionID: "ses_build_multi1" },
      })
      expect(capturedSocialSyncs[7]).toEqual({
        tenantID: tenant.id,
        path: "/internal/channels",
        body: buildChannel,
      })

      // Alice invites Bob; Bob discovers the pending invite, accepts it, and gains tenant access.
      const inviteRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/invites`, {
          method: "POST",
          headers: {
            authorization: "Bearer tok_alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: outsider.email, role: "member" }),
        }),
      )
      expect(inviteRes.status).toBe(200)
      const invite = decodeInvite(await inviteRes.json())
      expect(invite.emailDelivered).toBe(true)
      expect(sentInviteEmails).toEqual([
        {
          to: outsider.email,
          tenantName: "BWF Founders",
          inviterName: alice.name,
          role: "member",
        },
      ])

      const resendRes = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/invites/${invite.id}/resend`, {
          method: "POST",
          headers: { authorization: "Bearer tok_alice" },
        }),
      )
      expect(resendRes.status).toBe(200)
      const resent = decodeInvite(await resendRes.json())
      expect(resent.id).toBe(invite.id)
      expect(resent.emailDelivered).toBe(true)
      expect(sentInviteEmails).toHaveLength(2)

      const bobInvitesRes = await gateway(
        new Request("https://app.bwf.example/api/invites", {
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(bobInvitesRes.status).toBe(200)
      const bobInvites = decodePendingInvites(await bobInvitesRes.json())
      expect(bobInvites).toHaveLength(1)
      expect(bobInvites[0].id).toBe(invite.id)

      const acceptRes = await gateway(
        new Request(`https://app.bwf.example/api/invites/${invite.id}/accept`, {
          method: "POST",
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(acceptRes.status).toBe(200)

      const bobPreviewAfterJoin = await gateway(
        new Request(sitePreviewURL, {
          headers: { authorization: "Bearer tok_bob" },
        }),
      )
      expect(bobPreviewAfterJoin.status).toBe(200)
      expect((await recover(site.id, "tok_bob")).status).toBe(200)
      const history = (channel: string, sync = "1") =>
        gateway(
          new Request(
            `https://app.bwf.example/t/${tenant.id}/social/messages/${channel}?before=10&beforeID=msg_a&limit=100`,
            {
              headers: { authorization: "Bearer tok_bob", "x-bwf-sync": sync, "x-bwf-user-id": "usr_other" },
            },
          ),
        )
      expect(await (await history(site.id)).json()).toEqual({ window: "1", actor: outsider.userID })
      expect(await (await history(site.id, "invalid")).json()).toEqual({ window: null, actor: outsider.userID })
      expect((await history("chn_missing")).status).toBe(404)
      const readWindow = (path: string, tag = "") =>
        gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/${path}`, {
            headers: { authorization: "Bearer tok_bob", "x-bwf-sync": "1", "if-none-match": tag },
          }),
        )
      const windows = ["social/inventory", "api/session/ses_build_multi1/message?limit=100&order=desc"]
      const tags = new Map<string, string>()
      for (const path of windows) {
        const first = await readWindow(path)
        expect(first.status).toBe(200)
        expect(first.headers.get("cache-control")).toBe("private, no-store")
        const tag = first.headers.get("etag") ?? ""
        expect(tag).toBeTruthy()
        tags.set(path, tag)
        const same = await readWindow(path, tag)
        expect(same.status).toBe(304)
        expect(await same.text()).toBe("")
        expect((await readWindow(path, '"old"')).status).toBe(200)
      }
      const pending = readWindow("api/event?opening")
      await opening.promise
      const removal = await gateway(
        new Request(`https://app.bwf.example/api/tenants/${tenant.id}/members/${outsider.userID}`, {
          method: "DELETE",
          headers: { authorization: "Bearer tok_alice" },
        }),
      )
      expect(removal.status).toBe(200)
      expect(closed).toEqual([outsider.userID])
      register.resolve()
      expect((await pending).status).toBe(403)
      expect(cancelled).toEqual([outsider.userID])
      // A different isolate can still have a positive membership entry.
      const scopeID = Tenant.ID.make(tenant.id)
      setCachedMembership(outsider.userID, scopeID, { role: "member", name: "Outsider", email: "" }, Date.now())
      for (const [path, tag] of tags) {
        expect((await readWindow(path, tag)).status).toBe(403)
        setCachedMembership(outsider.userID, scopeID, { role: "member", name: "Outsider", email: "" }, Date.now())
      }
      for (const path of [
        "event",
        "session/ses_build_multi1",
        "session/ses_build_multi1/message?cursor=old",
        "session/ses_build_multi1/message/msg_1",
      ]) {
        const resumed = await gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/api/${path}`, {
            headers: { authorization: "Bearer tok_bob" },
          }),
        )
        expect(resumed.status).toBe(403)
        setCachedMembership(outsider.userID, scopeID, { role: "member", name: "Outsider", email: "" }, Date.now())
      }
      for (const action of ["prompt", "abort", "interrupt?resume=true", "revert/stage", "revert/commit"]) {
        const write = await gateway(
          new Request(`https://app.bwf.example/t/${tenant.id}/api/session/ses_build_multi1/${action}`, {
            method: "POST",
            headers: { authorization: "Bearer tok_bob", "content-type": "application/json" },
            body: JSON.stringify({ parts: [{ type: "text", text: "After removal" }] }),
          }),
        )
        expect(write.status).toBe(403)
        setCachedMembership(outsider.userID, scopeID, { role: "member", name: "Outsider", email: "" }, Date.now())
      }
      expect((await recover(site.id, "tok_bob")).status).toBe(403)
      setCachedMembership(outsider.userID, scopeID, { role: "member", name: "Outsider", email: "" }, Date.now())
      expect((await history(site.id)).status).toBe(403)
      invalidateMembership(scopeID)
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })
})
