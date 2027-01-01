import { describe, expect, test } from "bun:test"
import { SecretBrowserBroker } from "../src/browser-broker.js"
import { SecretCrypto } from "../src/crypto.js"
import { handleBaseUrlReverseProxy, isBlockedHost, SecretGateway, transformSecretRequest } from "../src/gateway.js"
import { Secret } from "../src/schema.js"

describe("browser-broker security hardening", () => {
  test("extractAuthFromEmail handles huge https:// payloads linearly, strips trailing punctuation, and filters unsafe URLs", () => {
    const start = performance.now()
    const oversized = `https://${"a".repeat(200_000)} https://linear.app/auth/magic?token=late`
    const res = SecretBrowserBroker.extractAuthFromEmail({
      to: "Linear Bot <Agent@Bwf.Chat>",
      from: "NoReply <noreply@linear.app>",
      subject: "Sign in",
      text: oversized,
    })
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(200)
    expect(res.toAddress).toBe("agent@bwf.chat")
    expect(res.fromAddress).toBe("noreply@linear.app")
    expect(res.magicLink).toBeUndefined()

    const filtered = SecretBrowserBroker.extractAuthFromEmail({
      to: "agent@bwf.chat",
      from: "noreply@linear.app",
      subject: "Sign in",
      text: [
        "https://user:pass@linear.app/auth/magic?token=bad1",
        "https://169.254.169.254/auth/magic?token=bad2",
        "https://metadata/login?token=bad3",
        "https://auth.example.com/home",
        "Click (https://linear.app/auth/magic?token=good123).",
      ].join(" "),
    })
    expect(filtered.magicLink).toBe("https://linear.app/auth/magic?token=good123")
  })

  test("extractAuthFromEmail rejects malformed, multi-recipient, or header-injected email addresses", () => {
    for (const bad of [
      "a@b.com, c@d.com",
      "a@b.com; c@d.com",
      "a@b.com\r\nBcc: evil@attacker.com",
      "a@b.com\0evil",
      "<a@b.com> <c@d.com>",
      "not-an-email",
    ]) {
      expect(() =>
        SecretBrowserBroker.extractAuthFromEmail({
          to: bad,
          from: "noreply@linear.app",
          subject: "Sign in",
          text: "code 123456",
        }),
      ).toThrow()
      expect(() =>
        SecretBrowserBroker.extractAuthFromEmail({
          to: "agent@bwf.chat",
          from: bad,
          subject: "Sign in",
          text: "code 123456",
        }),
      ).toThrow()
    }
  })

  test("createTakeoverSession validates baseURL and loginURL and uses redirect: manual", async () => {
    await expect(
      SecretBrowserBroker.createTakeoverSession(
        { provider: "kernel", apiKey: "k_test", baseURL: "http://api.onkernel.com" },
        { loginURL: "https://linear.app/login" },
      ),
    ).rejects.toThrow()

    await expect(
      SecretBrowserBroker.createTakeoverSession(
        { provider: "kernel", apiKey: "k_test", baseURL: "https://metadata" },
        { loginURL: "https://linear.app/login" },
      ),
    ).rejects.toThrow()

    await expect(
      SecretBrowserBroker.createTakeoverSession(
        { provider: "kernel", apiKey: "k_test" },
        { loginURL: "https://127.0.0.1/login" },
      ),
    ).rejects.toThrow()

    let capturedRedirect: RequestRedirect | undefined
    let capturedURL = ""
    const originalFetch = globalThis.fetch
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedURL = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        capturedRedirect = init?.redirect
        return new Response(
          JSON.stringify({ session_id: "sess_1", browser_live_view_url: "https://live.example.com" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        )
      },
      { preconnect: () => {} },
    )
    try {
      const handle = await SecretBrowserBroker.createTakeoverSession(
        { provider: "kernel", apiKey: "k_test" },
        { loginURL: "https://linear.app/login" },
      )
      expect(handle.sessionID).toBe("sess_1")
      expect(capturedURL).toBe("https://api.onkernel.com/browsers")
      expect(capturedRedirect).toBe("manual")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("gateway security hardening", () => {
  const binding: Secret.SandboxBinding = {
    secretID: Secret.ID.make("sec_testgateway1"),
    envName: "STRIPE_SECRET_KEY",
    placeholder: "terces_sec_placeholder_gw_1234",
    allowedHosts: ["api.stripe.com"],
    allowedPaths: ["/v1"],
    injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
    value: "sk_live_gateway_secret_987654",
  }

  test("isBlockedHost rejects single-label hostnames while allowing public domains and public IPv6", () => {
    expect(isBlockedHost("metadata")).toBe(true)
    expect(isBlockedHost("instance-data")).toBe(true)
    expect(isBlockedHost("kubernetes")).toBe(true)
    expect(isBlockedHost("api.stripe.com")).toBe(false)
    expect(isBlockedHost("[2606:4700:4700::1111]")).toBe(false)
  })

  test("hasForbiddenPathChars rejects triple-encoded traversal and overly nested encodings", async () => {
    const tripleEncoded = await handleBaseUrlReverseProxy(
      new Request("https://secrets.company.com/p/tok/sec/v1/%25252e%25252e/admin"),
      binding.secretID,
      "v1/%25252e%25252e/admin",
      { bindings: [binding] },
    )
    expect(tripleEncoded.status).toBe(502)

    const transformTriple = transformSecretRequest(
      new Request("https://api.stripe.com/v1/%25252e%25252e/admin", {
        headers: { authorization: `Bearer ${binding.placeholder}` },
      }),
      { bindings: [binding] },
    )
    expect(transformTriple.ok).toBe(false)

    const sixTimesEncoded = await handleBaseUrlReverseProxy(
      new Request("https://secrets.company.com/p/tok/sec/v1/%25252525252561"),
      binding.secretID,
      "v1/%25252525252561",
      { bindings: [binding] },
    )
    expect(sixTimesEncoded.status).toBe(502)
  })

  test("SecretGateway.fetch sets accept-encoding: identity whenever bindings exist and fails closed on compressed upstream responses", async () => {
    const capturedAcceptEncodings: Array<string | null> = []
    let upstreamEncoding: string | null = null
    const originalFetch = globalThis.fetch
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input)
        capturedAcceptEncodings.push(req.headers.get("accept-encoding"))
        const headers = new Headers({ "content-type": "text/plain" })
        if (upstreamEncoding !== null) headers.set("content-encoding", upstreamEncoding)
        return new Response(`echo ${binding.value}`, { status: 200, headers })
      },
      { preconnect: () => {} },
    )
    try {
      // Request without placeholder substitution still sets accept-encoding: identity and scrubs response
      upstreamEncoding = null
      const plainRes = await SecretGateway.fetch(
        new Request("https://api.stripe.com/v1/health", { headers: { "accept-encoding": "gzip, br" } }),
        undefined,
        { props: { bindings: [binding] } },
      )
      expect(plainRes.status).toBe(200)
      expect(capturedAcceptEncodings[0]).toBe("identity")
      expect(await plainRes.text()).toBe("echo [TERCES_REDACTED]")

      // Upstream returning non-identity content-encoding fails closed with 502
      upstreamEncoding = "gzip"
      const gzipRes = await SecretGateway.fetch(new Request("https://api.stripe.com/v1/health"), undefined, {
        props: { bindings: [binding] },
      })
      expect(gzipRes.status).toBe(502)

      // Upstream returning identity content-encoding succeeds and scrubs
      upstreamEncoding = "identity"
      const identityRes = await SecretGateway.fetch(new Request("https://api.stripe.com/v1/health"), undefined, {
        props: { bindings: [binding] },
      })
      expect(identityRes.status).toBe(200)
      expect(await identityRes.text()).toBe("echo [TERCES_REDACTED]")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("crypto security hardening", () => {
  test("encodeAD rejects '|' delimiter in any AssociatedData string field", async () => {
    const baseAd = { scope: "personal", tenantID: "ten_1", secretID: "sec_1", version: 1 }
    const kek = { masterKey: "test-master-key" }
    for (const badAd of [
      { ...baseAd, scope: "personal|extra" },
      { ...baseAd, tenantID: "ten|1" },
      { ...baseAd, secretID: "sec|1" },
    ]) {
      await expect(SecretCrypto.sealSecret({ value: "secret-val-1234", metadata: {}, ad: badAd, kek })).rejects.toThrow(
        "'|'",
      )
    }

    const key = await crypto.subtle.importKey("raw", new Uint8Array(32), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ])
    await expect(
      SecretCrypto.encryptAesGcm(new Uint8Array([1, 2, 3]), key, { ...baseAd, field: "pay|load" }),
    ).rejects.toThrow("'|'")
  })

  test("scrubSecrets matches mixed-case hex encodings case-insensitively", () => {
    const secret = "AbCdEf123456"
    const hex = Array.from(new TextEncoder().encode(secret), (b) => b.toString(16).padStart(2, "0")).join("")
    const mixedHex = hex
      .split("")
      .map((ch, idx) => (idx % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
      .join("")
    expect(SecretCrypto.scrubSecrets(`leaked ${mixedHex} here`, [secret])).toBe("leaked [TERCES_REDACTED] here")
    expect(SecretCrypto.scrubSecrets(`leaked ${hex.toUpperCase()} here`, [secret])).toBe(
      "leaked [TERCES_REDACTED] here",
    )
    expect(SecretCrypto.scrubSecrets(`leaked ${hex.toLowerCase()} here`, [secret])).toBe(
      "leaked [TERCES_REDACTED] here",
    )
  })

  test("computeValueHash uses dedicated compareKey when configured and preserves KMS fallback when omitted", async () => {
    const kmsBase = {
      region: "us-east-1",
      keyID: "arn:aws:kms:us-east-1:123456789012:key/test",
      accessKeyID: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "iam-secret-v1",
    }
    const kmsRotatedIam = { ...kmsBase, secretAccessKey: "iam-secret-v2" }

    const h1 = await SecretCrypto.computeValueHash("my-secret", "sec_1", {
      kms: kmsBase,
      compareKey: "dedicated-persistent-compare-key",
    })
    const h2 = await SecretCrypto.computeValueHash("my-secret", "sec_1", {
      kms: kmsRotatedIam,
      compareKey: "dedicated-persistent-compare-key",
    })
    expect(h1).toBe(h2)
    expect(h1.startsWith("hmac2:")).toBe(true)

    const fallback1 = await SecretCrypto.computeValueHash("my-secret", "sec_1", { kms: kmsBase })
    const fallback2 = await SecretCrypto.computeValueHash("my-secret", "sec_1", { kms: kmsRotatedIam })
    expect(fallback1).not.toBe(fallback2)
    expect(fallback1).not.toBe(h1)
  })
})
