import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { HubEngine } from "@bwf/core/hub/engine"
import type { SocialEngine } from "@bwf/core/social/engine"
import { BwfError } from "@bwf/schema/error"
import { Hub } from "@bwf/schema/hub"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"

const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
// Ids of their own: the gateway caches recently seen users per isolate, across test files.
const alice = { userID: User.ID.make("usr_hubalice1"), email: "hub-alice@bwf.example", name: "Alice" }
const bob = { userID: User.ID.make("usr_hubbob1"), email: "hub-bob@bwf.example", name: "Bob" }
const decodePublish = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ payloads: Schema.Array(Hub.Payload) })),
)
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(Hub.State))
const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const params = bindings.map((value): string | number | null | Uint8Array => {
        if (value === null || typeof value === "string" || typeof value === "number") return value
        if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        if (typeof value === "boolean") return value ? 1 : 0
        return null
      })
      const statement = db.query<Row, Array<string | number | null | Uint8Array>>(query)
      if (query.trim().toUpperCase().startsWith("SELECT")) {
        return { toArray: () => statement.all(...params) }
      }
      statement.run(...params)
      return { toArray: () => [] }
    },
  }
}

/** Each user's hub log, served over the same internal routes as the hub Durable Object. */
function makeHubs() {
  const logs = new Map<string, SocialEngine.SqlStorageAdapter>()
  const upgrades: Array<{ userID: string; authorization: string | null; url: string }> = []
  const logFor = (userID: string) => {
    const existing = logs.get(userID)
    if (existing) return existing
    const sql = sqliteAdapter()
    HubEngine.migrate(sql)
    logs.set(userID, sql)
    return sql
  }
  return {
    upgrades,
    payloads: (userID: string) =>
      HubEngine.replay(logFor(userID), { epoch: HubEngine.epoch(logFor(userID)), after: 0 }),
    forwardSandbox: async () => Response.json({ ok: true }),
    forwardUserHub: async (userID: User.ID, request: Request) => {
      const sql = logFor(userID)
      const url = new URL(request.url)
      if (request.headers.get("upgrade") === "websocket") {
        upgrades.push({ userID, authorization: request.headers.get("authorization"), url: request.url })
        return new Response("upgraded", { status: 200 })
      }
      if (url.pathname === "/internal/head") {
        return new Response(JSON.stringify({ epoch: HubEngine.epoch(sql), head: HubEngine.head(sql) }))
      }
      if (url.pathname === "/internal/state") {
        return new Response(
          JSON.stringify({
            epoch: HubEngine.epoch(sql),
            head: HubEngine.head(sql),
            attention: HubEngine.listAttention(sql, { includeHidden: true }),
          }),
        )
      }
      HubEngine.append(sql, decodePublish(await request.text()).payloads, 1_000)
      return new Response(JSON.stringify({ head: HubEngine.head(sql) }))
    },
  }
}

