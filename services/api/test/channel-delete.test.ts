import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeChannel = Schema.decodeUnknownSync(Channel.Info)
const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Channel.Info))
const decodeInvite = Schema.decodeUnknownSync(Tenant.Invite)

const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
const users = new Map([
  ["tok_alice", { userID: User.ID.make("usr_alice1"), email: "alice@bwf.example", name: "Alice" }],
  ["tok_member", { userID: User.ID.make("usr_member1"), email: "member@bwf.example", name: "Member" }],
])

describe("deleting a Build channel", () => {
  test("tears down the session and sandbox before the record, and only for owners and admins", async () => {
    const calls: Array<{ readonly to: string; readonly path: string; readonly body?: unknown }> = []
    let agentDown = false
    const storeLayer = MemoryControlPlaneStore.layer()
    const runtimeLayer = Layer.mergeAll(
      Layer.succeed(
        OpenAuth.Service,
        OpenAuth.Service.of({
          verifyToken: (token) => {
            const user = users.get(token)
            return user
              ? Effect.succeed(user)
              : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
          },
        }),
      ),
      storeLayer,
      ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
      GitHubApp.unconfiguredLayer,
      Braid.unconfiguredLayer,
    )
    const scope = Scope.makeUnsafe()
    const { gateway, store } = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        const gateway = yield* makeGateway({
          domains,
          targets: {
            forwardOpenCode: async (_tenantID, request) => {
              if (request.method !== "DELETE") return Response.json({ id: "ses_build1" })
              if (agentDown) return new Response("{}", { status: 500 })
              calls.push({ to: "opencode", path: new URL(request.url).pathname, body: await request.json() })
              return Response.json({ ok: true })
            },
            forwardSocial: async (_tenantID, request) => {
              if (request.method === "DELETE" || request.method === "PATCH") {
                calls.push({ to: "social", path: `${request.method} ${new URL(request.url).pathname}` })
              }
              return Response.json({ ok: true })
            },
            forwardPreview: async () => new Response("preview"),
            forwardSandbox: async () => Response.json({ ok: true }),
            forwardUserHub: async () => Response.json({ head: 0 }),
          },
        })
        return { gateway, store }
      }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, scope)),
    )
    const api = (path: string, method = "GET", token = "tok_alice", body?: unknown) =>
      gateway(
        new Request(`https://app.bwf.example${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )

    const tenant = decodeTenantSummary(
      await (await api("/api/tenants", "POST", "tok_alice", { name: "Founders", slug: "founders" })).json(),
    )
    const root = `/api/tenants/${tenant.id}/channels`
    const channel = decodeChannel(
      await (await api(root, "POST", "tok_alice", { name: "Build", slug: "build", kind: "build" })).json(),
    )
    const listed = async () => decodeChannels(await (await api(root)).json())

    const invite = decodeInvite(
      await (
        await api(`/api/tenants/${tenant.id}/invites`, "POST", "tok_alice", {
          email: "member@bwf.example",
          role: "member",
        })
      ).json(),
    )
    expect((await api(`/api/invites/${invite.id}/accept`, "POST", "tok_member")).status).toBe(200)
    expect((await api(`${root}/${channel.id}`, "DELETE", "tok_member")).status).toBe(403)

    // Renaming channels requires channel.manage and broadcasts PATCH to social hub.
    const text = (await listed()).find((item) => item.kind === "text")!
    const voice = (await listed()).find((item) => item.kind === "voice")!
    expect((await api(`${root}/${text.id}`, "PATCH", "tok_member", { name: "Nope" })).status).toBe(403)
    expect((await api(`${root}/${text.id}`, "PATCH", "tok_alice", {})).status).toBe(400)
    expect((await api(`${root}/${text.id}`, "PATCH", "tok_alice", { slug: "voice" })).status).toBe(409)
    const renamed = await api(`${root}/${text.id}`, "PATCH", "tok_alice", {
      name: "Announcements",
      slug: "announcements",
    })
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toMatchObject({ id: text.id, name: "Announcements", slug: "announcements" })
    expect(calls).toEqual([{ to: "social", path: `PATCH /internal/channels/${text.id}` }])
    calls.length = 0

    // Text and voice channels can be deleted without invoking OpenCode teardown.
    const deletedText = await api(`${root}/${text.id}`, "DELETE")
    expect(deletedText.status).toBe(200)
    expect(await deletedText.json()).toEqual({ removed: true })
    const deletedVoice = await api(`${root}/${voice.id}`, "DELETE")
    expect(deletedVoice.status).toBe(200)
    expect(await deletedVoice.json()).toEqual({ removed: true })
    expect(calls).toEqual([
      { to: "social", path: `DELETE /internal/channels/${text.id}` },
      { to: "social", path: `DELETE /internal/channels/${voice.id}` },
    ])
    calls.length = 0

    // A failed teardown keeps the Build channel, so the delete can be sent again.
    agentDown = true
    expect((await api(`${root}/${channel.id}`, "DELETE")).status).toBe(503)
    expect(await Effect.runPromise(store.getChannel(tenant.id, channel.id))).toBeDefined()
    expect(calls).toEqual([])

    agentDown = false
    const deleted = await api(`${root}/${channel.id}`, "DELETE")
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ removed: true })
    expect(calls).toEqual([
      {
        to: "opencode",
        path: "/__bwf_internal__/workspace-session",
        body: { workspaceID: `wrk_${channel.id.slice("chn_".length)}`, sessionID: "ses_build1" },
      },
      { to: "social", path: `DELETE /internal/channels/${channel.id}` },
    ])
    expect((await listed()).some((item) => item.id === channel.id)).toBe(false)
    expect((await api(`${root}/${channel.id}`, "DELETE")).status).toBe(404)
    const preview = await gateway(
      new Request(channel.previewURL ?? "", { headers: { authorization: "Bearer tok_alice" } }),
    )
    expect(preview.status).toBe(404)

    // The name is free again.
    const again = await api(root, "POST", "tok_alice", { name: "Build", slug: "build", kind: "build" })
    expect(again.status).toBe(200)

    await Effect.runPromise(Scope.close(scope, Exit.void))
  })
})
