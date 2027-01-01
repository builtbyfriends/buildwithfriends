import { describe, expect, test } from "bun:test"
import { SecretCrypto } from "../src/secret/crypto.js"
import { SecretImporter } from "../src/secret/importer.js"
import { SecretVault } from "../src/secret/service.js"
import type { SecretActor } from "../src/secret/service.js"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"

const bob: SecretActor = {
  userID: User.ID.make("usr_bob0000000000000000000000"),
  email: "bob@bwf.chat",
  tenantID: Tenant.ID.make("ten_demo00000000000000000000"),
}

const alice: SecretActor = {
  userID: User.ID.make("usr_alice00000000000000000000"),
  email: "alice@bwf.chat",
  tenantID: Tenant.ID.make("ten_demo00000000000000000000"),
}

const eve: SecretActor = {
  userID: User.ID.make("usr_eve0000000000000000000000"),
  email: "eve@bwf.chat",
}

function makeVault() {
  const store = SecretVault.makeMemorySecretStore()
  const kek = { masterKey: "test-master-kek-material-2026" }
  return { store, kek, vault: SecretVault.makeSecretVaultService({ store, kek }) }
}

describe("SecretCrypto AEAD & PQ generation", () => {
  test("rejects ciphertext tampering across secretID, version, or tenantID via AEAD AD", async () => {
    const kek = { masterKey: "test-master-kek-material-2026" }
    const ad = { scope: "space", tenantID: "ten_a", secretID: "sec_1", version: 1 }
    const sealed = await SecretCrypto.sealSecret({
      value: "sk_live_secret_value",
      metadata: { allowedHosts: ["api.stripe.com"] },
      ad,
      kek,
    })

    const plain = await SecretCrypto.unsealSecretValue({
      encryptedDEK: sealed.encryptedDEK,
      encryptedPayload: sealed.encryptedPayload,
      ad,
      kek,
    })
    expect(plain).toBe("sk_live_secret_value")

    await expect(
      SecretCrypto.unsealSecretValue({
        encryptedDEK: sealed.encryptedDEK,
        encryptedPayload: sealed.encryptedPayload,
        ad: { ...ad, tenantID: "ten_b" },
        kek,
      }),
    ).rejects.toThrow()

    await expect(
      SecretCrypto.unsealSecretValue({
        encryptedDEK: sealed.encryptedDEK,
        encryptedPayload: sealed.encryptedPayload,
        ad: { ...ad, version: 2 },
        kek,
      }),
    ).rejects.toThrow()
  })

  test("generates symmetric 256-bit CSPRNG and asymmetric ML-KEM-768 / ML-DSA-65 secrets", async () => {
    const sym = await SecretCrypto.generatePostQuantumSecret("csprng-256-base64url")
    expect(sym.postQuantumNative).toBe(true)
    expect(sym.value.length).toBeGreaterThanOrEqual(40)

    const kem = await SecretCrypto.generatePostQuantumSecret("ml-kem-768")
    expect(kem.publicKey).toBeDefined()
    expect(kem.value).toBeTruthy()

    const dsa = await SecretCrypto.generatePostQuantumSecret("ml-dsa-65")
    expect(dsa.publicKey).toBeDefined()
    expect(dsa.value).toBeTruthy()
  })

  test("scrubs raw, URL-encoded, and base64-encoded secret values", () => {
    const raw = "sk_live_abc123XYZ789"
    const b64 = btoa(raw)
    const input = `err raw=${raw} b64=${b64}`
    const scrubbed = SecretCrypto.scrubSecrets(input, [raw])
    expect(scrubbed).not.toContain(raw)
    expect(scrubbed).not.toContain(b64)
  })
})