describe("@bwf/api user hub", () => {
  test("a claim reaches the people who have the item and makes none for those who don't", () => {
    const sql = sqliteAdapter()
    HubEngine.migrate(sql)
    const claim = {
      actor: "human" as const,
      item: { dedup_key: "mention:ten_1:chn_1:msg_1:usr_1", claimed_by_user_id: "usr_1", claimed_by_name: "Alice" },
    }
    expect(HubEngine.upsertAttention(sql, claim)).toEqual({ applied: false, reason: "unknown_item" })
    expect(HubEngine.listAttention(sql, { includeHidden: true })).toEqual([])

    HubEngine.upsertAttention(sql, {
      actor: "agent",
      epoch: 1,
      item: { dedup_key: claim.item.dedup_key, title: "Bob mentioned you" },
    })
    expect(HubEngine.upsertAttention(sql, claim)).toMatchObject({
      applied: true,
      item: { title: "Bob mentioned you", claimed_by_name: "Alice" },
    })
  })

  test("publishes membership changes to each user's hub and serves the snapshot they resume from", async () => {
    const hubs = makeHubs()
    const authLayer = Layer.succeed(
      OpenAuth.Service,
      OpenAuth.Service.of({
        verifyToken: (token) => {
          if (token === "tok_alice") return Effect.succeed(alice)
          if (token === "tok_bob") return Effect.succeed(bob)
          return Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
        },
      }),
    )
    const storeLayer = MemoryControlPlaneStore.layer()
    const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
    const scope = Scope.makeUnsafe()
    const phases: Array<string | null> = []
    const failedCommits: string[] = []
    const gateway = await Effect.runPromise(
      makeGateway({
        domains,
        targets: {
          forwardOpenCode: async (_, request) => {
            if (new URL(request.url).pathname !== "/__bwf_internal__/member-events") return new Response("{}")
            expect(request.headers.get("x-bwf-user-id")).toBe(bob.userID)
            phases.push(request.headers.get("x-bwf-member-phase"))
            // First owner unavailable, then an older owner without gate support.
            if (phases.length <= 2) return new Response(null, { status: phases.length === 1 ? 503 : 204 })
            return new Response(null, { status: 204, headers: request.headers })
          },
          forwardSocial: async (_, request) => {
            const id = request.headers.get("x-bwf-member-change")
            if (id && request.headers.get("x-bwf-member-phase") === "commit" && phases.includes("abort")) {
              failedCommits.push(id)
              return new Response(null, { status: 503 })
            }
            return new Response("{}", { headers: request.headers })
          },
          forwardPreview: async () => new Response("{}"),
          forwardSandbox: async () => Response.json({ ok: true }),
          forwardUserHub: hubs.forwardUserHub,
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(authLayer, storeLayer, controlLayer, GitHubApp.unconfiguredLayer, Braid.unconfiguredLayer),
        ),
        Effect.provideService(Scope.Scope, scope),
      ),
    )
    const call = (token: string, method: string, path: string, body?: unknown) =>
      gateway(
        new Request(`https://app.bwf.example${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? null : { body: JSON.stringify(body) }),
        }),
      )
    const kinds = (userID: string) => {
      const replay = hubs.payloads(userID)
      return replay.kind === "events" ? replay.events.map((event) => event.payload.type) : []
    }

    // Bob signs in once, so the gateway knows his email belongs to him.
    expect((await call("tok_bob", "GET", "/api/tenants")).status).toBe(200)

    const tenant = decodeTenantSummary(
      await (await call("tok_alice", "POST", "/api/tenants", { name: "Founders", slug: "founders" })).json(),
    )
    expect(kinds(alice.userID)).toEqual(["tenant.joined"])

    expect(
      (await call("tok_alice", "POST", `/api/tenants/${tenant.id}/invites`, { email: bob.email, role: "member" }))
        .status,
    ).toBe(200)
    expect(kinds(bob.userID)).toEqual(["invite.received"])

    // The snapshot holds the pending invite and the seq that already covers it.
    const stateRes = await call("tok_bob", "GET", "/u/state")
    expect(stateRes.status).toBe(200)
    const state = decodeState(await stateRes.text())
    expect(state.seq).toBe(1)
    expect(state.tenants).toEqual([])
    expect(state.invites.map((invite) => invite.tenantName)).toEqual(["Founders"])

    const inviteID = state.invites[0].id
    expect((await call("tok_bob", "POST", `/api/invites/${inviteID}/accept`)).status).toBe(200)
    expect(kinds(bob.userID)).toEqual(["invite.received", "invite.accepted", "tenant.joined"])

    expect((await call("tok_alice", "PATCH", `/api/tenants/${tenant.id}`, { name: "Founders Club" })).status).toBe(200)
    expect(
      (await call("tok_alice", "PATCH", `/api/tenants/${tenant.id}/members/${bob.userID}`, { role: "admin" })).status,
    ).toBe(200)
    expect(phases).toEqual([])
    const remove = () => call("tok_alice", "DELETE", `/api/tenants/${tenant.id}/members/${bob.userID}`)
    expect((await remove()).status).toBe(503)
    expect(phases).toEqual(["prepare", "prepare", "abort"])
    expect(kinds(bob.userID).at(-1)).toBe("tenant.role_changed")
    expect(decodeState(await (await call("tok_bob", "GET", "/u/state")).text()).tenants).toHaveLength(1)
    const saved = await remove()
    expect(saved.status).toBe(503)
    expect(await saved.text()).toContain("Membership saved")
    expect(phases.slice(-3)).toEqual(["prepare", "commit", "commit"])
    expect(failedCommits).toHaveLength(2)
    expect(failedCommits[0]).toBe(failedCommits[1])
    expect(decodeState(await (await call("tok_bob", "GET", "/u/state")).text()).tenants).toEqual([])
    expect(kinds(bob.userID).at(-1)).toBe("tenant.left")
    expect((await remove()).status).toBe(200)
    expect(kinds(alice.userID)).toEqual(["tenant.joined", "tenant.updated"])
    expect(kinds(bob.userID)).toEqual([
      "invite.received",
      "invite.accepted",
      "tenant.joined",
      "tenant.updated",
      "tenant.role_changed",
      "tenant.left",
    ])

    // The socket reaches only the verified user's own hub, without their token.
    expect((await call("tok_bob", "GET", "/u/ws")).status).toBe(426)
    const upgrade = await gateway(
      new Request("https://app.bwf.example/u/ws?auth_token=tok_bob", { headers: { upgrade: "websocket" } }),
    )
    expect(upgrade.status).toBe(200)
    expect(hubs.upgrades).toEqual([{ userID: bob.userID, authorization: null, url: "https://app.bwf.example/u/ws" }])
    expect((await gateway(new Request("https://app.bwf.example/u/state"))).status).toBe(401)
  })
})
