import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { BwfError } from "@bwf/schema/error"
import { Hub } from "@bwf/schema/hub"
import { InviteLink } from "@bwf/schema/invite-link"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"

const origin = "https://app.bwf.example"
const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
// Ids of their own: the gateway caches recently seen users per isolate, across test files.
const people = new Map(
  ["Alice", "Bob", "Carol", "Dave"].map((name) => [
    `tok_${name.toLowerCase()}`,
    {
      userID: User.ID.make(`usr_link${name.toLowerCase()}1`),
      email: `link-${name.toLowerCase()}@bwf.example`,
      name,
    },
  ]),
)
const id = (name: string) => people.get(`tok_${name}`)!.userID

const decodePublish = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ payloads: Schema.Array(Hub.Payload) })),
)
const decodeLink = Schema.decodeUnknownSync(InviteLink.Info)
const decodeLinks = Schema.decodeUnknownSync(Schema.Array(InviteLink.Info))
const decodePreview = Schema.decodeUnknownSync(InviteLink.Preview)
const decodeJoined = Schema.decodeUnknownSync(InviteLink.Joined)
const decodeTenant = Schema.decodeUnknownSync(Tenant.Summary)
const decodeTenants = Schema.decodeUnknownSync(Schema.Array(Tenant.Summary))
const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })))
const decodeBlocks = Schema.decodeUnknownSync(Schema.Array(Tenant.Block))
const decodeInvite = Schema.decodeUnknownSync(Tenant.Invite)

afterEach(() => {
  setSystemTime()
})

