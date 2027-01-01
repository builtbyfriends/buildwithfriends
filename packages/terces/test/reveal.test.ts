import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Secret } from "../src/schema.js"
import { makeSecretServer, makeTokenAndAccessAuthenticator } from "../src/server.js"
import { makeMemorySecretStore, makeSecretVaultService } from "../src/vault.js"

const OWNER = "zack@company.com"
const RELEASE = "mac-release@company.com"
const OTHER = "other@company.com"
const TOKENS = { owner: "owner-token-0123456789", release: "release-token-0123456789", other: "other-token-0123456789" }
const CERT = "TUlJS2NlcnRpZmljYXRlLWJ5dGVz".repeat(60)

const store = makeMemorySecretStore()
const vault = makeSecretVaultService({ store, kek: { masterKey: "test-master-key", kekID: "v1" } })
const owner = { userID: `usr_${OWNER}`, email: OWNER }
const release = { userID: `usr_${RELEASE}`, email: RELEASE }
const handler = makeSecretServer({
  vault,
  authenticate: makeTokenAndAccessAuthenticator({
    tokens: { [TOKENS.owner]: OWNER, [TOKENS.release]: RELEASE, [TOKENS.other]: OTHER },
  }),
})

let server: ReturnType<typeof Bun.serve>
let dir: string

async function makeSecret(name: string, value: string, scope: Secret.Scope = "personal"): Promise<Secret.ID> {
  const created = await vault.create({
    actor: scope === "space" ? { ...owner, tenantID: "ten_space" } : owner,
    scope,
    name,
    kind: "asymmetric_key",
    value,
    allowedHosts: ["api.appstoreconnect.apple.com"],
    injection: { mode: "none" },
    rotation: {
      provider: "apple",
      managementURL: "https://appstoreconnect.apple.com",
      strategy: "manual_guided",
      cadenceDays: 365,
    },
  })
  return created.metadata.id
}

function post(pathname: string, token: string | undefined, body: unknown): Promise<Response> {
  return fetch(new URL(pathname, server.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : null) },
    body: JSON.stringify(body),
  })
}

