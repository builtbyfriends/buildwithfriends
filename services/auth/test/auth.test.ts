import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { AuthSubjects } from "@bwf/db/auth/subjects"
import { User } from "@bwf/schema/user"
import { issuer } from "@openauthjs/openauth"
import { MemoryStorage } from "@openauthjs/openauth/storage/memory"
import { Effect } from "effect"
import { isAllowedRedirectURI } from "../src/policy.js"
import { withKVExpiry } from "../src/storage.js"

test("KV can retain a short grant for cleanup without extending sign-in", async () => {
  const now = Date.now()
  const expires = new Date(now + 60_000)
  const key = ["oauth:code", "temporary"]
  const memory = MemoryStorage()
  const storage = withKVExpiry(
    {
      ...memory,
      set(key, value, expiry) {
        expect(Math.floor((expiry!.getTime() - now - 1) / 1000)).toBeGreaterThanOrEqual(60)
        return memory.set(key, value, expiry)
      },
    },
    () => now + 1,
  )
  await storage.set(key, { subject: "alice" }, expires)
  expect(await storage.get(key)).toEqual({ subject: "alice" })
  expect(await withKVExpiry(memory, () => expires.getTime()).get(key)).toBeUndefined()
})

describe("@bwf/auth redirect URI policy", () => {
  const appDomain = "app.bwf.example"

  test("permits web HTTPS callbacks, desktop loopback callbacks, and bwf deep link", () => {
    expect(isAllowedRedirectURI("https://app.bwf.example/auth/callback", appDomain)).toBe(true)
    expect(isAllowedRedirectURI("http://127.0.0.1:43123/callback", appDomain)).toBe(true)
    expect(isAllowedRedirectURI("http://localhost:8787/auth/callback", appDomain)).toBe(true)
    expect(isAllowedRedirectURI("bwf://auth/callback", appDomain)).toBe(true)
  })

  test("rejects unencrypted web origins, attacker domains, and malformed URLs", () => {
    expect(isAllowedRedirectURI("http://app.bwf.example/auth/callback", appDomain)).toBe(false)
    expect(isAllowedRedirectURI("https://evil.example/callback", appDomain)).toBe(false)
    expect(isAllowedRedirectURI("https://app.bwf.example.evil.com/callback", appDomain)).toBe(false)
    expect(isAllowedRedirectURI("bwf://other/callback", appDomain)).toBe(false)
    expect(isAllowedRedirectURI("not-a-url", appDomain)).toBe(false)
  })
})

describe("OpenAuth issuer & edge verifier integration", () => {
  test("publishes JWKS metadata and rejects invalid tokens via OpenAuth.clientLayer", async () => {
    const storage = MemoryStorage()
    const authServer = issuer({
      storage,
      subjects: AuthSubjects.subjects,
      providers: {},
      allow: async (input) => isAllowedRedirectURI(input.redirectURI, "app.bwf.example"),
      success: async (ctx) =>
        ctx.subject("user", {
          userID: User.ID.make("usr_alice1"),
          email: "alice@bwf.example",
          name: "Alice",
        }),
    })

    const wellKnown = await authServer.fetch(
      new Request("https://auth.bwf.example/.well-known/oauth-authorization-server"),
    )
    expect(wellKnown.status).toBe(200)
    const metadata = await wellKnown.json<{ jwks_uri: string }>()
    expect(metadata.jwks_uri).toContain("/.well-known/jwks.json")

    const verifierLayer = OpenAuth.clientLayer({
      clientID: "bwf-edge-gateway",
      issuerURL: "https://auth.bwf.example",
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          Promise.resolve(
            authServer.fetch(
              new Request(typeof input === "string" ? input : "url" in input ? input : input.toString(), init),
            ),
          ),
        { preconnect: globalThis.fetch.preconnect },
      ),
    })

    const rejected = await Effect.runPromise(
      Effect.exit(
        Effect.gen(function* () {
          const auth = yield* OpenAuth.Service
          return yield* auth.verifyToken("not-a-valid-jwt")
        }).pipe(Effect.provide(verifierLayer)),
      ),
    )
    expect(rejected._tag).toBe("Failure")
  })
})
