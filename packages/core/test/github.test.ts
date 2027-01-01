import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { GitHubApp } from "@bwf/core/github/app"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pkcs1 = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString()
const pkcs8 = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const spki = pair.publicKey.export({ type: "spki", format: "der" })

function base64UrlBytes(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
}

async function verifies(jwt: string) {
  const [header, claims, signature] = jwt.split(".")
  const key = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ])
  return crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlBytes(signature),
    new TextEncoder().encode(`${header}.${claims}`),
  )
}

describe("GitHubApp", () => {
  test("signs App JWTs with GitHub's PKCS#1 download, PKCS#8, and a key that lost its line breaks", async () => {
    const now = Date.parse("2026-12-21T10:00:00Z")
    for (const privateKey of [pkcs1, pkcs8, pkcs1.replaceAll("\n", " ")]) {
      const jwt = await GitHubApp.appJwt({ appID: "6035693", privateKey }, now)
      expect(await verifies(jwt)).toBe(true)
      const claims = JSON.parse(atob(jwt.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")))
      expect(claims).toEqual({ iss: "6035693", iat: now / 1000 - 60, exp: now / 1000 + 540 })
    }
  })

  test("accepts only its own unexpired OAuth state", async () => {
    const payload = { tenantID: Tenant.ID.make("ten_founders1"), userID: User.ID.make("usr_alice1") }
    const now = Date.parse("2026-12-21T10:00:00Z")
    const state = await GitHubApp.signState("secret", payload, now)
    expect(await GitHubApp.readState("secret", state, now + 60_000)).toEqual(payload)
    expect(await GitHubApp.readState("other-secret", state, now)).toBeUndefined()
    expect(await GitHubApp.readState("secret", state, now + 16 * 60_000)).toBeUndefined()
    const [body, signature] = state.split(".")
    const forgedBody = btoa(JSON.stringify({ ...payload, userID: "usr_bob1", exp: now + 60_000 }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "")
    expect(await GitHubApp.readState("secret", `${forgedBody}.${signature}`, now)).toBeUndefined()
    expect(body).not.toBe(forgedBody)
    expect(await GitHubApp.readState("secret", "garbage", now)).toBeUndefined()
  })
})