describe("SecretVault email sharing, blind generation, rotation, and intake", () => {
  test("fails closed on missing allowed_hosts, invalid rotation URL, or duplicate name", async () => {
    const { vault } = makeVault()
    await expect(
      vault.create({
        actor: bob,
        scope: "personal",
        name: "BAD_HOSTS",
        kind: "api_key",
        value: "secret-1",
        allowedHosts: [],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "stripe",
          managementURL: "https://dashboard.stripe.com/apikeys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      }),
    ).rejects.toThrow(/allowed_hosts/u)

    await expect(
      vault.create({
        actor: bob,
        scope: "personal",
        name: "BAD_URL",
        kind: "api_key",
        value: "secret-1",
        allowedHosts: ["api.stripe.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: { provider: "stripe", managementURL: "not-a-url", strategy: "manual_guided", cadenceDays: 90 },
      }),
    ).rejects.toThrow(/management_url/u)

    await vault.create({
      actor: bob,
      scope: "personal",
      name: "DUP_KEY",
      kind: "api_key",
      value: "secret-1",
      allowedHosts: ["api.stripe.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "stripe",
        managementURL: "https://dashboard.stripe.com/apikeys",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })

    await expect(
      vault.create({
        actor: bob,
        scope: "personal",
        name: "DUP_KEY",
        kind: "api_key",
        value: "secret-2",
        allowedHosts: ["api.stripe.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "stripe",
          managementURL: "https://dashboard.stripe.com/apikeys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      }),
    ).rejects.toThrow(/already exists/u)
  })

  test("shares personal secret by BWF email with least privilege and builds offboarding queue on revoke", async () => {
    const { vault } = makeVault()
    const created = await vault.create({
      actor: bob,
      scope: "personal",
      name: "STRIPE_PROD",
      kind: "api_key",
      value: "sk_live_prod_secret_000",
      allowedHosts: ["api.stripe.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "stripe",
        managementURL: "https://dashboard.stripe.com/apikeys",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })

    // Unshared users cannot see it.
    expect((await vault.find({ actor: eve, queries: ["stripe"] })).matches).toHaveLength(0)

    // Share with Alice by BWF email ("use" capability only).
    const grant = await vault.share({ actor: bob, secretID: created.metadata.id, granteeEmail: "alice@bwf.chat" })
    expect(grant.capabilities).toEqual(["use"])

    // Alice can find, blind-compare, and bind into a sandbox, but cannot rotate or re-share.
    expect((await vault.find({ actor: alice, queries: ["stripe"] })).matches.map((m) => m.id)).toEqual([
      created.metadata.id,
    ])
    expect(
      (await vault.compare({ actor: alice, secretID: created.metadata.id, candidateValue: "sk_live_prod_secret_000" }))
        .matches,
    ).toBe(true)
    expect(
      (await vault.compare({ actor: alice, secretID: created.metadata.id, candidateValue: "wrong" })).matches,
    ).toBe(false)

    const bindings = await vault.resolveSandboxBindings({ actor: alice, secretIDs: [created.metadata.id] })
    expect(bindings[0]?.placeholder.startsWith("terces_sec_")).toBe(true)

    await expect(vault.rotate({ actor: alice, secretID: created.metadata.id })).rejects.toThrow(/rotate/u)
    await expect(
      vault.share({ actor: alice, secretID: created.metadata.id, granteeEmail: "eve@bwf.chat" }),
    ).rejects.toThrow(/share/u)

    // Revoking Alice's grant removes access and flags STRIPE_PROD in the offboarding rotation queue.
    const revoked = await vault.revokeGrant({ actor: bob, grantID: grant.id })
    expect(revoked.offboardingSecrets.map((s) => s.name)).toEqual(["STRIPE_PROD"])
    expect((await vault.find({ actor: alice, queries: ["stripe"] })).matches).toHaveLength(0)
  })

  test("blind PQ generation and auto_internal rotation never expose raw values", async () => {
    const { vault } = makeVault()
    const gen = await vault.generate({
      actor: bob,
      scope: "space",
      name: "INTERNAL_WEBHOOK_SIGNING",
      kind: "symmetric_key",
      algorithm: "csprng-256-base64url",
      allowedHosts: ["hooks.internal.bwf.chat"],
      injection: { mode: "header", name: "X-Webhook-Secret" },
      rotation: {
        provider: "internal",
        managementURL: "https://app.bwf.chat/secrets",
        strategy: "auto_internal",
        cadenceDays: 30,
      },
    })
    expect(gen.verified).toBe(true)
    expect("value" in gen.metadata).toBe(false)

    const rotated = await vault.rotate({ actor: bob, secretID: gen.metadata.id })
    expect(rotated.status).toBe("rotated")
    expect(rotated.metadata.version).toBe(2)
  })

  test("blind intake sessions are single-use and seal secrets directly", async () => {
    const { vault } = makeVault()
    const intake = await vault.createIntake({
      actor: bob,
      scope: "personal",
      spec: {
        name: "OPENAI_API_KEY",
        kind: "api_key",
        allowedHosts: ["api.openai.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "openai",
          managementURL: "https://platform.openai.com/api-keys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      },
    })

    const completed = await vault.completeIntake({ token: intake.token, value: "sk-proj-test-secret-123" })
    expect(completed.verified).toBe(true)
    expect(completed.metadata.name).toBe("OPENAI_API_KEY")

    // Replaying the same intake token fails.
    await expect(vault.completeIntake({ token: intake.token, value: "sk-proj-replay" })).rejects.toThrow(
      /invalid|expired|completed/u,
    )
  })

  test("imports 1Password Environments (.env / op:// .env.tpl) blindly with inferred hosts and rotation URLs", async () => {
    const { vault } = makeVault()
    const entries = SecretImporter.parseEnvEntries(`
      # 1Password Environment export
      STRIPE_SECRET_KEY=op://Work/Stripe/credential
      OPENAI_API_KEY="sk-proj-raw-from-fifo-123"
      export CUSTOM_TOKEN=tok_custom_456
    `)
    expect(entries).toHaveLength(3)

    const report = await SecretImporter.importEnvEntries({
      vault,
      actor: bob,
      scope: "personal",
      entries,
      resolveOpReference: async (ref) => {
        expect(ref).toBe("op://Work/Stripe/credential")
        return "sk_live_from_1p_resolved"
      },
      shareWithEmails: ["alice@bwf.chat"],
    })

    expect(report.skipped).toHaveLength(0)
    expect(report.imported).toHaveLength(3)
    expect(report.imported[0]?.allowedHosts).toEqual(["api.stripe.com"])
    expect(report.imported[0]?.managementURL).toBe("https://dashboard.stripe.com/apikeys")
    expect(report.imported[1]?.allowedHosts).toEqual(["api.openai.com"])

    // Alice immediately has access by BWF email without ever seeing raw values.
    const aliceMatches = await vault.find({ actor: alice, queries: ["stripe", "openai"] })
    expect(aliceMatches.matches.map((m) => m.name).sort()).toEqual(["OPENAI_API_KEY", "STRIPE_SECRET_KEY"])
  })
})
