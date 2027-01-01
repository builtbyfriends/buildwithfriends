import { describe, expect, test } from "bun:test"
import { Secret } from "@bwf/schema/secret"
import { isBlockedHost, transformSecretRequest } from "../src/secret-gateway.js"
import type { SecretGatewayProps } from "../src/secret-gateway.js"

const placeholder = "terces_sec_placeholderToken123456"
const realValue = "sk_live_real_secret_value_999"

const props: SecretGatewayProps = {
  bindings: [
    {
      secretID: Secret.ID.make("sec_2c0000000001testsecret0000"),
      envName: "STRIPE_SECRET_KEY",
      placeholder,
      allowedHosts: ["api.stripe.com"],
      allowedPaths: ["/v1/"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      value: realValue,
    },
  ],
}

describe("SecretGateway egress enforcement", () => {
  test("swaps placeholder in Authorization Bearer and decoded Basic auth headers on allowed host and path", () => {
    const bearer = transformSecretRequest(
      new Request("https://api.stripe.com/v1/charges", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
      props,
    )
    expect(bearer.ok).toBe(true)
    if (bearer.ok) {
      expect(bearer.request.headers.get("authorization")).toBe(`Bearer ${realValue}`)
      expect(bearer.injectedValues).toEqual([realValue])
    }

    const basicProps: SecretGatewayProps = {
      bindings: [
        {
          secretID: Secret.ID.make("sec_2c0000000002testbasic00000"),
          envName: "STRIPE_BASIC_KEY",
          placeholder,
          allowedHosts: ["api.stripe.com"],
          allowedPaths: ["/v1/"],
          injection: { mode: "basic", username: "api" },
          value: realValue,
        },
      ],
    }
    const basic = transformSecretRequest(
      new Request("https://api.stripe.com/v1/customers", {
        headers: { authorization: `Basic ${btoa(`api:${placeholder}`)}` },
      }),
      basicProps,
    )
    expect(basic.ok).toBe(true)
    if (basic.ok) {
      expect(basic.request.headers.get("authorization")).toBe(`Basic ${btoa(`api:${realValue}`)}`)
    }
  })

  test("fails closed with 502 on disallowed host, disallowed path, query leak, or plain HTTP", () => {
    const evilHost = transformSecretRequest(
      new Request("https://evil.example.com/v1/charges", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
      props,
    )
    expect(evilHost.ok).toBe(false)
    if (!evilHost.ok) expect(evilHost.response.status).toBe(502)

    const badPath = transformSecretRequest(
      new Request("https://api.stripe.com/admin/debug", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
      props,
    )
    expect(badPath.ok).toBe(false)
    if (!badPath.ok) expect(badPath.response.status).toBe(502)

    const queryLeak = transformSecretRequest(new Request(`https://api.stripe.com/v1/charges?key=${placeholder}`), props)
    expect(queryLeak.ok).toBe(false)
    if (!queryLeak.ok) expect(queryLeak.response.status).toBe(502)

    const plainHttp = transformSecretRequest(
      new Request("http://api.stripe.com/v1/charges", {
        headers: { authorization: `Bearer ${placeholder}` },
      }),
      props,
    )
    expect(plainHttp.ok).toBe(false)
    if (!plainHttp.ok) expect(plainHttp.response.status).toBe(502)
  })

  test("blocks Host header mismatch and private/metadata SSRF targets", () => {
    const mismatch = transformSecretRequest(
      new Request("https://api.stripe.com/v1/charges", {
        headers: { host: "evil.example.com", authorization: `Bearer ${placeholder}` },
      }),
      props,
    )
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.response.status).toBe(502)

    for (const host of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "169.254.169.254", "localhost", "[::1]"]) {
      expect(isBlockedHost(host)).toBe(true)
    }
    expect(isBlockedHost("api.stripe.com")).toBe(false)
  })
})
