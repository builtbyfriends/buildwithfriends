import { describe, expect, test } from "bun:test"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHub } from "@bwf/schema/github"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect } from "effect"
import { normalizeBraidUrl, resolveQuarantineTenant } from "../src/braid-repos.js"

describe("Braid URL SSRF protection (H3)", () => {
  const blockedUrls = [
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://10.0.0.1/braid",
    "https://172.16.0.1/braid",
    "https://192.168.1.10/braid",
    "https://169.254.169.254/latest/meta-data",
    "https://braid.internal/api",
    "https://metadata.google.internal/",
    "http://braid.example.com/",
    "https://user:pass@braid.example.com/",
  ]

  for (const url of blockedUrls) {
    test(`rejects ${url}`, async () => {
      const result = await Effect.runPromise(Effect.result(normalizeBraidUrl(url)))
      expect(result._tag).toBe("Failure")
    })
  }

  test("accepts public https:// URLs and trims trailing slashes", async () => {
    const normalized = await Effect.runPromise(normalizeBraidUrl("https://braid.example.com/hub/"))
    expect(normalized).toBe("https://braid.example.com/hub")
  })

  describe("Round-2 SSRF edge cases (R2-6)", () => {
    const r2BlockedUrls = [
      "https://localhost../api",
      "https://braid.internal../api",
      "https://braid..example.com/api",
      "https://[64:ff9b::169.254.169.254]/latest/meta-data",
      "https://[::127.0.0.1]/admin",
      "https://[ff02::1]/multicast",
      "https://[fec0::1]/site-local",
      "https://[2002:7f00:0001::]/6to4",
      "https://[2001:0000::]/teredo",
      "https://[2606:4700:4700::1111]/raw-ipv6",
      "https://192.0.0.1/ietf",
      "https://198.18.0.1/bench",
      "https://198.19.255.254/bench",
      "https://224.0.0.1/multicast",
      "https://240.0.0.1/reserved",
      "https://255.255.255.255/broadcast",
    ]

    for (const url of r2BlockedUrls) {
      test(`rejects ${url}`, async () => {
        const result = await Effect.runPromise(Effect.result(normalizeBraidUrl(url)))
        expect(result._tag).toBe("Failure")
      })
    }

    test("allows http://[::1] only when allowLoopback is true, and still blocks non-loopback IPv6", async () => {
      const ok = await Effect.runPromise(normalizeBraidUrl("http://[::1]:8080/hub/", { allowLoopback: true }))
      expect(ok).toBe("http://[::1]:8080/hub")

      const blocked = await Effect.runPromise(
        Effect.result(normalizeBraidUrl("https://[64:ff9b::127.0.0.1]/hub", { allowLoopback: true })),
      )
      expect(blocked._tag).toBe("Failure")
    })
  })
})

describe("Quarantine issue tenant routing (R2-4)", () => {
  const installationID = GitHub.InstallationID.make(42)
  const repoB = GitHub.RepositoryName.make("acme/repo-b")
  const tenantA = Tenant.ID.make("ten_alpha")
  const tenantB = Tenant.ID.make("ten_beta")
  const userID = User.ID.make("usr_test1")

  test("routes to the tenant whose braidSource.gateRepo matches input.repo", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        yield* store.addGitHubInstallations({
          tenantID: tenantA,
          installations: [{ id: installationID, account: "acme", accountType: "Organization" }],
          addedBy: userID,
          now: 1,
        })
        yield* store.addGitHubInstallations({
          tenantID: tenantB,
          installations: [{ id: installationID, account: "acme", accountType: "Organization" }],
          addedBy: userID,
          now: 2,
        })
        yield* store.setBraidSource({
          tenantID: tenantB,
          url: "https://braid.example.com",
          apiKey: "key",
          gateUrl: "https://gate.example.com",
          gateKey: "gkey",
          gateRepo: repoB,
          addedBy: userID,
          now: 2,
        })
        return yield* resolveQuarantineTenant(installationID, repoB)
      }).pipe(Effect.provide(MemoryControlPlaneStore.layer())),
    )
    expect(res).toEqual({ ok: true, tenantID: tenantB })
  })

  test("fails closed when multiple tenants share an installation and none matches gateRepo", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        yield* store.addGitHubInstallations({
          tenantID: tenantA,
          installations: [{ id: installationID, account: "acme", accountType: "Organization" }],
          addedBy: userID,
          now: 1,
        })
        yield* store.addGitHubInstallations({
          tenantID: tenantB,
          installations: [{ id: installationID, account: "acme", accountType: "Organization" }],
          addedBy: userID,
          now: 2,
        })
        return yield* resolveQuarantineTenant(installationID, repoB)
      }).pipe(Effect.provide(MemoryControlPlaneStore.layer())),
    )
    expect(res.ok).toBe(false)
  })

  test("resolves sole linked tenant when only one tenant is linked to the installation", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        yield* store.addGitHubInstallations({
          tenantID: tenantA,
          installations: [{ id: installationID, account: "acme", accountType: "Organization" }],
          addedBy: userID,
          now: 1,
        })
        return yield* resolveQuarantineTenant(installationID, repoB)
      }).pipe(Effect.provide(MemoryControlPlaneStore.layer())),
    )
    expect(res).toEqual({ ok: true, tenantID: tenantA })
  })
})
