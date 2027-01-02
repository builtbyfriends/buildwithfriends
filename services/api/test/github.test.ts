import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeChannel = Schema.decodeUnknownSync(Channel.Info)
const decodeChannels = Schema.decodeUnknownSync(Schema.Array(Channel.Info))
const decodeConnectStart = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))

const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
const alice = { userID: User.ID.make("usr_alice1"), email: "alice@bwf.example", name: "Alice" }
const bob = { userID: User.ID.make("usr_bob1"), email: "bob@bwf.example", name: "Bob" }
const acme = GitHub.InstallationID.make(7)

/** GitHub as the gateway sees it: alice's GitHub account reaches the `acme` installation. */
const githubLayer = Layer.succeed(
  GitHubApp.Service,
  GitHubApp.Service.of({
    installURL: "https://github.com/apps/buildwf/installations/new",
    authorizeURL: (tenantID, userID) => Effect.succeed(`https://github.example/authorize?state=${tenantID}~${userID}`),
    verifyState: (state) => {
      const [tenantID, userID] = state.split("~")
      return tenantID && userID
        ? Effect.succeed({ tenantID: Tenant.ID.make(tenantID), userID: User.ID.make(userID) })
        : Effect.fail(new BwfError.InvalidRequestError({ message: "This GitHub link expired." }))
    },
    userInstallations: (code) =>
      Effect.succeed(code === "alice-code" ? [{ id: acme, account: "acme", accountType: "Organization" }] : []),
    repositoryInstallation: (fullName) =>
      Effect.succeed(
        fullName === "acme/app" ? acme : fullName === "other/app" ? GitHub.InstallationID.make(99) : undefined,
      ),
    changes: () => Effect.succeed([]),
    change: () => Effect.succeed(undefined),
    installationRepositories: (installationID) =>
      Effect.succeed([
        new GitHub.Repository({ fullName: GitHub.RepositoryName.make("acme/app"), installationID, private: true }),
      ]),
  }),
)

describe("GitHub for Build channel sandboxes", () => {
  test("links only installations a member can reach, and tells channel sandboxes which repo to clone", async () => {
    const configured: Array<{ readonly sandboxKey: string; readonly body: unknown }> = []
    const storeLayer = MemoryControlPlaneStore.layer()
    const runtimeLayer = Layer.mergeAll(
      Layer.succeed(
        OpenAuth.Service,
        OpenAuth.Service.of({
          verifyToken: (token) =>
            token === "tok_alice"
              ? Effect.succeed(alice)
              : token === "tok_bob"
                ? Effect.succeed(bob)
                : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." })),
        }),
      ),
      storeLayer,
      ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
      githubLayer,
      Braid.unconfiguredLayer,
    )
    const scope = Scope.makeUnsafe()
    const gateway = await Effect.runPromise(
      makeGateway({
        domains,
        targets: {
          forwardOpenCode: async () => Response.json({ id: "ses_build1" }),
          forwardSocial: async () => Response.json({ ok: true }),
          forwardPreview: async () => new Response("preview"),
          forwardSandbox: async (sandboxKey, request) => {
            expect(new URL(request.url).pathname).toBe("/__bwf_internal__/git/configure")
            configured.push({ sandboxKey, body: await request.json() })
            return Response.json({ ok: true })
          },
          forwardUserHub: async () => Response.json({ head: 0 }),
        },
      }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, scope)),
    )
    const api = (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
      gateway(
        new Request(`https://app.bwf.example${path}`, {
          method: init.method ?? "GET",
          headers: { authorization: `Bearer ${init.token ?? "tok_alice"}`, "content-type": "application/json" },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        }),
      )

    const tenant = decodeTenantSummary(
      await (await api("/api/tenants", { method: "POST", body: { name: "Founders", slug: "founders" } })).json(),
    )
    const channel = decodeChannel(
      await (
        await api(`/api/tenants/${tenant.id}/channels`, {
          method: "POST",
          body: { name: "Build", slug: "build", kind: "build" },
        })
      ).json(),
    )
    const sandboxKey = AgentSandbox.sandboxID(tenant.id, `wrk_${channel.id.slice("chn_".length)}`)

    // A new Build channel's sandbox learns the tenant has no installations yet.
    expect(configured).toEqual([{ sandboxKey, body: { installations: [], repo: null } }])
    expect(await (await api(`/api/tenants/${tenant.id}/github`)).json()).toEqual({
      installations: [],
      installURL: "https://github.com/apps/buildwf/installations/new",
    })

    // Only a member who manages the tenant may start connecting.
    expect((await api(`/api/tenants/${tenant.id}/github/connect`, { method: "POST", token: "tok_bob" })).status).toBe(
      403,
    )
    const start = decodeConnectStart(
      await (await api(`/api/tenants/${tenant.id}/github/connect`, { method: "POST" })).json(),
    )
    const state = new URL(start.url).searchParams.get("state")!

    // Bob's GitHub sign-in can't use a state naming a tenant he doesn't manage.
    const forged = await gateway(
      new Request(`https://app.bwf.example/api/github/callback?code=alice-code&state=${tenant.id}~${bob.userID}`),
    )
    expect(forged.status).toBe(400)

    // A GitHub account that reaches no installation is sent to install the App.
    const none = await gateway(new Request(`https://app.bwf.example/api/github/callback?code=other&state=${state}`))
    expect(await none.text()).toContain("Install the GitHub App first")

    const callback = await gateway(
      new Request(`https://app.bwf.example/api/github/callback?code=alice-code&state=${state}`),
    )
    expect(callback.status).toBe(200)
    expect(await callback.text()).toContain("<strong>acme</strong>")
    expect(configured.at(-1)).toEqual({ sandboxKey, body: { installations: [7], repo: null } })

    // A repo outside the tenant's installations is refused; one inside is cloned by the channel's sandbox.
    const outside = await api(`/api/tenants/${tenant.id}/channels/${channel.id}/repo`, {
      method: "PUT",
      body: { repo: "other/app" },
    })
    expect(outside.status).toBe(400)
    const set = await api(`/api/tenants/${tenant.id}/channels/${channel.id}/repo`, {
      method: "PUT",
      body: { repo: "acme/app" },
    })
    expect(set.status).toBe(200)
    expect(decodeChannel(await set.json()).repo).toBe(GitHub.RepositoryName.make("acme/app"))
    expect(configured.at(-1)).toEqual({ sandboxKey, body: { installations: [7], repo: "acme/app" } })
    expect(
      decodeChannels(await (await api(`/api/tenants/${tenant.id}/channels`)).json()).find((item) => item.repo)?.repo,
    ).toBe(GitHub.RepositoryName.make("acme/app"))

    expect(await (await api(`/api/tenants/${tenant.id}/github/repositories`)).json()).toEqual([
      { fullName: "acme/app", installationID: 7, private: true },
    ])

    // Unlinking stops the sandbox from signing for that installation; the repo setting stays.
    expect(await (await api(`/api/tenants/${tenant.id}/github/installations/7`, { method: "DELETE" })).json()).toBe(
      true,
    )
    expect(configured.at(-1)).toEqual({ sandboxKey, body: { installations: [], repo: "acme/app" } })

    await Effect.runPromise(Scope.close(scope, Exit.void))
  })
})