async function setup(slug: string) {
  const published: Array<{ userID: string; type: string }> = []
  const revoked: Array<string> = []
  const verifiers = new Map<string, string>()
  const authLayer = Layer.succeed(
    OpenAuth.Service,
    OpenAuth.Service.of({
      verifyToken: (token) => {
        const person = people.get(token)
        return person
          ? Effect.succeed(person)
          : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
      },
    }),
  )
  const storeLayer = MemoryControlPlaneStore.layer()
  const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
  const gateway = await Effect.runPromise(
    makeGateway({
      domains,
      targets: {
        forwardOpenCode: async (_, request) => new Response("{}", { headers: request.headers }),
        forwardSocial: async (_tenantID, request) => {
          revoked.push(new URL(request.url).pathname)
          return new Response("{}", { headers: request.headers })
        },
        forwardPreview: async () => new Response("{}"),
        forwardSandbox: async () => Response.json({ ok: true }),
        forwardUserHub: async (userID, request) => {
          decodePublish(await request.text()).payloads.forEach((payload) =>
            published.push({ userID, type: payload.type }),
          )
          return Response.json({ head: 1 })
        },
      },
      inviteLinks: {
        signIn: {
          start: (redirectURI) => {
            const state = `state${verifiers.size}`
            verifiers.set(state, `verifier${verifiers.size}`)
            return Effect.succeed({
              url: `https://auth.bwf.example/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectURI)}`,
              state,
              verifier: verifiers.get(state)!,
            })
          },
          // The fake provider's code is the token itself.
          finish: ({ code, verifier }) =>
            Array.from(verifiers.values()).includes(verifier)
              ? Effect.succeed(code)
              : Effect.fail(new BwfError.UnauthorizedError({ message: "Couldn't finish signing in." })),
        },
        downloads: async () => ({ mac: "https://downloads.bwf.example/mac.zip" }),
      },
    }).pipe(
      Effect.provide(
        Layer.mergeAll(authLayer, storeLayer, controlLayer, GitHubApp.unconfiguredLayer, Braid.unconfiguredLayer),
      ),
      Effect.provideService(Scope.Scope, Scope.makeUnsafe()),
    ),
  )
  const call = (name: string, method: string, path: string, body?: unknown) =>
    gateway(
      new Request(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer tok_${name}`, "content-type": "application/json" },
        ...(body === undefined ? null : { body: JSON.stringify(body) }),
      }),
    )
  const browse = (path: string, headers: Record<string, string> = {}) =>
    gateway(new Request(`${origin}${path}`, { headers, redirect: "manual" }))

  const tenant = decodeTenant(await (await call("alice", "POST", "/api/tenants", { name: "Founders", slug })).json())
  const channels = decodeChannels(await (await call("alice", "GET", `/api/tenants/${tenant.id}/channels`)).json())
  const text = channels.find((channel) => channel.kind === "text")!.id
  const link = async (name: string, input: unknown = {}) =>
    decodeLink(await (await call(name, "POST", `/api/tenants/${tenant.id}/invite-links`, input)).json())
  const join = (name: string, code: string) => call(name, "POST", `/api/invite-links/${code}/join`)

  /** Follows the browser from the link's button to Google and back, as `name`. */
  const joinInBrowser = async (name: string, code: string) => {
    const left = await browse(`/i/${code}/join`, { "sec-fetch-site": "same-origin" })
    const state = new URL(left.headers.get("location")!).searchParams.get("state")
    const cookie = left.headers.get("set-cookie")!.split(";")[0]
    return browse(`/i/callback?code=tok_${name}&state=${state}`, { cookie })
  }
  return { tenant, text, call, browse, link, join, joinInBrowser, published, revoked }
}

describe("invite links", () => {
  test("someone without an account joins from the browser and lands in the link's channel", async () => {
    const app = await setup("browser-join")
    const link = await app.link("alice", { channelID: app.text })
    expect(link.role).toBe("member")
    expect(link.expiresAt! - link.createdAt).toBe(7 * 24 * 60 * 60 * 1000)

    const page = await app.browse(`/i/${link.code}`)
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(html).toContain("Alice invited you to")
    expect(html).toContain("Founders")
    expect(html).toContain("Continue with Google")

    const back = await app.joinInBrowser("bob", link.code)
    expect(back.status).toBe(302)
    expect(back.headers.get("location")).toBe(`/i/${link.code}`)
    expect(app.published).toContainEqual({ userID: id("bob"), type: "tenant.joined" })

    const joinedCookie = back.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-bwf_joined="))!
    const joined = await (
      await app.browse(`/i/${link.code}`, {
        cookie: joinedCookie.split(";")[0],
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      })
    ).text()
    expect(joined).toContain("You’re in")
    expect(joined).toContain(`bwf://invite/${link.code}`)
    expect(joined).toContain("https://downloads.bwf.example/mac.zip")

    // What the freshly installed app reads after signing in.
    const spaces = decodeTenants(await (await app.call("bob", "GET", "/api/tenants")).json())
    expect(spaces.map((space) => [space.id, space.role, space.landingChannelID as string | undefined])).toEqual([
      [app.tenant.id, "member", app.text],
    ])
    // Having opened it there once, the app has it forgotten.
    await app.call("bob", "DELETE", `/api/tenants/${app.tenant.id}/landing-channel`)
    const later = decodeTenants(await (await app.call("bob", "GET", "/api/tenants")).json())
    expect(later[0].landingChannelID).toBeUndefined()
  })

  test("another site can't start a join, and a sign-in only finishes in the browser that began it", async () => {
    const app = await setup("join-csrf")
    const link = await app.link("alice")
    const crossSite = await app.browse(`/i/${link.code}/join`, { "sec-fetch-site": "cross-site" })
    expect(crossSite.headers.get("location")).toBe(`/i/${link.code}`)

    const left = await app.browse(`/i/${link.code}/join`, { "sec-fetch-site": "same-origin" })
    const state = new URL(left.headers.get("location")!).searchParams.get("state")
    const cookie = left.headers.get("set-cookie")!.split(";")[0]
    expect((await app.browse(`/i/callback?code=tok_bob&state=${state}`)).status).toBe(400)
    expect((await app.browse("/i/callback?code=tok_bob&state=other", { cookie })).status).toBe(400)
    expect(decodeTenants(await (await app.call("bob", "GET", "/api/tenants")).json())).toEqual([])

    // Backing out at Google returns to the invite.
    const cancelled = await app.browse(`/i/callback?error=access_denied&state=${state}`, { cookie })
    expect(cancelled.headers.get("location")).toBe(`/i/${link.code}`)
  })

  test("refuses expired, used-up, cancelled and unknown links, and says why", async () => {
    const app = await setup("dead-links")
    const single = await app.link("alice", { maxUses: 1 })
    expect(decodeJoined(await (await app.join("bob", single.code)).json()).joined).toBe(true)
    // Using it again as a member opens the space and doesn't count.
    expect(decodeJoined(await (await app.join("bob", single.code)).json()).joined).toBe(false)
    expect((await app.join("carol", single.code)).status).toBe(400)
    const usedUp = await (await app.browse(`/i/${single.code}`)).text()
    expect(usedUp).toContain("used up")
    // Someone who joined with it can still get into the app from a browser that doesn't remember them.
    expect(usedUp).toContain(`bwf://invite/${single.code}`)
    const seenByMember = await app.call("bob", "GET", `/api/invite-links/${single.code}`)
    expect(decodePreview(await seenByMember.json())).toMatchObject({ state: "used_up", member: true })

    const cancelled = await app.link("alice")
    expect(
      (await app.call("alice", "DELETE", `/api/tenants/${app.tenant.id}/invite-links/${cancelled.code}`)).status,
    ).toBe(200)
    expect((await app.join("carol", cancelled.code)).status).toBe(400)
    const page = await app.browse(`/i/${cancelled.code}`)
    expect(page.status).toBe(410)
    expect(await page.text()).toContain("canceled")

    const short = await app.link("alice", { expiresIn: 60 })
    setSystemTime(new Date(Date.now() + 61_000))
    expect((await app.join("carol", short.code)).status).toBe(400)
    expect(await (await app.browse(`/i/${short.code}`)).text()).toContain("expired")
    expect((await app.joinInBrowser("carol", short.code)).status).toBe(410)

    expect((await app.browse("/i/2222222222")).status).toBe(404)
    expect((await app.browse("/i/nope")).status).toBe(404)
    const live = await app.call("alice", "GET", `/api/tenants/${app.tenant.id}/invite-links`)
    expect(decodeLinks(await live.json())).toEqual([])
  })

  test("any member makes links up to their own access, and sees and cancels only their own", async () => {
    const app = await setup("link-roles")
    const path = `/api/tenants/${app.tenant.id}/invite-links`
    const forMembers = await app.link("alice")
    const forViewers = await app.link("alice", { role: "viewer" })
    await app.join("bob", forMembers.code)
    await app.join("carol", forViewers.code)

    expect((await app.call("bob", "POST", path, { role: "admin" })).status).toBe(400)
    const bobs = await app.link("bob")
    expect(bobs.role).toBe("member")
    expect((await app.call("carol", "POST", path, { role: "member" })).status).toBe(403)
    expect((await app.link("carol")).role).toBe("viewer")
    expect((await app.call("dave", "POST", path, {})).status).toBe(403)

    expect(decodeLinks(await (await app.call("bob", "GET", path)).json()).map((link) => link.code)).toEqual([bobs.code])
    expect(decodeLinks(await (await app.call("alice", "GET", path)).json())).toHaveLength(4)
    expect((await app.call("bob", "DELETE", `${path}/${forMembers.code}`)).status).toBe(403)
    expect((await app.call("alice", "DELETE", `${path}/${bobs.code}`)).status).toBe(200)

    // Asking again for the same kind of link hands back the one already shared.
    expect((await app.link("alice")).code).toBe(forMembers.code)
    expect((await app.link("alice", { channelID: app.text })).code).not.toBe(forMembers.code)
    expect((await app.link("alice", { expiresIn: null })).expiresAt).toBeUndefined()
  })

  test("a blocked person can't come back through a link until an admin lets them", async () => {
    const app = await setup("link-blocks")
    const link = await app.link("alice")
    await app.join("bob", link.code)
    const blocks = `/api/tenants/${app.tenant.id}/blocks`
    expect((await app.call("bob", "PUT", `${blocks}/${id("alice")}`)).status).toBe(403)
    expect((await app.call("alice", "PUT", `${blocks}/${id("alice")}`)).status).toBe(400)
    expect((await app.call("alice", "PUT", `${blocks}/${id("carol")}`)).status).toBe(404)

    expect((await app.call("alice", "PUT", `${blocks}/${id("bob")}`)).status).toBe(200)
    expect(app.published).toContainEqual({ userID: id("bob"), type: "tenant.left" })
    expect(app.revoked).toContain(`/internal/members/${id("bob")}/change`)
    expect((await app.join("bob", link.code)).status).toBe(403)
    expect((await app.joinInBrowser("bob", link.code)).status).toBe(403)
    expect(decodeBlocks(await (await app.call("alice", "GET", blocks)).json()).map((block) => block.name)).toEqual([
      "Bob",
    ])

    expect((await app.call("alice", "DELETE", `${blocks}/${id("bob")}`)).status).toBe(200)
    expect((await app.join("bob", link.code)).status).toBe(200)

    // Plain removal doesn't block; a fresh email invite lifts a block.
    await app.call("alice", "DELETE", `/api/tenants/${app.tenant.id}/members/${id("bob")}`)
    expect((await app.join("bob", link.code)).status).toBe(200)
    await app.call("alice", "PUT", `${blocks}/${id("bob")}`)
    const invite = decodeInvite(
      await (
        await app.call("alice", "POST", `/api/tenants/${app.tenant.id}/invites`, {
          email: "link-bob@bwf.example",
          role: "member",
        })
      ).json(),
    )
    expect((await app.call("bob", "POST", `/api/invites/${invite.id}/accept`)).status).toBe(200)
    expect(decodeBlocks(await (await app.call("alice", "GET", blocks)).json())).toEqual([])
  })

  test("an admin cancels a pending email invite", async () => {
    const app = await setup("cancel-email")
    await app.call("carol", "GET", "/api/tenants")
    const path = `/api/tenants/${app.tenant.id}/invites`
    const invite = decodeInvite(
      await (await app.call("alice", "POST", path, { email: "link-carol@bwf.example", role: "member" })).json(),
    )
    expect((await app.call("carol", "DELETE", `${path}/${invite.id}`)).status).toBe(403)
    expect(await (await app.call("alice", "DELETE", `${path}/${invite.id}`)).json()).toEqual({ removed: true })
    expect(await (await app.call("alice", "DELETE", `${path}/${invite.id}`)).json()).toEqual({ removed: false })
    expect(app.published.filter((event) => event.type === "invite.cancelled")).toEqual([
      { userID: id("carol"), type: "invite.cancelled" },
    ])
    expect((await app.call("carol", "POST", `/api/invites/${invite.id}/accept`)).status).toBe(404)
  })
})
