import { describe, expect, test } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { SecretBrowserBroker } from "../src/secret/browser-broker.js"

describe("SecretBrowserBroker", () => {
  test("extracts OTP codes and magic links from inbound Cloudflare Email Routing payloads", () => {
    const parsed = SecretBrowserBroker.extractAuthFromEmail({
      to: "agent@bwf.chat",
      from: "noreply@linear.app",
      subject: "Sign in to Linear",
      text: "Your verification code is 739104. Or click https://linear.app/auth/magic?token=xyz123",
    })
    expect(parsed.otpCode).toBe("739104")
    expect(parsed.magicLink).toBe("https://linear.app/auth/magic?token=xyz123")
  })
})

propTest(
  "SecretBrowserBroker.extractAuthFromEmail extracts 6-8 digit OTPs and magic links without throwing",
  { profile: "pr" },
  property(gen.int(100_000, 999_999), gen.string({ minLength: 0, maxLength: 20, charset: "unicode" }), (otp, noise) => {
    const code = String(otp)
    const link = `https://auth.example.com/verify?token=abc${code}`
    const cleanNoise = noise.replaceAll(/\d/gu, "x")
    const extracted = SecretBrowserBroker.extractAuthFromEmail({
      to: "  User@Example.COM ",
      from: "NoReply@Example.COM",
      subject: "Sign in",
      text: `${cleanNoise} code: ${code} link: ${link} ${cleanNoise}`,
      receivedAt: 1_000,
    })
    expect(extracted.toAddress).toBe("user@example.com")
    expect(extracted.otpCode).toBe(code)
    expect(extracted.magicLink).toBe(link)
  }),
)
