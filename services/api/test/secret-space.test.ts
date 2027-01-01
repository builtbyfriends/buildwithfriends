import { expect, test } from "bun:test"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { SecretVault } from "@bwf/core/secret/service"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"
import type { UpstreamTargets } from "../src/gateway.js"

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
const people = new Map(
  ["emily", "hannah"].map((name) => [
    `tok_${name}`,
    { userID: User.ID.make(`usr_${name}1`), email: `${name}@opengames.example`, name },
  ]),
)
const ok = async () => Response.json({ ok: true })
const targets: UpstreamTargets = {
  forwardOpenCode: ok,
  forwardSocial: ok,
  forwardPreview: ok,
  forwardSandbox: ok,
  forwardUserHub: ok,
}

test("secrets answer only people in their space, and login codes only their recipient", async () => {
  const auth = Layer.succeed(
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
  const store = MemoryControlPlaneStore.layer()
  const control = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(store))
  const runtime = Layer.mergeAll(auth, store, control, GitHubApp.unconfiguredLayer, Braid.unconfiguredLayer)
  const secretVault = SecretVault.makeSecretVaultService({
    store: SecretVault.makeMemorySecretStore(),
    kek: { masterKey: "space-test-kek" },
  })
  const gateway = await Effect.runPromise(
    makeGateway({ domains, targets, secretVault, secretInboxWebhookSecret: "hook" }).pipe(
      Effect.provide(runtime),
      Effect.provideService(Scope.Scope, Scope.makeUnsafe()),
    ),
  )
  const post = (name: string, path: string, body: unknown, space?: string) =>
    gateway(
      new Request(`https://app.bwf.example${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer tok_${name}`,
          "content-type": "application/json",
          ...(space ? { "x-bwf-space-id": space } : null),
        },
        body: JSON.stringify(body),
      }),
    )
  const created = await post("emily", "/api/tenants", { name: "Open Games", slug: "open-games" })
  const space = decodeTenantSummary(await created.json()).id
  const secret = {
    name: "STORE_KEY",
    value: "not-a-real-key-123456",
    kind: "api_key",
    scope: "space",
    allowed_hosts: ["api.example.com"],
    rotation: {
      provider: "example",
      management_url: "https://example.com/keys",
      strategy: "manual_guided",
      cadence_days: 90,
    },
  }
  const query = { queries: ["STORE_KEY"] }

  expect((await post("emily", "/api/secrets/create", secret, space)).status).toBe(201)
  const member = await post("emily", "/api/secrets/find", query, space)
  expect(member.status).toBe(200)
  expect(await member.text()).toContain("STORE_KEY")

  for (const path of ["find", "create"]) {
    expect((await post("hannah", `/api/secrets/${path}`, { ...secret, ...query }, space)).status).toBe(403)
  }
  expect((await post("hannah", `/api/secrets/find?space_id=${space}`, query)).status).toBe(403)
  expect((await post("emily", "/api/secrets/find", query, "not-a-space")).status).toBe(400)

  const mail = { to: "Emily@opengames.example", from: "login@shop.example", subject: "Your code", text: "Code: 482913" }
  const deliver = (headers: Record<string, string>) =>
    gateway(
      new Request("https://app.bwf.example/api/secrets/inbox/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(mail),
      }),
    )
  const codes = async (name: string, query = "") => {
    const response = await gateway(
      new Request(`https://app.bwf.example/api/secrets/inbox/latest${query}`, {
        headers: { authorization: `Bearer tok_${name}` },
      }),
    )
    expect(response.status).toBe(200)
    return response.text()
  }
  expect((await deliver({})).status).toBe(401)
  expect((await deliver({ "x-bwf-inbox-secret": "hook" })).status).toBe(200)
  expect(await codes("emily")).toContain("482913")
  expect(await codes("hannah")).not.toContain("482913")
  expect(await codes("hannah", "?to=emily@opengames.example")).not.toContain("482913")
})
