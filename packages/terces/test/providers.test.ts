import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  buildProviderCreateURL,
  findProvider,
  listProviders,
  validateKeyPrefix,
  verifyProviderSecret,
} from "../src/providers/index.js"

describe("Provider metadata directory", () => {
  test("all providers have valid URLs, steps, automationTier, and lastVerifiedAt", () => {
    const providers = listProviders()
    expect(providers.length).toBeGreaterThanOrEqual(19)
    for (const p of providers) {
      expect(() => new URL(p.urls.management)).not.toThrow()
      expect(() => new URL(p.urls.create)).not.toThrow()
      expect(() => new URL(p.urls.docs)).not.toThrow()
      expect(p.createSteps.length).toBeGreaterThan(0)
      expect(p.rotateSteps.length).toBeGreaterThan(0)
      expect(p.revokeSteps.length).toBeGreaterThan(0)
      expect(p.lastVerifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
      expect(["zero_click_cli", "manifest_flow", "deep_link_prefill", "guided_browser"]).toContain(p.automationTier)
    }
  })

  test("findProvider resolves by id, displayName, and env var name", () => {
    expect(findProvider("cloudflare")?.id).toBe("cloudflare")
    expect(findProvider("CLOUDFLARE_API_TOKEN")?.id).toBe("cloudflare")
    expect(findProvider("APPLE_SIGN_CERT_P12_BASE64")?.id).toBe("apple")
    expect(findProvider("FLY_API_TOKEN")?.id).toBe("fly")
    expect(findProvider("GOOGLE_CLIENT_SECRET")?.id).toBe("google-oauth")
    expect(findProvider("BRAID_ACCESS_CLIENT_SECRET")?.id).toBe("cloudflare-access")
    expect(findProvider("CF_ACCESS_AUD")?.id).toBe("cloudflare-access")
    expect(findProvider("CLOUDFLARE_R2_SECRET_ACCESS_KEY")?.id).toBe("cloudflare-r2")
    expect(findProvider("R2_SECRET_ACCESS_KEY")?.id).toBe("cloudflare-r2")
    expect(findProvider("AI_GATEWAY_API_KEY")?.id).toBe("vercel-ai-gateway")
    expect(findProvider("VERCEL_TOKEN")?.id).toBe("vercel")
    expect(findProvider("TRIAGE_API_KEY")?.id).toBe("openai-compatible")
    expect(findProvider("STT_API_KEY")?.id).toBe("openai-compatible")
    expect(findProvider("AXIOM_API_TOKEN")?.id).toBe("axiom")
    expect(findProvider("OKTA_ACCESS_CLIENT_SECRET")).toBeUndefined()
    expect(findProvider("sk-unknown-does-not-match")).toBeUndefined()
  })

  test("buildProviderCreateURL applies declarative default presets and caller overrides", () => {
    const cf = findProvider("cloudflare")!
    const cfDefault = new URL(buildProviderCreateURL(cf))
    expect(cfDefault.searchParams.get("name")).toBe("terces-deploy")
    expect(cfDefault.searchParams.get("accountId")).toBe("*")
    expect(cfDefault.searchParams.get("zoneId")).toBe("all")
    const decodeGroups = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ key: Schema.String, type: Schema.String }))),
    )
    const groups = decodeGroups(cfDefault.searchParams.get("permissionGroupKeys") ?? "[]")
    expect(groups.some((g) => g.key === "workers_scripts" && g.type === "edit")).toBe(true)

    const gh = findProvider("github")!
    const ghUrl = new URL(buildProviderCreateURL(gh, { name: "custom-tok", scopes: ["repo", "workflow"] }))
    expect(ghUrl.searchParams.get("description")).toBe("custom-tok")
    expect(ghUrl.searchParams.get("scopes")).toBe("repo,workflow")

    const slack = findProvider("slack")!
    const slackUrl = new URL(buildProviderCreateURL(slack))
    expect(slackUrl.searchParams.get("new_app")).toBe("1")
  })

  test("validateKeyPrefix rejects mismatched prefixes without leaking the raw secret", () => {
    const anthropic = findProvider("anthropic")!
    expect(validateKeyPrefix(anthropic, "sk-ant-api03-valid").ok).toBe(true)
    const bad = validateKeyPrefix(anthropic, "wrong-secret-value-123")
    expect(bad.ok).toBe(false)
    expect(bad.message).not.toContain("wrong-secret-value-123")
  })

  test("verifyProviderSecret injects the right header and reports 200 vs 401 cleanly", async () => {
    const anthropic = findProvider("anthropic")
    expect(anthropic).toBeDefined()
    if (!anthropic) return
    let seenHeader = ""
    const okFetch: typeof fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        seenHeader = headers.get("x-api-key") ?? ""
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      },
      { preconnect: () => {} },
    )

    const okRes = await verifyProviderSecret(anthropic, "sk-ant-live-test", okFetch)
    expect(okRes.verified).toBe(true)
    expect(okRes.status).toBe(200)
    expect(seenHeader).toBe("sk-ant-live-test")

    const failFetch: typeof fetch = Object.assign(async () => new Response("unauthorized", { status: 401 }), {
      preconnect: () => {},
    })
    const failRes = await verifyProviderSecret(anthropic, "sk-ant-bad", failFetch)
    expect(failRes.verified).toBe(false)
    expect(failRes.status).toBe(401)
    expect(failRes.message).not.toContain("sk-ant-bad")

    const slack = findProvider("slack")!
    const slackBadFetch: typeof fetch = Object.assign(
      async () => new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 }),
      { preconnect: () => {} },
    )
    const slackBadRes = await verifyProviderSecret(slack, "xoxb-bad", slackBadFetch)
    expect(slackBadRes.verified).toBe(false)
  })
})
