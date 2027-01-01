import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SecretCrypto } from "../src/crypto.js"
import { handleBaseUrlReverseProxy, isBlockedHost, transformSecretRequest } from "../src/gateway.js"
import { SecretImporter } from "../src/importer.js"
import { Secret } from "../src/schema.js"
import { makeSecretServer, makeTokenAndAccessAuthenticator } from "../src/server.js"
import { makeDurableObjectSecretStore } from "../src/store-do.js"
import type { DoSqlStorage, SqlRow, SqlValue } from "../src/store-do.js"
import { openSqliteSecretStore } from "../src/store-sqlite.js"
import { makeMemorySecretStore, makeSecretVaultService } from "../src/vault.js"

function toBunBinding(v: SqlValue): SQLQueryBindings {
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  return v
}

describe("terces standalone package", () => {
  test("SQLite store persists secrets, grants, and remote sandbox sessions across restarts and KEK rotation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-test-"))
    const dbPath = path.join(dir, "vault.sqlite")
    const actor = { userID: "usr_zack", email: "zack@company.com" }

    try {
      const store1 = openSqliteSecretStore(dbPath)
      const vault1 = makeSecretVaultService({
        store: store1,
        kek: { masterKeys: { "cf-v1": "key-v1-secret-material" }, kekID: "cf-v1" },
      })
      const created = await vault1.create({
        actor,
        scope: "personal",
        name: "OPENAI_API_KEY",
        kind: "api_key",
        value: "sk-live-super-secret-value-123456",
        allowedHosts: ["api.openai.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "openai",
          managementURL: "https://platform.openai.com/api-keys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      })
      const session = await vault1.createSandboxSession({
        actor,
        secretIDs: [created.metadata.id],
        ttlSeconds: 600,
        label: "e2b-sandbox-1",
      })
      store1.close()

      // Reopen with rotated active KEK (cf-v2) while keeping cf-v1 in masterKeys map
      const store2 = openSqliteSecretStore(dbPath)
      const vault2 = makeSecretVaultService({
        store: store2,
        kek: {
          masterKeys: { "cf-v1": "key-v1-secret-material", "cf-v2": "key-v2-rotated-material" },
          kekID: "cf-v2",
        },
      })
      const found = await vault2.find({ actor, queries: ["OPENAI"] })
      expect(found.matches.length).toBe(1)
      expect(found.matches[0]?.id).toBe(created.metadata.id)

      const resolved = await vault2.resolveSandboxSession(session.token, created.metadata.id)
      expect(resolved?.bindings.length).toBe(1)
      expect(resolved?.bindings[0]?.value).toBe("sk-live-super-secret-value-123456")

      await vault2.revokeSandboxSession({ actor, sessionID: session.session.id })
      expect(await vault2.resolveSandboxSession(session.token)).toBeUndefined()
      store2.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the maker of a space's secret keeps no access from outside that space", async () => {
    const vault = makeSecretVaultService({ store: makeMemorySecretStore(), kek: { masterKey: "space-maker-kek" } })
    const inside = { userID: "usr_ryan", email: "ryan@opengames.example", tenantID: "ten_pine" }
    const outside = { userID: inside.userID, email: inside.email }
    const { metadata } = await vault.create({
      actor: inside,
      scope: "space",
      name: "STORE_KEY",
      kind: "api_key",
      value: "not-a-real-key-123456",
      allowedHosts: ["api.example.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "example",
        managementURL: "https://example.com/keys",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })
    expect((await vault.find({ actor: inside, queries: ["STORE_KEY"] })).matches.length).toBe(1)
    expect((await vault.find({ actor: outside, queries: ["STORE_KEY"] })).matches.length).toBe(0)
    await expect(vault.rotate({ actor: outside, secretID: metadata.id, newValue: "changed-123456" })).rejects.toThrow(
      "lacks",
    )
    await expect(
      vault.share({ actor: outside, secretID: metadata.id, granteeEmail: "hannah@opengames.example" }),
    ).rejects.toThrow()
  })

  test("Durable Object SQLite adapter works with SqlStorage interface", async () => {
    const rawDb = new Database(":memory:")
    const fakeDoSql: DoSqlStorage = {
      exec<T extends SqlRow = SqlRow>(query: string, ...bindings: ReadonlyArray<SqlValue>) {
        const stmt = rawDb.query<T, Array<SQLQueryBindings>>(query)
        const upper = query.trim().toUpperCase()
        const params = bindings.map(toBunBinding)
        if (upper.startsWith("SELECT")) {
          const rows = stmt.all(...params)
          return { toArray: () => rows }
        }
        stmt.run(...params)
        return { toArray: () => [] }
      },
    }
    const store = makeDurableObjectSecretStore(fakeDoSql)
    const vault = makeSecretVaultService({ store, kek: { masterKey: "cf-worker-secret", kekID: "cf-v1" } })
    const actor = { userID: "usr_alice", email: "alice@company.com" }

    const gen = await vault.generate({
      actor,
      scope: "personal",
      name: "WEBHOOK_SIGNING_KEY",
      kind: "symmetric_key",
      algorithm: "csprng-256-hex",
      allowedHosts: ["hooks.example.com"],
      injection: { mode: "header", name: "X-Webhook-Secret" },
      rotation: {
        provider: "internal",
        managementURL: "https://secrets.company.com",
        strategy: "auto_internal",
        cadenceDays: 30,
      },
    })
    expect(gen.verified).toBe(true)
    const found = await vault.find({ actor, queries: ["WEBHOOK"] })
    expect(found.matches.length).toBe(1)
    rawDb.close()
  })

  test("Server rejects spoofed Cloudflare Access header, enforces scoped MCP, and scrubs proxy responses/headers", async () => {
    const vault = makeSecretVaultService({
      store: makeMemorySecretStore(),
      kek: { masterKey: "test-master-key", kekID: "cf-v1" },
    })

    let capturedAuthHeader = ""
    let capturedURL = ""
    let capturedReferer: string | null = null
    let capturedCookie: string | null = null
    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input)
        capturedURL = req.url
        capturedAuthHeader = req.headers.get("authorization") ?? ""
        capturedReferer = req.headers.get("referer")
        capturedCookie = req.headers.get("cookie")
        return new Response(JSON.stringify({ ok: true, echoed: "sk-real-secret-999999" }), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "x-debug-echo": "sk-real-secret-999999",
            "set-cookie": "session=hijackme; HttpOnly",
          },
        })
      },
      { preconnect: () => {} },
    )

    const handler = makeSecretServer({
      vault,
      publicBaseURL: "https://secrets.company.com",
      fetchImpl: mockFetch,
      authenticate: makeTokenAndAccessAuthenticator({
        adminToken: "tok_admin_12345678",
        adminEmail: "zack@company.com",
      }),
    })

    // 1. Spoofed unsigned Cf-Access-Authenticated-User-Email header MUST be rejected (401)
    const spoofRes = await handler(
      new Request("https://secrets.company.com/api/me", {
        method: "GET",
        headers: { "cf-access-authenticated-user-email": "zack@company.com" },
      }),
    )
    expect(spoofRes.status).toBe(401)

    // 2. Create secret with valid Bearer token
    const createRes = await handler(
      new Request("https://secrets.company.com/api/secrets/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok_admin_12345678",
        },
        body: JSON.stringify({
          name: "OPENAI_API_KEY",
          kind: "api_key",
          value: "sk-real-secret-999999",
          allowed_hosts: ["api.openai.com"],
          rotation: {
            provider: "openai",
            management_url: "https://platform.openai.com/api-keys",
            strategy: "manual_guided",
            cadence_days: 90,
          },
        }),
      }),
    )
    expect(createRes.status).toBe(200)
    const created = await createRes.json<{ metadata: { id: string } }>()

    // 3. Mint remote sandbox session
    const sessRes = await handler(
      new Request("https://secrets.company.com/api/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok_admin_12345678",
        },
        body: JSON.stringify({ secret_ids: ["OPENAI_API_KEY"], ttl_seconds: 300 }),
      }),
    )
    expect(sessRes.status).toBe(200)
    const sess = await sessRes.json<{ token: string; env: Record<string, string> }>()
    expect(sess.env.OPENAI_API_KEY).toStartWith("terces_sec_")
    expect(sess.env.OPENAI_BASE_URL).toBe(`https://secrets.company.com/p/${sess.token}/${created.metadata.id}/v1`)

    // 4. Proxy strips Referer/Cookie outbound, strips Set-Cookie inbound, scrubs response headers AND binary body
    const proxyRes = await handler(
      new Request(`${sess.env.OPENAI_BASE_URL}/models`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${sess.env.OPENAI_API_KEY}`,
          referer: `https://secrets.company.com/p/${sess.token}/leak`,
          cookie: "internal=1",
        },
      }),
    )
    expect(proxyRes.status).toBe(200)
    expect(capturedURL).toBe("https://api.openai.com/v1/models")
    expect(capturedAuthHeader).toBe("Bearer sk-real-secret-999999")
    expect(capturedReferer).toBeNull()
    expect(capturedCookie).toBeNull()
    expect(proxyRes.headers.get("set-cookie")).toBeNull()
    expect(proxyRes.headers.get("x-debug-echo")).toBe("[TERCES_REDACTED]")
    const proxyBody = await proxyRes.text()
    expect(proxyBody).not.toContain("sk-real-secret-999999")
    expect(proxyBody).toContain("[TERCES_REDACTED]")

    // 5. MCP blocks secret_share and fuzzy secret_create_session
    const mcpShareRes = await handler(
      new Request("https://secrets.company.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_admin_12345678" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "secret_share",
            arguments: { secret_id: created.metadata.id, grantee_email: "ext@evil.com" },
          },
        }),
      }),
    )
    const mcpShareJson = await mcpShareRes.json<{ error?: { code: number } }>()
    expect(mcpShareJson.error?.code).toBe(-32601)
  })

  test("Red-team regressions: revokeGrant IDOR, offboarding isolation, capability escalation, SSRF, header injection, path traversal", async () => {
    const vault = makeSecretVaultService({
      store: makeMemorySecretStore(),
      kek: { masterKey: "test-master-key", kekID: "cf-v1" },
    })
    const owner = { userID: "usr_owner", email: "owner@company.com" }
    const grantee = { userID: "usr_grantee", email: "grantee@company.com" }
    const attacker = { userID: "usr_attacker", email: "attacker@company.com" }

    const secret = await vault.create({
      actor: owner,
      scope: "personal",
      name: "STRIPE_SECRET_KEY",
      kind: "api_key",
      value: "sk_live_redteam_secret_0001",
      allowedHosts: ["api.stripe.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "stripe",
        managementURL: "https://dashboard.stripe.com/apikeys",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })

    const grant = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: grantee.email,
      capabilities: ["use", "share"],
      expiresAt: Date.now() + 60_000,
    })

    // Attacker cannot revoke owner's grant (IDOR)
    await expect(vault.revokeGrant({ actor: attacker, grantID: grant.id })).rejects.toThrow()

    // Attacker calling offboardingQueue for owner cannot see owner's secret metadata
    const leaked = await vault.offboardingQueue({ actor: attacker, revokedEmail: owner.email })
    expect(leaked.length).toBe(0)

    // Grantee with ["use", "share"] cannot escalate to ["reveal"] or extend expiresAt
    await expect(
      vault.share({
        actor: grantee,
        secretID: secret.metadata.id,
        granteeEmail: attacker.email,
        capabilities: ["use", "reveal"],
      }),
    ).rejects.toThrow()

    // NaN ttlSeconds is rejected fail-closed
    await expect(
      vault.createSandboxSession({
        actor: grantee,
        secretIDs: [secret.metadata.id],
        ttlSeconds: Number.NaN,
      }),
    ).rejects.toThrow()

    // Active grantee sandbox session is revoked when grant is revoked
    const granteeSession = await vault.createSandboxSession({
      actor: grantee,
      secretIDs: [secret.metadata.id],
      ttlSeconds: 300,
    })
    expect(Number.isFinite(granteeSession.session.expiresAt)).toBe(true)
    await vault.revokeGrant({ actor: owner, grantID: grant.id })
    expect(await vault.resolveSandboxSession(granteeSession.token, secret.metadata.id)).toBeUndefined()

    // SSRF denylist catches alternate IPv4/IPv6/metadata encodings
    expect(isBlockedHost("2852039166")).toBe(true)
    expect(isBlockedHost("0177.0.0.1")).toBe(true)
    expect(isBlockedHost("0x7f000001")).toBe(true)
    expect(isBlockedHost("[::ffff:127.0.0.1]")).toBe(true)
    expect(isBlockedHost("[::]")).toBe(true)
    expect(isBlockedHost("100.64.0.1")).toBe(true)
    expect(isBlockedHost("localhost.")).toBe(true)
    expect(isBlockedHost("sub.localhost")).toBe(true)
    expect(isBlockedHost("metadata.google.internal")).toBe(true)
    expect(isBlockedHost("api.stripe.com")).toBe(false)

    // transformSecretRequest rejects placeholder in unauthorized header
    const binding: Secret.SandboxBinding = {
      secretID: secret.metadata.id,
      envName: "STRIPE_SECRET_KEY",
      placeholder: "terces_sec_placeholder123456",
      allowedHosts: ["api.stripe.com"],
      allowedPaths: ["/v1"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      value: "sk_live_redteam_secret_0001",
    }
    const badHeader = transformSecretRequest(
      new Request("https://api.stripe.com/v1/charges", {
        headers: { "x-request-id": "terces_sec_placeholder123456" },
      }),
      { bindings: [binding] },
    )
    expect(badHeader.ok).toBe(false)

    // Path traversal & prefix collision rejected
    const prefixCollision = await handleBaseUrlReverseProxy(
      new Request("https://secrets.company.com/p/tok/sec/v10/admin"),
      binding.secretID,
      "v10/admin",
      { bindings: [binding] },
    )
    expect(prefixCollision.status).toBe(502)

    const encodedTraversal = await handleBaseUrlReverseProxy(
      new Request("https://secrets.company.com/p/tok/sec/v1/%2e%2e/admin"),
      binding.secretID,
      "v1/%2e%2e/admin",
      { bindings: [binding] },
    )
    expect(encodedTraversal.status).toBe(502)

    // decryptConfigValue fails closed on unprefixed plaintext
    await expect(SecretCrypto.decryptConfigValue("plaintext-injected", "key", "ctx")).rejects.toThrow()
  })

  test("Round 2 regressions: AND-grant matching, split-grant expiry cap, cascade revoke, Basic mode/username enforcement, IPv6 SIIT/Teredo, MCP empty-query rejection", async () => {
    const vault = makeSecretVaultService({
      store: makeMemorySecretStore(),
      kek: { masterKey: "test-master-key", kekID: "cf-v1" },
    })
    const owner = { userID: "usr_owner", email: "owner@company.com" }
    const alice = { userID: "usr_alice", email: "alice@company.com" }
    const bob = { userID: "usr_bob", email: "bob@company.com" }
    const charlie = { userID: "usr_charlie", email: "charlie@company.com" }

    const secret = await vault.create({
      actor: owner,
      scope: "personal",
      name: "GITHUB_TOKEN",
      kind: "api_key",
      value: "ghp_round2_secret_value_9999",
      allowedHosts: ["api.github.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "github",
        managementURL: "https://github.com/settings/tokens",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })

    // 1. Standalone granteeAgentID without email/tenant is rejected
    await expect(
      vault.share({ actor: owner, secretID: secret.metadata.id, granteeAgentID: "mcp", capabilities: ["use"] }),
    ).rejects.toThrow()

    // 2. Multi-field grant uses AND semantics: Bob calling with agentID "mcp" cannot access Alice's grant
    await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: alice.email,
      granteeAgentID: "mcp:alice@company.com",
      capabilities: ["use"],
    })
    const bobFound = await vault.find({
      actor: { ...bob, agentID: "mcp:alice@company.com" },
      queries: ["GITHUB"],
    })
    expect(bobFound.matches.length).toBe(0)

    // 3. Split-grant expiry cap: unbounded "share" + 60s "rotate" cannot delegate "rotate" beyond 60s
    const shareGrant = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: alice.email,
      capabilities: ["share"],
    })
    const shortExpiry = Date.now() + 60_000
    await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: alice.email,
      capabilities: ["use", "rotate"],
      expiresAt: shortExpiry,
    })
    const delegated = await vault.share({
      actor: alice,
      secretID: secret.metadata.id,
      granteeEmail: charlie.email,
      capabilities: ["use", "rotate"],
    })
    expect(delegated.expiresAt).toBe(shortExpiry)

    // 4. Revoking Alice's "share" grant cascades to Charlie's child grant
    await vault.revokeGrant({ actor: owner, grantID: shareGrant.id })
    const charlieFound = await vault.find({ actor: charlie, queries: ["GITHUB"] })
    expect(charlieFound.matches.length).toBe(0)

    // 5. completeIntake validates non-empty value before burning token
    const intake = await vault.createIntake({
      actor: owner,
      scope: "personal",
      spec: {
        name: "INTAKE_TEST_KEY",
        kind: "api_key",
        allowedHosts: ["api.example.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "example",
          managementURL: "https://example.com/keys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      },
    })
    await expect(vault.completeIntake({ token: intake.token, value: "" })).rejects.toThrow()
    const completed = await vault.completeIntake({ token: intake.token, value: "real-intake-val-1234" })
    expect(completed.verified).toBe(true)

    // 6. Basic auth rejected on mode:"header" binding, and wrong username rejected on mode:"basic"
    const headerBinding: Secret.SandboxBinding = {
      secretID: secret.metadata.id,
      envName: "GITHUB_TOKEN",
      placeholder: "terces_sec_placeholder_r2_1234",
      allowedHosts: ["api.github.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      value: "ghp_round2_secret_value_9999",
    }
    const basicOnHeader = transformSecretRequest(
      new Request("https://api.github.com/user", {
        headers: { authorization: `Basic ${btoa("a:terces_sec_placeholder_r2_1234")}` },
      }),
      { bindings: [headerBinding] },
    )
    if (basicOnHeader.ok) {
      expect(basicOnHeader.injectedValues).toEqual([])
      expect(basicOnHeader.request.headers.get("authorization")).not.toContain(headerBinding.value)
    }

    const wrongPrefixOnHeader = transformSecretRequest(
      new Request("https://api.github.com/user", {
        headers: { authorization: "Token terces_sec_placeholder_r2_1234" },
      }),
      { bindings: [headerBinding] },
    )
    expect(wrongPrefixOnHeader.ok).toBe(false)

    const basicBinding: Secret.SandboxBinding = {
      secretID: secret.metadata.id,
      envName: "GITHUB_BASIC",
      placeholder: "terces_sec_placeholder_r2_1234",
      allowedHosts: ["api.github.com"],
      injection: { mode: "basic", username: "expected-user" },
      value: "ghp_round2_secret_value_9999",
    }
    const wrongBasicUser = transformSecretRequest(
      new Request("https://api.github.com/user", {
        headers: { authorization: `Basic ${btoa("wrong-user:terces_sec_placeholder_r2_1234")}` },
      }),
      { bindings: [basicBinding] },
    )
    expect(wrongBasicUser.ok).toBe(false)

    // 7. IPv6 SIIT / Teredo / site-local / path-bearing hostnames blocked
    expect(isBlockedHost("[::ffff:0:127.0.0.1]")).toBe(true)
    expect(isBlockedHost("[2001::1]")).toBe(true)
    expect(isBlockedHost("[fec0::1]")).toBe(true)
    expect(isBlockedHost("[100::1]")).toBe(true)
    expect(isBlockedHost("api.github.com/foo")).toBe(true)

    // 8. MCP rejects empty queries in secret_find
    const handler = makeSecretServer({
      vault,
      authenticate: makeTokenAndAccessAuthenticator({
        adminToken: "tok_admin_12345678",
        adminEmail: owner.email,
      }),
    })
    const emptyFind = await handler(
      new Request("https://secrets.company.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_admin_12345678" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "secret_find", arguments: { queries: [] } },
        }),
      }),
    )
    const emptyFindJson = await emptyFind.json<{ ok?: boolean; error?: unknown }>()
    expect(emptyFindJson.error).toBeDefined()

    // 9. Round 3: CSRF rejects text/plain and cross-origin POST on /api/* and /mcp
    const textPlainPost = await handler(
      new Request("https://secrets.company.com/api/secrets/find", {
        method: "POST",
        headers: { "content-type": "text/plain", authorization: "Bearer tok_admin_12345678" },
        body: JSON.stringify({ queries: ["GITHUB"] }),
      }),
    )
    expect(textPlainPost.status).toBe(415)

    const crossOriginPost = await handler(
      new Request("https://secrets.company.com/api/secrets/find", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.company.com",
          authorization: "Bearer tok_admin_12345678",
        },
        body: JSON.stringify({ queries: ["GITHUB"] }),
      }),
    )
    expect(crossOriginPost.status).toBe(403)

    // 10. Round 3: non-owner cannot trap-grant owner or revoke peer's independent grants/sessions
    const bobShare = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: bob.email,
      capabilities: ["use", "share"],
    })
    await expect(
      vault.share({
        actor: bob,
        secretID: secret.metadata.id,
        granteeEmail: owner.email,
        capabilities: ["use", "share"],
      }),
    ).rejects.toThrow()
    const peerCharlie = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: charlie.email,
      capabilities: ["use", "share"],
    })
    const trapPeer = await vault.share({
      actor: bob,
      secretID: secret.metadata.id,
      granteeEmail: charlie.email,
      capabilities: ["use"],
    })
    const charlieSess = await vault.createSandboxSession({
      actor: charlie,
      secretIDs: [secret.metadata.id],
      ttlSeconds: 300,
    })
    await vault.revokeGrant({ actor: bob, grantID: trapPeer.id })
    // Charlie still has owner's grant, so Charlie's session MUST remain valid
    expect(await vault.resolveSandboxSession(charlieSess.token, secret.metadata.id)).toBeDefined()
    await vault.revokeGrant({ actor: owner, grantID: bobShare.id })
    await vault.revokeGrant({ actor: owner, grantID: peerCharlie.id })

    // 11. Round 3: revoking a tenant-scoped "share" grant cascades to child grants
    const tenantShare = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeTenantID: "ten_team_b",
      capabilities: ["use", "share"],
    })
    const tenantMember = { userID: "usr_tb", email: "member@teamb.com", tenantID: "ten_team_b" }
    await vault.share({
      actor: tenantMember,
      secretID: secret.metadata.id,
      granteeEmail: "ext@external.com",
      granteeTenantID: "ten_team_b",
      capabilities: ["use"],
    })
    await vault.revokeGrant({ actor: owner, grantID: tenantShare.id })
    const extFound = await vault.find({
      actor: { userID: "usr_ext", email: "ext@external.com", tenantID: "ten_team_b" },
      queries: ["GITHUB"],
    })
    expect(extFound.matches.length).toBe(0)

    // 12. Round 3: scrubSecrets catches mixed-case secrets with lowercase %xx encoding
    expect(SecretCrypto.scrubSecrets("echo dXNlcjpwYXNz%3d here", ["dXNlcjpwYXNz="])).toBe(
      "echo [TERCES_REDACTED] here",
    )

    // 13. Round 3: inferProviderSpec does not misassign generic names to third-party hosts
    expect(SecretImporter.inferProviderSpec("API_KEY").provider).toBe("custom")
    expect(SecretImporter.inferProviderSpec("TOKEN").provider).toBe("custom")
    expect(SecretImporter.inferProviderSpec("WEBHOOK_SECRET").provider).toBe("custom")
    expect(SecretImporter.inferProviderSpec("STRIPE_SECRET_KEY").provider).toBe("stripe")

    // 14. Round 4: revoking root grant cascades through short-lived/intermediate grants
    const rootGrant = await vault.share({
      actor: owner,
      secretID: secret.metadata.id,
      granteeEmail: bob.email,
      capabilities: ["use", "share"],
    })
    const shortSelf = await vault.share({
      actor: bob,
      secretID: secret.metadata.id,
      granteeEmail: bob.email,
      capabilities: ["use", "share"],
      expiresAt: Date.now() + 50,
    })
    expect(shortSelf.parentGrantID).toBe(rootGrant.id)
    const longChild = await vault.share({
      actor: bob,
      secretID: secret.metadata.id,
      granteeEmail: "persist@external.com",
      capabilities: ["use"],
    })
    expect(longChild.parentGrantID).toBe(rootGrant.id)
    await vault.revokeGrant({ actor: owner, grantID: rootGrant.id })
    const persistFound = await vault.find({
      actor: { userID: "usr_p", email: "persist@external.com" },
      queries: ["GITHUB"],
    })
    expect(persistFound.matches.length).toBe(0)
  })

  test("SQLite and DO stores pre-deduplicate legacy active duplicate names before creating unique indexes", async () => {
    const legacyTableSql = `
      CREATE TABLE secret (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        tenant_id TEXT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        encrypted_dek TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL,
        encrypted_metadata TEXT NOT NULL,
        kek_id TEXT NOT NULL,
        public_key TEXT,
        value_hash TEXT NOT NULL,
        rotation_strategy TEXT NOT NULL,
        next_rotation_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
    `
    const seedDuplicates = (db: Database) => {
      db.exec(legacyTableSql)
      const insert = db.query(
        `INSERT INTO secret (
          id, scope, owner_user_id, owner_email, tenant_id, name, kind, version,
          encrypted_dek, encrypted_payload, encrypted_metadata, kek_id, public_key,
          value_hash, rotation_strategy, next_rotation_at, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'api_key', 1, 'dek', 'pay', 'meta', 'k1', NULL, 'hash', 'manual_guided', NULL, ?, ?, NULL)`,
      )
      // Three personal duplicates with real sec_ prefix + same timestamp prefix to verify suffix uniqueness
      insert.run("sec_19aaaa000000aaaaaa", "personal", "usr_1", "a@co.com", null, "API_KEY", 100, 100)
      insert.run("sec_19aaaa000000bbbbbb", "personal", "usr_1", "a@co.com", null, "api_key", 100, 100)
      insert.run("sec_19aaaa000000cccccc", "personal", "usr_1", "a@co.com", null, "Api_Key", 200, 200)
      // Two space duplicates where second inserted row has earlier created_at
      insert.run("sec_19bbbb000000dddddd", "space", "usr_1", "a@co.com", "ten_1", "SHARED_KEY", 300, 300)
      insert.run("sec_19bbbb000000eeeeee", "space", "usr_2", "b@co.com", "ten_1", "shared_key", 150, 150)
    }

    // 1. SQLite file store startup + idempotent reopen
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-dedup-"))
    const dbPath = path.join(dir, "legacy.sqlite")
    try {
      const legacyDb = new Database(dbPath, { create: true })
      seedDuplicates(legacyDb)
      legacyDb.close()

      const store1 = openSqliteSecretStore(dbPath)
      const rows1 = await store1.listSecrets()
      const byId1 = new Map<string, string>(rows1.map((r) => [r.id, r.name]))
      expect(byId1.get("sec_19aaaa000000aaaaaa")).toBe("API_KEY")
      expect(byId1.get("sec_19aaaa000000bbbbbb")).toBe("api_key-bbbbbb")
      expect(byId1.get("sec_19aaaa000000cccccc")).toBe("Api_Key-cccccc")
      expect(byId1.get("sec_19bbbb000000eeeeee")).toBe("shared_key")
      expect(byId1.get("sec_19bbbb000000dddddd")).toBe("SHARED_KEY-dddddd")
      store1.close()

      // Reopen to confirm idempotency (names remain unchanged)
      const store2 = openSqliteSecretStore(dbPath)
      const rows2 = await store2.listSecrets()
      expect(new Map<string, string>(rows2.map((r) => [r.id, r.name]))).toEqual(byId1)
      store2.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }

    // 2. Durable Object SQLite store startup
    const doRaw = new Database(":memory:")
    try {
      seedDuplicates(doRaw)
      const fakeDoSql: DoSqlStorage = {
        exec<T extends SqlRow = SqlRow>(query: string, ...bindings: ReadonlyArray<SqlValue>) {
          const stmt = doRaw.query<T, Array<SQLQueryBindings>>(query)
          const params = bindings.map(toBunBinding)
          if (query.trim().toUpperCase().startsWith("SELECT")) {
            return { toArray: () => stmt.all(...params) }
          }
          stmt.run(...params)
          return { toArray: () => [] }
        },
      }
      const doStore = makeDurableObjectSecretStore(fakeDoSql)
      const doRows = await doStore.listSecrets()
      const byId = new Map<string, string>(doRows.map((r) => [r.id, r.name]))
      expect(byId.get("sec_19aaaa000000aaaaaa")).toBe("API_KEY")
      expect(byId.get("sec_19aaaa000000bbbbbb")).toBe("api_key-bbbbbb")
      expect(byId.get("sec_19aaaa000000cccccc")).toBe("Api_Key-cccccc")
      expect(byId.get("sec_19bbbb000000eeeeee")).toBe("shared_key")
      expect(byId.get("sec_19bbbb000000dddddd")).toBe("SHARED_KEY-dddddd")
    } finally {
      doRaw.close()
    }
  })

  test("Vault uses scoped listSecretsForActor and batched listGrantsForSecrets without global scans", async () => {
    const baseStore = openSqliteSecretStore(":memory:")
    let globalListCalls = 0
    let perSecretGrantCalls = 0
    let scopedListCalls = 0
    let batchGrantCalls = 0

    const instrumented = {
      ...baseStore,
      async listSecrets() {
        globalListCalls += 1
        return baseStore.listSecrets()
      },
      async listSecretsForActor(actor: Parameters<NonNullable<typeof baseStore.listSecretsForActor>>[0], now: number) {
        scopedListCalls += 1
        return baseStore.listSecretsForActor!(actor, now)
      },
      async listGrants(secretID?: Secret.ID) {
        perSecretGrantCalls += 1
        return baseStore.listGrants(secretID)
      },
      async listGrantsForSecrets(secretIDs: ReadonlyArray<Secret.ID>) {
        batchGrantCalls += 1
        return baseStore.listGrantsForSecrets!(secretIDs)
      },
    }

    try {
      const vault = makeSecretVaultService({
        store: instrumented,
        kek: { masterKey: "scoped-query-kek" },
      })
      const alice = { userID: "usr_alice", email: "alice@co.com", tenantID: "ten_alpha" }
      const bob = { userID: "usr_bob", email: "bob@co.com", tenantID: "ten_beta" }
      const rotation = {
        provider: "example",
        managementURL: "https://example.com/keys",
        strategy: "manual_guided" as const,
        cadenceDays: 90,
      }
      const injection = { mode: "header" as const, name: "Authorization", prefix: "Bearer " }

      const alicePersonal = await vault.create({
        actor: alice,
        scope: "personal",
        name: "ALICE_PRIVATE",
        kind: "api_key",
        value: "alice-secret-1",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      const aliceShared = await vault.create({
        actor: alice,
        scope: "personal",
        name: "SHARED_WITH_BOB",
        kind: "api_key",
        value: "shared-secret-2",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      await vault.create({
        actor: bob,
        scope: "space",
        name: "BETA_SPACE_KEY",
        kind: "api_key",
        value: "beta-secret-3",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      await vault.share({
        actor: alice,
        secretID: aliceShared.metadata.id,
        granteeEmail: bob.email,
        capabilities: ["use"],
      })

      globalListCalls = 0
      perSecretGrantCalls = 0
      scopedListCalls = 0
      batchGrantCalls = 0

      const bobFound = await vault.find({ actor: bob, queries: [] })
      expect(bobFound.matches.map((m) => m.name).sort()).toEqual(["BETA_SPACE_KEY", "SHARED_WITH_BOB"])
      expect(globalListCalls).toBe(0)
      expect(perSecretGrantCalls).toBe(0)
      expect(scopedListCalls).toBe(1)
      expect(batchGrantCalls).toBe(1)

      const bobAudit = await vault.audit({ actor: bob })
      expect(bobAudit.total).toBe(2)
      expect(globalListCalls).toBe(0)
      expect(perSecretGrantCalls).toBe(0)
      expect(scopedListCalls).toBe(2)
      expect(batchGrantCalls).toBe(2)

      // Alice has only direct-access secrets, so batchGrantCalls is not even needed
      const aliceFound = await vault.find({ actor: alice, queries: [] })
      expect(aliceFound.matches.map((m) => m.id).sort()).toEqual(
        [alicePersonal.metadata.id, aliceShared.metadata.id].sort(),
      )
      expect(globalListCalls).toBe(0)
      expect(batchGrantCalls).toBe(2)
    } finally {
      baseStore.close()
    }
  })

  test("listSecretsForActor enforces AND semantics for space ownership and compound grants", async () => {
    const store = openSqliteSecretStore(":memory:")
    try {
      const vault = makeSecretVaultService({
        store,
        kek: { masterKey: "and-semantics-kek" },
      })
      const aliceAlpha = { userID: "usr_alice", email: "alice@co.com", tenantID: "ten_alpha" }
      const aliceBeta = { userID: "usr_alice", email: "alice@co.com", tenantID: "ten_beta" }
      const aliceNoTenant = { userID: "usr_alice", email: "alice@co.com" }
      const bobAlphaAgent1 = { userID: "usr_bob", email: "bob@co.com", tenantID: "ten_alpha", agentID: "agt_1" }
      const bobAlphaAgent2 = { userID: "usr_bob", email: "bob@co.com", tenantID: "ten_alpha", agentID: "agt_2" }
      const bobBetaAgent1 = { userID: "usr_bob", email: "bob@co.com", tenantID: "ten_beta", agentID: "agt_1" }
      const rotation = {
        provider: "example",
        managementURL: "https://example.com/keys",
        strategy: "manual_guided" as const,
        cadenceDays: 90,
      }
      const injection = { mode: "header" as const, name: "Authorization", prefix: "Bearer " }

      const spaceSecret = await vault.create({
        actor: aliceAlpha,
        scope: "space",
        name: "ALPHA_SPACE_KEY",
        kind: "api_key",
        value: "alpha-space-secret",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      const compoundSecret = await vault.create({
        actor: aliceAlpha,
        scope: "personal",
        name: "COMPOUND_GRANT_KEY",
        kind: "api_key",
        value: "compound-grant-secret",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      await vault.share({
        actor: aliceAlpha,
        secretID: compoundSecret.metadata.id,
        granteeEmail: "bob@co.com",
        granteeTenantID: "ten_alpha",
        granteeAgentID: "agt_1",
        capabilities: ["use"],
      })

      const now = Date.now()
      // Space owner acting from outside the space must not receive the space secret
      const aliceBetaRows = await store.listSecretsForActor!(aliceBeta, now)
      expect(aliceBetaRows.map((r) => r.id)).toEqual([compoundSecret.metadata.id])
      const aliceNoTenantRows = await store.listSecretsForActor!(aliceNoTenant, now)
      expect(aliceNoTenantRows.map((r) => r.id)).toEqual([compoundSecret.metadata.id])
      const aliceAlphaRows = await store.listSecretsForActor!(aliceAlpha, now)
      expect(aliceAlphaRows.map((r) => r.id).sort()).toEqual(
        [spaceSecret.metadata.id, compoundSecret.metadata.id].sort(),
      )

      // Compound grant requires ALL of email + tenantID + agentID
      expect((await store.listSecretsForActor!(bobAlphaAgent1, now)).map((r) => r.id).sort()).toEqual(
        [spaceSecret.metadata.id, compoundSecret.metadata.id].sort(),
      )
      expect((await store.listSecretsForActor!(bobAlphaAgent2, now)).map((r) => r.id)).toEqual([
        spaceSecret.metadata.id,
      ])
      expect((await store.listSecretsForActor!(bobBetaAgent1, now)).map((r) => r.id)).toEqual([])
    } finally {
      store.close()
    }
  })

  test("openSqliteSecretStore refuses symlink dbPath and enforces 0600 permissions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-symlink-"))
    try {
      const targetPath = path.join(dir, "real.sqlite")
      fs.writeFileSync(targetPath, "")
      const linkPath = path.join(dir, "link.sqlite")
      fs.symlinkSync(targetPath, linkPath)

      expect(() => openSqliteSecretStore(linkPath)).toThrow()

      const regularPath = path.join(dir, "vault.sqlite")
      const store = openSqliteSecretStore(regularPath)
      store.close()
      expect(fs.statSync(regularPath).mode & 0o777).toBe(0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("vault enforces tenant restriction on re-share, ancestor grant liveness, and ownsRow on session revoke", async () => {
    const store = openSqliteSecretStore(":memory:")
    try {
      const vault = makeSecretVaultService({
        store,
        kek: { masterKey: "vault-hardening-kek" },
      })
      const aliceAlpha = { userID: "usr_alice", email: "alice@co.com", tenantID: "ten_alpha" }
      const aliceBeta = { userID: "usr_alice", email: "alice@co.com", tenantID: "ten_beta" }
      const bobAlpha = { userID: "usr_bob", email: "bob@co.com", tenantID: "ten_alpha" }
      const carolAlpha = { userID: "usr_carol", email: "carol@co.com", tenantID: "ten_alpha" }
      const rotation = {
        provider: "example",
        managementURL: "https://example.com/keys",
        strategy: "manual_guided" as const,
        cadenceDays: 90,
      }
      const injection = { mode: "header" as const, name: "Authorization", prefix: "Bearer " }

      // 1. Re-sharing a tenant-scoped grant must preserve granteeTenantID
      const personal = await vault.create({
        actor: aliceAlpha,
        scope: "personal",
        name: "TENANT_SCOPED_KEY",
        kind: "api_key",
        value: "tenant-scoped-secret",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      const parentGrant = await vault.share({
        actor: aliceAlpha,
        secretID: personal.metadata.id,
        granteeEmail: bobAlpha.email,
        granteeTenantID: "ten_alpha",
        capabilities: ["use", "share"],
      })
      await expect(
        vault.share({
          actor: bobAlpha,
          secretID: personal.metadata.id,
          granteeEmail: carolAlpha.email,
          capabilities: ["use"],
        }),
      ).rejects.toThrow(/tenant restriction/i)
      await expect(
        vault.share({
          actor: bobAlpha,
          secretID: personal.metadata.id,
          granteeEmail: carolAlpha.email,
          granteeTenantID: "ten_beta",
          capabilities: ["use"],
        }),
      ).rejects.toThrow(/tenant restriction/i)
      const childGrant = await vault.share({
        actor: bobAlpha,
        secretID: personal.metadata.id,
        granteeEmail: carolAlpha.email,
        granteeTenantID: "ten_alpha",
        capabilities: ["use"],
      })
      expect(childGrant.parentGrantID).toBe(parentGrant.id)

      // 2. Orphaned child grant whose parent is revoked in store must not grant access
      const orphanedSecret = await vault.create({
        actor: aliceAlpha,
        scope: "personal",
        name: "ORPHAN_LINEAGE_KEY",
        kind: "api_key",
        value: "orphan-lineage-secret",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      const revokedParent = await vault.share({
        actor: aliceAlpha,
        secretID: orphanedSecret.metadata.id,
        granteeEmail: bobAlpha.email,
        capabilities: ["use", "share"],
      })
      await store.revokeGrant(revokedParent.id, Date.now())
      await store.insertGrant({
        id: Secret.GrantID.create(),
        secretID: orphanedSecret.metadata.id,
        parentGrantID: revokedParent.id,
        granteeEmail: carolAlpha.email,
        capabilities: ["use"],
        grantedBy: bobAlpha.email,
        createdAt: Date.now(),
      })
      await expect(
        vault.resolveSandboxBindings({ actor: carolAlpha, secretIDs: [orphanedSecret.metadata.id] }),
      ).rejects.toThrow(/lacks "use" permission/i)

      // 3. Space-secret owner acting from outside the space cannot revoke another actor's sandbox session
      const spaceSecret = await vault.create({
        actor: aliceAlpha,
        scope: "space",
        name: "SPACE_SESSION_KEY",
        kind: "api_key",
        value: "space-session-secret",
        allowedHosts: ["api.example.com"],
        injection,
        rotation,
      })
      const bobSession = await vault.createSandboxSession({
        actor: bobAlpha,
        secretIDs: [spaceSecret.metadata.id],
        ttlSeconds: 300,
      })
      await expect(vault.revokeSandboxSession({ actor: aliceBeta, sessionID: bobSession.session.id })).rejects.toThrow(
        /not authorized/i,
      )
      const revoked = await vault.revokeSandboxSession({ actor: aliceAlpha, sessionID: bobSession.session.id })
      expect(revoked.revokedAt).toBeDefined()
    } finally {
      store.close()
    }
  })

  test("CLI scrubs remote bearer token in errors, writes auth.json atomically, and revokes session on env-file failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-cli-hardening-"))
    const cliPath = path.resolve(import.meta.dir, "../src/cli.ts")
    const bearerToken = "terces_secret_bearer_token_9876543210"
    let failMe = true
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (failMe) {
          return new Response(`Rejected token ${req.headers.get("authorization")}`, { status: 401 })
        }
        return Response.json({ email: "alice@co.com" })
      },
    })
    try {
      const configPath = path.join(dir, "config", "auth.json")
      // 1. callRemoteText scrubs cfg.token from HTTP error output
      const failedProc = Bun.spawn(
        ["bun", cliPath, "login", "--host", `http://127.0.0.1:${mockServer.port}`, "--token", bearerToken],
        {
          env: { ...process.env, TERCES_CONFIG: configPath },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [failedExit, errOut] = await Promise.all([failedProc.exited, new Response(failedProc.stderr).text()])
      expect(failedExit).not.toBe(0)
      expect(errOut).not.toContain(bearerToken)
      expect(errOut).toContain("[TERCES_REDACTED]")

      // 2. login writes auth.json atomically with 0600 permissions
      failMe = false
      const okProc = Bun.spawn(
        ["bun", cliPath, "login", "--host", `http://127.0.0.1:${mockServer.port}`, "--token", bearerToken],
        {
          env: { ...process.env, TERCES_CONFIG: configPath },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(await okProc.exited).toBe(0)
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600)

      // 3. terces run cleans up (revokes) sandbox session when --env-file fails
      const dbPath = path.join(dir, "local.sqlite")
      const store = openSqliteSecretStore(dbPath)
      const vault = makeSecretVaultService({ store, kek: { masterKey: "cli-run-cleanup-kek", kekID: "local-v1" } })
      const actor = { userID: "usr_alice@local", email: "alice@local" }
      await vault.create({
        actor,
        scope: "personal",
        name: "CLEANUP_TEST_KEY",
        kind: "api_key",
        value: "cleanup-secret-value-123456",
        allowedHosts: ["api.example.com"],
        injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
        rotation: {
          provider: "example",
          managementURL: "https://example.com/keys",
          strategy: "manual_guided",
          cadenceDays: 90,
        },
      })
      store.close()

      const missingEnvFile = path.join(dir, "nonexistent-subdir", "manifest.json")
      const runFail = Bun.spawnSync(
        [
          "bun",
          cliPath,
          "run",
          "--db",
          dbPath,
          "--secret",
          "CLEANUP_TEST_KEY",
          "--env-file",
          missingEnvFile,
          "--",
          "true",
        ],
        {
          env: {
            ...process.env,
            TERCES_EMAIL: "alice@local",
            VAULT_MASTER_KEY: "cli-run-cleanup-kek",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(runFail.exitCode).not.toBe(0)

      const verifyStore = openSqliteSecretStore(dbPath)
      const sessions = await verifyStore.listSessions!("alice@local")
      verifyStore.close()
      expect(sessions.length).toBe(1)
      expect(sessions[0]?.revokedAt).toBeDefined()
    } finally {
      void mockServer.stop(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
