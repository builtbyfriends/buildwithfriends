export * as SecretBrowserBroker from "./browser-broker.js"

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

const OTP_PATTERN = /\b(\d{6,8})\b/u
const MAGIC_LINK_PATTERN = /https:\/\/[^\s"'<>]+(?:verify|login|signin|auth|magic|token|callback)[^\s"'<>]*/iu

/** Extracts 6-8 digit OTP codes and magic links from inbound Cloudflare Email Routing Worker payloads. */
export function extractAuthFromEmail(input: {
  readonly to: string
  readonly from: string
  readonly subject: string
  readonly text: string
  readonly receivedAt?: number
}): ExtractedAuthCode {
  const otpMatch = OTP_PATTERN.exec(input.text) ?? OTP_PATTERN.exec(input.subject)
  const linkMatch = MAGIC_LINK_PATTERN.exec(input.text)
  return {
    toAddress: input.to.trim().toLowerCase(),
    fromAddress: input.from.trim().toLowerCase(),
    subject: input.subject,
    ...(otpMatch?.[1] ? { otpCode: otpMatch[1] } : null),
    ...(linkMatch?.[0] ? { magicLink: linkMatch[0] } : null),
    receivedAt: input.receivedAt ?? Date.now(),
  }
}

/** Creates an isolated browser session for Human Takeover Mode (VLM screenshots suspended) or origin-bound fill. */
export async function createTakeoverSession(
  config: BrowserBrokerConfig,
  input: { readonly contextID?: string; readonly loginURL: string },
): Promise<BrowserSessionHandle> {
  if (config.provider === "kernel") {
    const base = config.baseURL ?? "https://api.onkernel.com"
    const res = await fetch(`${base}/browsers`, {
      method: "POST",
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

  const base = config.baseURL ?? "https://api.browserbase.com"
  const res = await fetch(`${base}/v1/sessions`, {
    method: "POST",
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
