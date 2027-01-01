export * as SecretBrowserBroker from "./browser-broker.js"

import { isBlockedHost } from "./gateway.js"

/**
 * Browser Credential Broker & Programmatic Inbox primitives:
 * - Third-party web logins via Kernel (`kernel.sh`) or Browserbase (never Cloudflare Browser Run for 3P WAF sites).
 * - Inbound passwordless magic-link / email OTP extraction from Cloudflare Email Routing Workers ($0 native).
 */

export interface BrowserBrokerConfig {
  readonly provider: "kernel" | "browserbase"
  readonly apiKey: string
  readonly projectID?: string
  readonly baseURL?: string
}

export interface BrowserSessionHandle {
  readonly provider: "kernel" | "browserbase"
  readonly sessionID: string
  readonly liveViewURL?: string
  readonly cdpURL?: string
}

export interface ExtractedAuthCode {
  readonly toAddress: string
  readonly fromAddress: string
  readonly subject: string
  readonly otpCode?: string
  readonly magicLink?: string
  readonly receivedAt: number
}

const MAX_EMAIL_TEXT_CHARS = 131_072
const OTP_PATTERN = /\b(\d{6,8})\b/u
const URL_CANDIDATE_PATTERN = /https:\/\/[^\s"'<>]+/giu
const TRAILING_PUNCTUATION_PATTERN = /[).,;:\]]+$/u
const AUTH_LINK_PATH_PATTERN = /(?:verify|login|signin|auth|magic|token|callback)/iu
const ADDR_SPEC_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/u

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function parseEmailAddress(raw: string, field: string): string {
  if (hasControlChar(raw) || raw.includes(",") || raw.includes(";")) {
    throw new Error(`Invalid ${field} email address.`)
  }
  const trimmed = raw.trim()
  const candidate =
    trimmed.includes("<") || trimmed.includes(">")
      ? (() => {
          const match = /^[^<>]*<([^<>]+)>$/u.exec(trimmed)
          if (!match?.[1]) throw new Error(`Invalid ${field} email address.`)
          return match[1].trim()
        })()
      : trimmed
  const normalized = candidate.toLowerCase()
  if (!ADDR_SPEC_PATTERN.test(normalized)) {
    throw new Error(`Invalid ${field} email address.`)
  }
  return normalized
}

function extractMagicLink(text: string): string | undefined {
  for (const match of text.matchAll(URL_CANDIDATE_PATTERN)) {
    const candidate = match[0].replace(TRAILING_PUNCTUATION_PATTERN, "")
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      continue
    }
    if (parsed.protocol !== "https:") continue
    if (parsed.username !== "" || parsed.password !== "") continue
    if (isBlockedHost(parsed.hostname)) continue
    if (!AUTH_LINK_PATH_PATTERN.test(`${parsed.pathname}${parsed.search}`)) continue
    return parsed.href
  }
  return undefined
}

function assertSafeHttpsURL(raw: string, field: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid ${field}: must be a valid HTTPS URL.`)
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Invalid ${field}: must use HTTPS.`)
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Invalid ${field}: URL userinfo is not allowed.`)
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`Invalid ${field}: host "${parsed.hostname}" is blocked.`)
  }
  return parsed
}

/** Extracts 6-8 digit OTP codes and magic links from inbound Cloudflare Email Routing Worker payloads. */
export function extractAuthFromEmail(input: {
  readonly to: string
  readonly from: string
  readonly subject: string
  readonly text: string
  readonly receivedAt?: number
}): ExtractedAuthCode {
  const toAddress = parseEmailAddress(input.to, "to")
  const fromAddress = parseEmailAddress(input.from, "from")
  const text = input.text.length > MAX_EMAIL_TEXT_CHARS ? input.text.slice(0, MAX_EMAIL_TEXT_CHARS) : input.text
  const otpMatch = OTP_PATTERN.exec(text) ?? OTP_PATTERN.exec(input.subject)
  const magicLink = extractMagicLink(text)
  return {
    toAddress,
    fromAddress,
    subject: input.subject,
    ...(otpMatch?.[1] ? { otpCode: otpMatch[1] } : null),
    ...(magicLink ? { magicLink } : null),
    receivedAt: input.receivedAt ?? Date.now(),
  }
}

/** Creates an isolated browser session for Human Takeover Mode (VLM screenshots suspended) or origin-bound fill. */
export async function createTakeoverSession(
  config: BrowserBrokerConfig,
  input: { readonly contextID?: string; readonly loginURL: string },
): Promise<BrowserSessionHandle> {
  assertSafeHttpsURL(input.loginURL, "loginURL")
  const defaultBase = config.provider === "kernel" ? "https://api.onkernel.com" : "https://api.browserbase.com"
  const base = assertSafeHttpsURL(config.baseURL ?? defaultBase, "baseURL").href.replace(/\/+$/u, "")

  if (config.provider === "kernel") {
    const res = await fetch(`${base}/browsers`, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        stealth: true,
        ...(input.contextID ? { profile: { name: input.contextID, save_changes: true } } : null),
      }),
    })
    if (!res.ok) throw new Error(`Kernel session create failed (${res.status}).`)
    const data = await res.json<{
      readonly session_id: string
      readonly browser_live_view_url?: string
      readonly cdp_ws_url?: string
    }>()
    return {
      provider: "kernel",
      sessionID: data.session_id,
      liveViewURL: data.browser_live_view_url,
      cdpURL: data.cdp_ws_url,
    }
  }

  const res = await fetch(`${base}/v1/sessions`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "x-bb-api-key": config.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      projectId: config.projectID,
      browserSettings: {
        logSession: false,
        recordSession: false,
        ...(input.contextID ? { context: { id: input.contextID, persist: true } } : null),
      },
    }),
  })
  if (!res.ok) throw new Error(`Browserbase session create failed (${res.status}).`)
  const data = await res.json<{ readonly id: string; readonly connectUrl?: string }>()
  return {
    provider: "browserbase",
    sessionID: data.id,
    cdpURL: data.connectUrl,
  }
}
