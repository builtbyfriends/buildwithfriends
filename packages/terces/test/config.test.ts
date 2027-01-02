import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SecretCrypto } from "../src/crypto.js"
import { makeSecretServer, makeTokenAndAccessAuthenticator } from "../src/server.js"
import { openSqliteSecretStore } from "../src/store-sqlite.js"
import { detectSecretLikeValue, makeMemorySecretStore, makeSecretVaultService } from "../src/vault.js"

const TEST_KEK: SecretCrypto.KekConfig = {
  masterKeys: { "test-kek-config-v1": "config-test-master-key-32-bytes!!" },
  kekID: "test-kek-config-v1",
}
const ALICE = { userID: "usr_alice", email: "alice@bwf.chat", tenantID: "ten_acme" }
const BOB = { userID: "usr_bob", email: "bob@bwf.chat", tenantID: "ten_acme" }

function makeTestVault() {
  return makeSecretVaultService({ store: makeMemorySecretStore(), kek: TEST_KEK })
}

describe("terces non-secret config entries (kind: 'config')", () => {
  test("setConfig creates, updates in place, and getConfig/find expose value while keeping real secrets blind", async () => {
    const vault = makeTestVault()

    const createdSecret = await vault.create({
      actor: ALICE,
      scope: "personal",
      name: "STRIPE_SECRET_KEY",
      kind: "api_key",
      value: "sk_live_real_secret_value_1234567890",
      allowedHosts: ["api.stripe.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "stripe",
        managementURL: "https://dashboard.stripe.com/apikeys",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })
    expect(createdSecret.metadata.value).toBeUndefined()

    const createdCfg = await vault.setConfig({
      actor: ALICE,
      scope: "personal",
      name: "CLOUDFLARE_ACCOUNT_ID",
      value: "e2c844d4dfb413db0306afbe8e3f6403",
      notes: "BWF prod Cloudflare account",
    })
    expect(createdCfg.created).toBe(true)
    expect(createdCfg.value).toBe("e2c844d4dfb413db0306afbe8e3f6403")
    expect(createdCfg.metadata.kind).toBe("config")
    expect(createdCfg.metadata.value).toBe("e2c844d4dfb413db0306afbe8e3f6403")
    expect(createdCfg.metadata.version).toBe(1)

    // Update in place increments version and keeps kind="config"
    const updatedCfg = await vault.setConfig({
      actor: ALICE,
      scope: "personal",
      name: "CLOUDFLARE_ACCOUNT_ID",
      value: "11112222333344445555666677778888",
    })
    expect(updatedCfg.created).toBe(false)
    expect(updatedCfg.metadata.id).toBe(createdCfg.metadata.id)
    expect(updatedCfg.metadata.version).toBe(2)
    expect(updatedCfg.metadata.value).toBe("11112222333344445555666677778888")

    // getConfig works by name and by sec_... ID
    const byName = await vault.getConfig({ actor: ALICE, idOrName: "CLOUDFLARE_ACCOUNT_ID" })
    expect(byName.value).toBe("11112222333344445555666677778888")
    const byId = await vault.getConfig({ actor: ALICE, idOrName: createdCfg.metadata.id })
    expect(byId.value).toBe("11112222333344445555666677778888")

    // find includes value ONLY for kind="config", never for real secrets
    const found = await vault.find({ actor: ALICE, queries: [] })
    const cfgMatch = found.matches.find((m) => m.name === "CLOUDFLARE_ACCOUNT_ID")
    const secretMatch = found.matches.find((m) => m.name === "STRIPE_SECRET_KEY")
    expect(cfgMatch?.value).toBe("11112222333344445555666677778888")
    expect(secretMatch?.value).toBeUndefined()

    // getConfig MUST refuse real secrets (by name or ID)
    await expect(vault.getConfig({ actor: ALICE, idOrName: "STRIPE_SECRET_KEY" })).rejects.toThrow(
      /is a secret \(api_key\), not a readable config value/u,
    )
    await expect(vault.getConfig({ actor: ALICE, idOrName: createdSecret.metadata.id })).rejects.toThrow(
      /is a secret \(api_key\), not a readable config value/u,
    )

    // setConfig MUST refuse overwriting a real secret
    await expect(
      vault.setConfig({
        actor: ALICE,
        scope: "personal",
        name: "STRIPE_SECRET_KEY",
        value: "not-a-secret",
      }),
    ).rejects.toThrow(/Cannot overwrite secret/u)
  })

  test("rejects secret-like values in config entries unless force=true and blocks generate with kind=config", async () => {
    const vault = makeTestVault()

    expect(detectSecretLikeValue("sk-proj-abcdefghijklmnopqrstuvwxyz12345")).toBeDefined()
    expect(detectSecretLikeValue("ghp_1234567890abcdefghijklmnop")).toBeDefined()
    expect(detectSecretLikeValue("-----BEGIN PRIVATE KEY-----\nabc")).toBeDefined()
    expect(detectSecretLikeValue("postgresql://user:supersecret@db.example.com:5432/app")).toBeDefined()
    expect(detectSecretLikeValue("e2c844d4dfb413db0306afbe8e3f6403")).toBeUndefined()
    expect(detectSecretLikeValue("https://app.bwf.chat")).toBeUndefined()

    await expect(
      vault.setConfig({
        actor: ALICE,
        scope: "personal",
        name: "ACCIDENTAL_KEY",
        value: "sk-proj-abcdefghijklmnopqrstuvwxyz12345",
      }),
    ).rejects.toThrow(/looks like a real secret/u)

    await expect(
      vault.generate({
        actor: ALICE,
        scope: "personal",
        name: "BAD_GEN",
        kind: "config",
        algorithm: "csprng-256-base64url",
        allowedHosts: [],
        injection: { mode: "none" },
        rotation: {
          provider: "config",
          managementURL: "https://terces.local/config",
          strategy: "manual_guided",
          cadenceDays: 3650,
        },
      }),
    ).rejects.toThrow(/Cannot generate/u)
  })

  test("audit and offboarding ignore config entries; sharing and revoking work identically", async () => {
    const vault = makeTestVault()
    const cfg = await vault.setConfig({
      actor: ALICE,
      scope: "personal",
      name: "GITHUB_APP_ID",
      value: "6035693",
      shareWithEmails: [BOB.email],
    })

    // Bob can read the shared config entry
    const bobRead = await vault.getConfig({ actor: BOB, idOrName: "GITHUB_APP_ID" })
    expect(bobRead.value).toBe("6035693")

    // Audit does not count config as overdue or static/dynamic secret
    const audit = await vault.audit({ actor: ALICE, now: Date.now() + 5000 * 86_400_000 })
    expect(audit.total).toBe(1)
    expect(audit.overdueRotations).toHaveLength(0)
    expect(audit.staticCredentials).toBe(0)
    expect(audit.dynamicCredentials).toBe(0)

    // Offboarding skips config entries
    const offboarding = await vault.offboardingQueue({ actor: ALICE, revokedEmail: BOB.email })
    expect(offboarding).toHaveLength(0)

    // Revoking removes Bob's access
    await vault.revokeAccess({ actor: ALICE, secretID: cfg.metadata.id, granteeEmail: BOB.email })
    await expect(vault.getConfig({ actor: BOB, idOrName: "GITHUB_APP_ID" })).rejects.toThrow(/not found/u)
  })

  test("HTTP /api/config/* and MCP config_set / config_get / secret_find work end-to-end", async () => {
    const vault = makeTestVault()
    const handler = makeSecretServer({
      vault,
      authenticate: makeTokenAndAccessAuthenticator({ tokens: { tok_alice: ALICE.email } }),
    })
    const headers = { authorization: "Bearer tok_alice", "content-type": "application/json" }

    const setRes = await handler(
      new Request("https://vault.local/api/config/set", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "APP_DOMAIN", value: "app.bwf.chat" }),
      }),
    )
    expect(setRes.status).toBe(200)
    const setJson = await setRes.json<{ value: string; created: boolean }>()
    expect(setJson.value).toBe("app.bwf.chat")
    expect(setJson.created).toBe(true)

    const getRes = await handler(
      new Request("https://vault.local/api/config/get", {
        method: "POST",
        headers,
        body: JSON.stringify({ id_or_name: "APP_DOMAIN" }),
      }),
    )
    expect(getRes.status).toBe(200)
    expect((await getRes.json<{ value: string }>()).value).toBe("app.bwf.chat")

    // MCP config_set + config_get
    const mcpSet = await handler(
      new Request("https://vault.local/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "config_set", arguments: { name: "VOICE_URL", value: "wss://voice.bwf.chat" } },
        }),
      }),
    )
    expect(mcpSet.status).toBe(200)

    const mcpGet = await handler(
      new Request("https://vault.local/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "config_get", arguments: { id_or_name: "VOICE_URL" } },
        }),
      }),
    )
    const mcpGetBody = await mcpGet.json<{ result: { content: Array<{ text: string }> } }>()
    expect(JSON.parse(mcpGetBody.result.content[0].text).value).toBe("wss://voice.bwf.chat")
  })

  test("CLI set, get, and run --config work against SQLite without scrubbing public values", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-config-cli-"))
    const dbPath = path.join(tmpDir, "secrets.sqlite")
    try {
      const env = {
        ...process.env,
        TERCES_DB: dbPath,
        VAULT_MASTER_KEY: "cli-test-master-key-32-bytes-long!!",
        VAULT_ACTOR_EMAIL: "alice@bwf.chat",
      }
      const cli = path.resolve(import.meta.dir, "../src/cli.ts")

      const setProc = Bun.spawnSync(
        ["bun", cli, "set", "CLOUDFLARE_ACCOUNT_ID", "e2c844d4dfb413db0306afbe8e3f6403", "--local"],
        { env, stdout: "pipe", stderr: "pipe" },
      )
      expect(setProc.exitCode).toBe(0)

      const getProc = Bun.spawnSync(["bun", cli, "get", "CLOUDFLARE_ACCOUNT_ID", "--local"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(getProc.exitCode).toBe(0)
      expect(new TextDecoder().decode(getProc.stdout).trim()).toBe("e2c844d4dfb413db0306afbe8e3f6403")

      const runProc = Bun.spawnSync(
        [
          "bun",
          cli,
          "run",
          "--config",
          "CLOUDFLARE_ACCOUNT_ID",
          "--",
          "bun",
          "-e",
          "console.log(process.env.CLOUDFLARE_ACCOUNT_ID)",
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      )
      expect(runProc.exitCode).toBe(0)
      expect(new TextDecoder().decode(runProc.stdout).trim()).toBe("e2c844d4dfb413db0306afbe8e3f6403")

      // Verify SQLite round-trip directly
      const sqliteStore = openSqliteSecretStore(dbPath)
      try {
        const rows = await sqliteStore.listSecrets()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.kind).toBe("config")
      } finally {
        sqliteStore.close()
      }

      // Verify compact find by default vs --full, --flag=value parsing, and structured error hints
      const setEqProc = Bun.spawnSync(["bun", cli, "set", "--name=APP_DOMAIN", "--value=app.bwf.chat", "--local"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(setEqProc.exitCode).toBe(0)

      const decodeFindOut = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            matches: Schema.Array(
              Schema.Struct({
                name: Schema.String,
                value: Schema.optional(Schema.String),
                rotation: Schema.optional(Schema.Struct({ provider: Schema.String })),
              }),
            ),
          }),
        ),
      )
      const decodeCatalog = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            core: Schema.Array(Schema.Struct({ name: Schema.String })),
            admin: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      )
      const decodeErrOut = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            ok: Schema.Boolean,
            code: Schema.optional(Schema.String),
            hint: Schema.optional(Schema.String),
          }),
        ),
      )

      const compactFind = Bun.spawnSync(["bun", cli, "find", "--local"], { env, stdout: "pipe", stderr: "pipe" })
      expect(compactFind.exitCode).toBe(0)
      const compactJson = decodeFindOut(new TextDecoder().decode(compactFind.stdout))
      expect(compactJson.matches).toHaveLength(2)
      expect(compactJson.matches[0]?.rotation).toBeUndefined()
      expect(compactJson.matches[0]?.value).toBeDefined()

      const fullFind = Bun.spawnSync(["bun", cli, "find", "--full", "--local"], { env, stdout: "pipe", stderr: "pipe" })
      expect(fullFind.exitCode).toBe(0)
      const fullJson = decodeFindOut(new TextDecoder().decode(fullFind.stdout))
      expect(fullJson.matches[0]?.rotation).toBeDefined()

      // Progressive disclosure help checks
      const helpJson = Bun.spawnSync(["bun", cli, "--help", "--json"], { env, stdout: "pipe", stderr: "pipe" })
      expect(helpJson.exitCode).toBe(0)
      const catalog = decodeCatalog(new TextDecoder().decode(helpJson.stdout))
      expect(catalog.core.map((c) => c.name)).toContain("find")
      expect(catalog.admin.map((c) => c.name)).toContain("onboard")

      const onboardHelp = Bun.spawnSync(["bun", cli, "onboard", "--help"], { env, stdout: "pipe", stderr: "pipe" })
      expect(onboardHelp.exitCode).toBe(0)
      expect(new TextDecoder().decode(onboardHelp.stdout)).toContain("terces onboard —")

      // Structured hint when requesting a real secret via `terces get`
      const createSecret = Bun.spawnSync(["bun", cli, "create", "--name=OPENAI_API_KEY", "--stdin", "--local"], {
        env,
        stdin: new TextEncoder().encode("sk-proj-testsecret1234567890"),
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(createSecret.exitCode).toBe(0)

      const getSecret = Bun.spawnSync(["bun", cli, "get", "OPENAI_API_KEY", "--local"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(getSecret.exitCode).toBe(1)
      const errJson = decodeErrOut(new TextDecoder().decode(getSecret.stderr))
      expect(errJson.ok).toBe(false)
      expect(errJson.code).toBe("SECRET_NOT_READABLE")
      expect(errJson.hint).toContain("terces run --secret OPENAI_API_KEY")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("pushCloudflareSecrets blindly pushes owned secrets via HTTP/vault, scrubs errors, and blocks non-owners", async () => {
    const vault = makeTestVault()
    const cfToken = "cf_secret_token_9876543210abcdef"
    const braidRead = "braid_read_secret_value_abcdef123456"
    await vault.create({
      actor: ALICE,
      scope: "personal",
      name: "CLOUDFLARE_API_TOKEN",
      kind: "api_key",
      value: cfToken,
      allowedHosts: ["api.cloudflare.com"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "cloudflare",
        managementURL: "https://dash.cloudflare.com/profile/api-tokens",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
    })
    await vault.create({
      actor: ALICE,
      scope: "personal",
      name: "BRAID_READ_TOKEN",
      kind: "symmetric_key",
      value: braidRead,
      allowedHosts: ["braid-gate.buildwithfriends.dev"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "bwf",
        managementURL: "https://bwf-secret-vault.buildwithfriends.workers.dev",
        strategy: "auto_internal",
        cadenceDays: 90,
      },
      shareWithEmails: [BOB.email],
    })

    const calls: Array<{ url: string; auth: string; body: string }> = []
    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const body = typeof init?.body === "string" ? init.body : ""
        calls.push({ url, auth: headers.get("authorization") ?? "", body })
        if (url.includes("fail-worker")) {
          return new Response(`upstream error echoing ${cfToken} and ${braidRead}`, { status: 500 })
        }
        return new Response(JSON.stringify({ success: true, result: { name: "ok", type: "secret_text" } }), {
          status: 200,
        })
      },
      { preconnect: () => {} },
    )

    const acct = "e2c844d4dfb413db0306afbe8e3f6403"
    const handler = makeSecretServer({
      vault,
      authenticate: makeTokenAndAccessAuthenticator({
        tokens: { tok_alice_123: ALICE.email, tok_bob_123: BOB.email },
      }),
      fetchImpl: mockFetch,
    })

    // Owner can push with binding alias (BRAID_READ_TOKEN:BRAID_GATE_KEY); response contains zero raw values
    const res = await handler(
      new Request("https://vault.local/api/secrets/push-cloudflare", {
        method: "POST",
        headers: { authorization: "Bearer tok_alice_123", "content-type": "application/json" },
        body: JSON.stringify({
          account_id: acct,
          worker: "bwf-edge-gateway",
          secrets: ["BRAID_READ_TOKEN:BRAID_GATE_KEY"],
        }),
      }),
    )
    expect(res.status).toBe(200)
    const rawResp = await res.text()
    expect(rawResp).not.toContain(cfToken)
    expect(rawResp).not.toContain(braidRead)
    expect(rawResp).toContain("BRAID_GATE_KEY")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${acct}/workers/scripts/bwf-edge-gateway/secrets`,
    )
    expect(calls[0]?.auth).toBe(`Bearer ${cfToken}`)
    expect(calls[0]?.body).toBe(JSON.stringify({ name: "BRAID_GATE_KEY", text: braidRead, type: "secret_text" }))

    // Non-owner (Bob) is refused even with a "use" grant
    const bobRes = await handler(
      new Request("https://vault.local/api/secrets/push-cloudflare", {
        method: "POST",
        headers: { authorization: "Bearer tok_bob_123", "content-type": "application/json" },
        body: JSON.stringify({
          account_id: acct,
          worker: "bwf-edge-gateway",
          secrets: ["BRAID_READ_TOKEN"],
        }),
      }),
    )
    expect(bobRes.status).toBe(400)

    // Cloudflare errors scrub both CF token and pushed secret value
    const errRes = await handler(
      new Request("https://vault.local/api/secrets/push-cloudflare", {
        method: "POST",
        headers: { authorization: "Bearer tok_alice_123", "content-type": "application/json" },
        body: JSON.stringify({
          account_id: acct,
          worker: "fail-worker",
          secrets: ["BRAID_READ_TOKEN"],
        }),
      }),
    )
    expect(errRes.status).toBe(400)
    const errBody = await errRes.text()
    expect(errBody).not.toContain(cfToken)
    expect(errBody).not.toContain(braidRead)
    expect(errBody).toContain("[TERCES_REDACTED]")
  })
})