async function runCli(token: string, args: ReadonlyArray<string>) {
  const config = path.join(dir, `${token}.json`)
  fs.writeFileSync(config, JSON.stringify({ host: server.url.origin, token }), { mode: 0o600 })
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { PATH: process.env.PATH, HOME: dir, TERCES_CONFIG: config, BWF_TOKEN: "must-not-pass" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

describe("reveal", () => {
  let certID: Secret.ID
  let keyID: Secret.ID

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-reveal-"))
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
    certID = await makeSecret("APPLE_SIGN_CERT_P12_BASE64", CERT)
    keyID = await makeSecret("APPLE_API_KEY_ID", "KEYID12345")
    await makeSecret("DATABASE_URL", "postgres://never-shared")
    for (const secretID of [certID, keyID]) {
      await vault.share({ actor: owner, secretID, granteeEmail: RELEASE, capabilities: ["reveal"] })
    }
  })

  afterAll(async () => {
    await server.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("gives the granted account the exact values, and records each", async () => {
    const res = await post("/api/secrets/reveal", TOKENS.release, {
      owner: OWNER,
      names: ["APPLE_SIGN_CERT_P12_BASE64", "APPLE_API_KEY_ID"],
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({
      secrets: [
        { secretID: certID, envName: "APPLE_SIGN_CERT_P12_BASE64", value: CERT },
        { secretID: keyID, envName: "APPLE_API_KEY_ID", value: "KEYID12345" },
      ],
    })
    const receipts = (await store.listReceipts({ secretID: certID })).filter((r) => r.action === "revealed")
    expect(receipts.map((r) => r.actorEmail)).toEqual([RELEASE])
  })

  test("refuses the owner, everyone else, and no sign-in", async () => {
    for (const token of [TOKENS.owner, TOKENS.other, undefined]) {
      const res = await post("/api/secrets/reveal", token, { owner: OWNER, names: ["APPLE_API_KEY_ID"] })
      expect(res.status).toBe(token ? 400 : 401)
      expect(await res.text()).not.toContain("KEYID12345")
    }
  })

  test("refuses a space member, an agent, and a grant without reveal", async () => {
    const id = await makeSecret("SPACE_KEY", "space-value", "space")
    const tenantID = (await store.getSecret(id))?.tenantID
    const member = { userID: "usr_m", email: OTHER, ...(tenantID ? { tenantID } : null) }
    await expect(vault.reveal({ ownerEmail: OWNER, actor: member, names: ["SPACE_KEY"] })).rejects.toThrow("reveal")
    await expect(
      vault.reveal({ ownerEmail: OWNER, actor: { ...release, agentID: "mcp:agent" }, names: ["APPLE_API_KEY_ID"] }),
    ).rejects.toThrow("reveal")
    await vault.share({ actor: owner, secretID: keyID, granteeEmail: OTHER, capabilities: ["use", "rotate", "share"] })
    await expect(
      vault.reveal({ ownerEmail: OWNER, actor: { userID: "usr_o", email: OTHER }, names: ["APPLE_API_KEY_ID"] }),
    ).rejects.toThrow("reveal")
  })

  test("one refused name refuses all, with the same answer as a name that doesn't exist", async () => {
    const before = (await store.listReceipts({ secretID: keyID })).length
    const answers: Array<string> = []
    for (const name of ["DATABASE_URL", "NO_SUCH_NAME"]) {
      const res = await post("/api/secrets/reveal", TOKENS.release, { owner: OWNER, names: ["APPLE_API_KEY_ID", name] })
      expect(res.status).toBe(400)
      answers.push((await res.text()).replace(name, "X"))
    }
    expect(answers[0]).toBe(answers[1])
    expect((await store.listReceipts({ secretID: keyID })).length).toBe(before)
  })

  test("the release account can't share, rotate, find, or proxy what it can reveal", async () => {
    const share = { secret_id: keyID, grantee_email: OTHER, capabilities: ["reveal"] }
    expect((await post("/api/secrets/share", TOKENS.release, share)).status).toBe(400)
    const rotate = { secret_id: keyID, new_value: "changed" }
    expect((await post("/api/secrets/rotate", TOKENS.release, rotate)).status).toBe(400)
    expect((await post("/api/sessions", TOKENS.release, { secret_ids: [keyID] })).status).toBe(400)
  })

  test("MCP has no way to reveal", async () => {
    const list = await post("/mcp", TOKENS.release, { jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect(await list.text()).not.toContain("reveal_")
    const call = await post("/mcp", TOKENS.release, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "secret_reveal", arguments: { names: ["APPLE_API_KEY_ID"] } },
    })
    expect(await call.text()).not.toContain("KEYID12345")
  })

  test("a revoked or expired grant stops working at once", async () => {
    const id = await makeSecret("SHORT_LIVED", "short-value")
    const grant = await vault.share({ actor: owner, secretID: id, granteeEmail: RELEASE, capabilities: ["reveal"] })
    expect((await vault.reveal({ ownerEmail: OWNER, actor: release, names: ["SHORT_LIVED"] })).length).toBe(1)
    await vault.revokeGrant({ actor: owner, grantID: grant.id })
    await expect(vault.reveal({ ownerEmail: OWNER, actor: release, names: ["SHORT_LIVED"] })).rejects.toThrow("reveal")
    const soon = Date.now() + 30
    await vault.share({ actor: owner, secretID: id, granteeEmail: RELEASE, capabilities: ["reveal"], expiresAt: soon })
    while (Date.now() <= soon) await Bun.sleep(5)
    await expect(vault.reveal({ ownerEmail: OWNER, actor: release, names: ["SHORT_LIVED"] })).rejects.toThrow("reveal")
  })

  test("run --reveal gives the command real values, hides them in its output, and keeps the sign-in back", async () => {
    const script = `
      const e = process.env
      console.log("cert-length=" + e.APPLE_SIGN_CERT_P12_BASE64.length)
      console.log("leak=" + e.APPLE_SIGN_CERT_P12_BASE64 + e.APPLE_API_KEY_ID)
      console.error("leak=" + e.APPLE_API_KEY_ID)
      console.log("sign-in=" + Object.keys(e).filter((k) => /TERCES|BWF_TOKEN/.test(k)).length)
      process.exit(7)`
    const flags = ["--owner", OWNER, "--reveal", "APPLE_SIGN_CERT_P12_BASE64", "--reveal", "APPLE_API_KEY_ID"]
    const { out, err, code } = await runCli(TOKENS.release, ["run", ...flags, "--", process.execPath, "-e", script])
    expect(code).toBe(7)
    expect(out).toContain(`cert-length=${CERT.length}`)
    expect(out).toContain("sign-in=0")
    expect(out + err).not.toContain("KEYID12345")
    expect(out).not.toContain(CERT.slice(0, 40))
  })

  test("run --reveal doesn't start the command when refused", async () => {
    const marker = path.join(dir, "started")
    const command = ["--", "/usr/bin/touch", marker]
    for (const flags of [
      ["--owner", OWNER, "--reveal", "DATABASE_URL"],
      ["--owner", OWNER, "--reveal", "APPLE_API_KEY_ID", "--local"],
      ["--reveal", "APPLE_API_KEY_ID"],
      ["--owner", OWNER, "--reveal", "APPLE_API_KEY_ID", "--reveal"],
      ["--owner", OWNER, "--reveal", "APPLE_API_KEY_ID", "--reveal", ""],
      ["--owner", OWNER, "--reveal", "APPLE_API_KEY_ID", "--reveal=APPLE_SIGN_CERT_P12_BASE64"],
    ]) {
      const { code, out, err } = await runCli(TOKENS.release, ["run", ...flags, ...command])
      expect(code).toBe(1)
      expect(out + err).not.toContain("postgres://")
    }
    expect(
      (await runCli(TOKENS.owner, ["run", "--owner", OWNER, "--reveal", "APPLE_API_KEY_ID", ...command])).code,
    ).toBe(1)
    expect(fs.existsSync(marker)).toBe(false)
  })

  test("another account can't supply or block a value by sharing one with the same name", async () => {
    const planted = await vault.create({
      actor: { userID: "usr_o", email: OTHER },
      scope: "personal",
      name: "APPLE_API_KEY_ID",
      kind: "api_key",
      value: "planted-value",
      allowedHosts: ["x.dev"],
      injection: { mode: "none" },
      rotation: { provider: "x", managementURL: "https://x.dev", strategy: "manual_guided", cadenceDays: 9 },
    })
    await vault.share({
      actor: { userID: "usr_o", email: OTHER },
      secretID: planted.metadata.id,
      granteeEmail: RELEASE,
      capabilities: ["reveal"],
    })
    const [secret] = await vault.reveal({ actor: release, ownerEmail: OWNER, names: ["APPLE_API_KEY_ID"] })
    expect(secret?.value).toBe("KEYID12345")
  })

  test("a malformed name, a missing owner, or two names for one variable fails the request", async () => {
    await vault.share({
      actor: owner,
      secretID: await makeSecret("APPLE-API-KEY-ID", "second-value"),
      granteeEmail: RELEASE,
      capabilities: ["reveal"],
    })
    for (const body of [
      { owner: OWNER, names: ["APPLE_API_KEY_ID", 42] },
      { owner: OWNER, names: ["APPLE_API_KEY_ID", " "] },
      { owner: OWNER, names: [] },
      { names: ["APPLE_API_KEY_ID"] },
      { owner: OWNER, names: ["APPLE_API_KEY_ID", "APPLE-API-KEY-ID"] },
    ]) {
      const res = await post("/api/secrets/reveal", TOKENS.release, body)
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain("KEYID12345")
    }
  })

  test("revoke takes back every grant at once, and only the owner can", async () => {
    const id = await makeSecret("SHARED_TWICE", "twice-value")
    for (let i = 0; i < 2; i += 1) {
      await vault.share({ actor: owner, secretID: id, granteeEmail: RELEASE, capabilities: ["reveal"] })
    }
    expect((await runCli(TOKENS.other, ["revoke", id, "--from", RELEASE])).code).toBe(1)
    const asked = { actor: release, ownerEmail: OWNER, names: ["SHARED_TWICE"] }
    expect((await vault.reveal(asked)).length).toBe(1)
    expect((await runCli(TOKENS.owner, ["revoke", id, "--from", RELEASE])).code).toBe(0)
    await expect(vault.reveal(asked)).rejects.toThrow("reveal")
  })

  test("an agent acting for the owner can't grant reveal", async () => {
    const share = { secretID: certID, granteeEmail: OTHER, capabilities: ["reveal"] as const }
    await expect(vault.share({ actor: { ...owner, agentID: "mcp:agent" }, ...share })).rejects.toThrow("Agents")
  })

  test("a value never leaves when its receipt can't be written", async () => {
    const broken = makeSecretVaultService({
      store: { ...store, insertReceipt: () => Promise.reject(new Error("receipts are down")) },
      kek: { masterKey: "test-master-key", kekID: "v1" },
    })
    await expect(broken.reveal({ actor: release, ownerEmail: OWNER, names: ["APPLE_API_KEY_ID"] })).rejects.toThrow(
      "receipts are down",
    )
  })

  test("run --reveal hides a single line of a key", async () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "bGluZS1vbmUtb2Yta2V5",
      "bGluZS10d28tb2Yta2V5",
      "-----END PRIVATE KEY-----",
    ]
    const id = await makeSecret("PEM_KEY", pem.join("\n"))
    await vault.share({ actor: owner, secretID: id, granteeEmail: RELEASE, capabilities: ["reveal"] })
    const script = 'console.log("line=" + process.env.PEM_KEY.split("\\n")[1])'
    const flags = ["--owner", OWNER, "--reveal", "PEM_KEY"]
    const { out, code } = await runCli(TOKENS.release, ["run", ...flags, "--", process.execPath, "-e", script])
    expect(code).toBe(0)
    expect(out).toContain("line=")
    expect(out).not.toContain("bGluZS1vbmU")
  })
})
