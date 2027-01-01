export * as SecretServer from "./server.js"

import { Option, Schema } from "effect"
import { SecretCrypto } from "./crypto.js"
import { handleBaseUrlReverseProxy } from "./gateway.js"
import { buildProviderCreateURL, findProvider, listProviders } from "./providers/index.js"
import { Secret } from "./schema.js"
import type { IntakeSpec, SecretActor, SecretVaultService } from "./vault.js"

const decodeSecretID = Schema.decodeUnknownOption(Secret.ID)
const decodeGrantID = Schema.decodeUnknownOption(Secret.GrantID)
const decodeSessionID = Schema.decodeUnknownOption(Secret.SessionID)
const decodeKind = Schema.decodeUnknownOption(Secret.Kind)
const decodeScope = Schema.decodeUnknownOption(Secret.Scope)
const decodeAlgorithm = Schema.decodeUnknownOption(Secret.PqAlgorithm)
const decodeStrategy = Schema.decodeUnknownOption(Secret.RotationStrategy)
const decodeCapabilities = Schema.decodeUnknownOption(Schema.Array(Secret.Capability))

type JsonMap = ReadonlyMap<string, unknown>

export interface SecretServerOptions {
  readonly vault: SecretVaultService
  readonly authenticate: (request: Request) => Promise<SecretActor | undefined> | SecretActor | undefined
  readonly publicBaseURL?: string
  readonly fetchImpl?: typeof fetch
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function toJsonMap(value: unknown): JsonMap {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map()
  return new Map(Object.entries(value))
}

async function readJsonBody(request: Request): Promise<JsonMap> {
  try {
    const raw: unknown = await request.json()
    return toJsonMap(raw)
  } catch {
    return new Map()
  }
}

function getStr(map: JsonMap, key: string): string | undefined {
  const val = map.get(key)
  return typeof val === "string" ? val : undefined
}

function getNum(map: JsonMap, key: string): number | undefined {
  const val = map.get(key)
  return typeof val === "number" ? val : undefined
}

const RFC9110_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const STRICT_HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u
const FORBIDDEN_INJECTION_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "cookie",
  "proxy-authorization",
  "te",
  "upgrade",
  "keep-alive",
  "expect",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "origin",
  "referer",
])
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000
const INTAKE_CSRF_COOKIE = "terces_intake_csrf"
const MCP_MAX_SESSION_TTL_SECONDS = 900
const MCP_MAX_SESSION_SECRETS = 5

function hasControlChars(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0")
}

function parseInjection(raw: unknown): Secret.Injection {
  const rec = toJsonMap(raw)
  const mode = getStr(rec, "mode")
  if (!mode) return { mode: "header", name: "Authorization", prefix: "Bearer " }
  if (mode === "header") {
    const name = getStr(rec, "name")?.trim()
    if (!name || !RFC9110_HEADER_TOKEN.test(name)) {
      throw new Error("injection.name must be a valid RFC 9110 header token.")
    }
    if (FORBIDDEN_INJECTION_HEADERS.has(name.toLowerCase()) || name.toLowerCase().startsWith("cf-")) {
      throw new Error(`injection.name "${name}" is a forbidden HTTP header.`)
    }
    const prefix = getStr(rec, "prefix")
    if (prefix !== undefined && hasControlChars(prefix)) {
      throw new Error("injection.prefix must not contain CR, LF, or NUL characters.")
    }
    return { mode: "header", name, ...(prefix !== undefined ? { prefix } : null) }
  }
  if (mode === "basic") {
    const username = getStr(rec, "username")?.trim()
    if (!username || hasControlChars(username) || username.includes(":")) {
      throw new Error("injection.username is required and must not contain ':', CR, LF, or NUL characters.")
    }
    return { mode: "basic", username }
  }
  if (mode === "browser_form") {
    const loginURL = getStr(rec, "login_url")
    const username = getStr(rec, "username")
    if (username && hasControlChars(username)) {
      throw new Error("injection.username must not contain CR, LF, or NUL characters.")
    }
    if (loginURL && username) return { mode: "browser_form", loginURL, username }
  }
  if (mode === "signing_oracle") {
    const rawAlgo = getStr(rec, "algorithm")
    const algorithm = rawAlgo === "ml-kem-768" || rawAlgo === "ed25519" ? rawAlgo : "ml-dsa-65"
    return { mode: "signing_oracle", algorithm }
  }
  return { mode: "none" }
}

function parseRotation(raw: unknown): Secret.Rotation | string {
  const rec = toJsonMap(raw)
  if (rec.size === 0) return "rotation object is required (provider, management_url, strategy, cadence_days)."
  const provider = (getStr(rec, "provider") ?? "").trim()
  const managementURL = (getStr(rec, "management_url") ?? getStr(rec, "managementURL") ?? "").trim()
  const strategyOpt = decodeStrategy(rec.get("strategy"))
  const cadenceDays = getNum(rec, "cadence_days") ?? getNum(rec, "cadenceDays") ?? 90
  if (!provider || !managementURL || Option.isNone(strategyOpt)) {
    return "rotation requires provider, management_url, and strategy (auto_api | auto_internal | manual_guided)."
  }
  const externalID = getStr(rec, "external_id")?.trim()
  const apiEndpoint = getStr(rec, "api_endpoint")?.trim()
  return {
    provider,
    managementURL,
    strategy: strategyOpt.value,
    cadenceDays,
    ...(externalID ? { externalID } : null),
    ...(apiEndpoint ? { apiEndpoint } : null),
  }
}

function parseStringArray(raw: unknown): Array<string> {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : []
}

function buildSandboxEnv(
  baseURL: string,
  sessionToken: string,
  bindings: ReadonlyArray<Omit<Secret.SandboxBinding, "value">>,
): Record<string, string> {
  const env: Record<string, string> = {}
  const cleanBase = baseURL.replace(/\/+$/u, "")
  for (const b of bindings) {
    const proxyBase = `${cleanBase}/p/${sessionToken}/${b.secretID}`
    env[b.envName] = b.placeholder
    env[`${b.envName}_PROXY_URL`] = proxyBase
    if (b.envName === "OPENAI_API_KEY") env.OPENAI_BASE_URL = `${proxyBase}/v1`
    if (b.envName === "ANTHROPIC_API_KEY") env.ANTHROPIC_BASE_URL = proxyBase
    if (b.envName === "STRIPE_SECRET_KEY") env.STRIPE_API_BASE = proxyBase
  }
  return env
}

interface CloudflareAccessJwk extends JsonWebKey {
  readonly kid?: string
}

export interface CloudflareAccessAuthConfig {
  readonly teamDomain: string
  readonly aud: string
  readonly fetchImpl?: typeof fetch
}

function decodeBase64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/")
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function createCsrfToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

function readCookie(request: Request, name: string): string | undefined {
  const raw = request.headers.get("cookie")
  if (!raw) return undefined
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key === name) return part.slice(idx + 1).trim()
  }
  return undefined
}

/**
 * Default authenticator supporting:
 * 1. Bearer token map (`tokens`: `{ "<token>": "alice@company.com" }`)
 * 2. Optional single admin token (`adminToken` + `adminEmail`)
 * 3. Cloudflare Access JWT verification (`cfAccess`: verifies `Cf-Access-Jwt-Assertion` RS256 against JWKS)
 *
 * Unsigned `Cf-Access-Authenticated-User-Email` headers are NEVER trusted alone.
 */
export function makeTokenAndAccessAuthenticator(config: {
  readonly tokens?: Readonly<Record<string, string>>
  readonly adminToken?: string
  readonly adminEmail?: string
  /** Deprecated: unsigned Cloudflare Access email headers are never trusted; use `cfAccess` instead. */
  readonly trustCloudflareAccess?: boolean
  readonly cfAccess?: CloudflareAccessAuthConfig
}): (request: Request) => Promise<SecretActor | undefined> {
  const textEncoder = new TextEncoder()
  const textDecoder = new TextDecoder()
  let jwksCache: { readonly keys: ReadonlyArray<CloudflareAccessJwk>; readonly fetchedAt: number } | undefined
  let lastJwksFetchAttemptAt = 0

  const rawTeamDomain = config.cfAccess?.teamDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//iu, "")
    .replace(/\/+$/u, "")
  const cleanTeamDomain =
    rawTeamDomain && STRICT_HOSTNAME_PATTERN.test(rawTeamDomain) && !rawTeamDomain.includes("..")
      ? rawTeamDomain
      : undefined
  const expectedAud = config.cfAccess?.aud.trim()
  const jwksFetch = config.cfAccess?.fetchImpl ?? fetch

  function isCloudflareAccessJwk(value: unknown): value is CloudflareAccessJwk {
    return typeof value === "object" && value !== null && !Array.isArray(value)
  }

  async function getAccessJwks(teamDomain: string, forceRefresh = false): Promise<ReadonlyArray<CloudflareAccessJwk>> {
    const now = Date.now()
    if (!forceRefresh && jwksCache && now - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS) {
      return jwksCache.keys
    }
    if (lastJwksFetchAttemptAt > 0 && now - lastJwksFetchAttemptAt < JWKS_REFRESH_COOLDOWN_MS) {
      return jwksCache?.keys ?? []
    }
    lastJwksFetchAttemptAt = now
    try {
      const res = await jwksFetch(`https://${teamDomain}/cdn-cgi/access/certs`)
      if (!res.ok) return jwksCache?.keys ?? []
      const rawBody: unknown = await res.json()
      const rawKeys = toJsonMap(rawBody).get("keys")
      const keys: ReadonlyArray<CloudflareAccessJwk> = Array.isArray(rawKeys)
        ? rawKeys.filter(isCloudflareAccessJwk)
        : []
      jwksCache = { keys, fetchedAt: now }
      return keys
    } catch {
      return jwksCache?.keys ?? []
    }
  }

  async function verifyCloudflareAccessJwt(jwt: string): Promise<SecretActor | undefined> {
    if (!cleanTeamDomain || !expectedAud) return undefined
    try {
      const parts = jwt.split(".")
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return undefined
      const [headerB64, payloadB64, sigB64] = parts
      const headerMap = toJsonMap(JSON.parse(textDecoder.decode(decodeBase64UrlToBytes(headerB64))))
      if (getStr(headerMap, "alg") !== "RS256") return undefined
      const kid = getStr(headerMap, "kid")
      if (!kid) return undefined

      let keys = await getAccessJwks(cleanTeamDomain)
      let jwk = keys.find((k) => k.kid === kid)
      if (!jwk) {
        keys = await getAccessJwks(cleanTeamDomain, true)
        jwk = keys.find((k) => k.kid === kid)
      }
      if (!jwk) return undefined

      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      )
      const sigBytes = decodeBase64UrlToBytes(sigB64)
      const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`)
      const verified = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        cryptoKey,
        toArrayBuffer(sigBytes),
        toArrayBuffer(signingInput),
      )
      if (!verified) return undefined

      const payloadMap = toJsonMap(JSON.parse(textDecoder.decode(decodeBase64UrlToBytes(payloadB64))))
      const iss = getStr(payloadMap, "iss")
      if (iss !== `https://${cleanTeamDomain}`) return undefined

      const rawAud = payloadMap.get("aud")
      const audValid =
        typeof rawAud === "string"
          ? rawAud === expectedAud
          : Array.isArray(rawAud) && rawAud.some((item) => item === expectedAud)
      if (!audValid) return undefined

      const nowSec = Math.floor(Date.now() / 1000)
      const exp = getNum(payloadMap, "exp")
      if (exp === undefined || exp <= nowSec) return undefined
      const nbf = getNum(payloadMap, "nbf")
      if (nbf !== undefined && nbf > nowSec) return undefined

      const email = getStr(payloadMap, "email")?.trim().toLowerCase()
      if (!email) return undefined
      return { userID: `usr_${email}`, email }
    } catch {
      return undefined
    }
  }

  return async (request) => {
    const auth = request.headers.get("authorization")
    if (auth && auth.toLowerCase().startsWith("bearer ")) {
      const token = auth.slice(7).trim()
      if (token.length >= 8) {
        let matchedEmail: string | undefined
        let isAdmin = false
        if (config.adminToken && config.adminToken.length >= 8) {
          if (SecretCrypto.constantTimeEqual(token, config.adminToken)) {
            matchedEmail = (config.adminEmail ?? "admin@local").trim().toLowerCase()
            isAdmin = true
          }
        }
        if (config.tokens) {
          for (const [candidate, email] of Object.entries(config.tokens)) {
            if (candidate.length < 8) continue
            const cleanEmail = email.trim().toLowerCase()
            if (!cleanEmail) continue
            if (SecretCrypto.constantTimeEqual(token, candidate) && matchedEmail === undefined) {
              matchedEmail = cleanEmail
            }
          }
        }
        if (matchedEmail) {
          return {
            userID: `usr_${matchedEmail}`,
            email: matchedEmail,
            ...(isAdmin ? { isAdmin: true } : null),
          }
        }
      }
    }

    if (cleanTeamDomain && expectedAud) {
      const jwt = request.headers.get("cf-access-jwt-assertion")?.trim()
      if (jwt) {
        return verifyCloudflareAccessJwt(jwt)
      }
    }

    return undefined
  }
}

function formatInjectionSummary(injection: Secret.Injection): string {
  switch (injection.mode) {
    case "header":
      return injection.prefix
        ? `header (${injection.name}, prefix: ${JSON.stringify(injection.prefix)})`
        : `header (${injection.name})`
    case "basic":
      return `basic (Authorization, username: ${injection.username})`
    case "browser_form":
      return `browser_form (username: ${injection.username}, login URL: ${injection.loginURL})`
    case "signing_oracle":
      return `signing_oracle (${injection.algorithm})`
    case "none":
      return "none"
  }
}

function renderIntakeHtml(token: string, spec: IntakeSpec, csrfToken: string): string {
  const hosts = spec.allowedHosts.map((h) => `<code>${escapeHtml(h)}</code>`).join(", ")
  const injectionSummary = formatInjectionSummary(spec.injection)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Blind Secret Intake — ${escapeHtml(spec.name)}</title>
  <style>
    body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 520px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; }
    .warning { background: #fef3c7; border: 1px solid #f59e0b; border-radius: 8px; padding: 12px; margin: 12px 0; font-size: 13px; color: #92400e; line-height: 1.5; }
    label { display: block; font-size: 13px; font-weight: 600; margin-top: 12px; }
    input, button { width: 100%; box-sizing: border-box; padding: 10px 12px; margin-top: 6px; border-radius: 8px; font-size: 14px; }
    input { border: 1px solid #d1d5db; }
    button { background: #111; color: #fff; border: 0; font-weight: 600; cursor: pointer; margin-top: 16px; }
    .meta { font-size: 13px; color: #4b5563; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Store <code>${escapeHtml(spec.name)}</code></h2>
    <div class="warning">
      <strong>Verify Allowed Hosts Before Submitting:</strong><br/>
      This secret will ONLY be transmitted to the following exact host(s): ${hosts}
    </div>
    <p class="meta">
      Kind: <code>${escapeHtml(spec.kind)}</code><br/>
      Allowed hosts: ${hosts}<br/>
      Injection: <code>${escapeHtml(injectionSummary)}</code><br/>
      Rotation URL: <code>${escapeHtml(spec.rotation.managementURL)}</code>
    </p>
    <form method="POST" action="/intake/${encodeURIComponent(token)}">
      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}" />
      <label for="value">Secret value (sealed directly into vault; never shown to agents)</label>
      <input id="value" name="value" type="password" autocomplete="off" required />
      <button type="submit">Seal into Vault</button>
    </form>
  </div>
</body>
</html>`
}

const MCP_TOOLS = [
  {
    name: "secret_find",
    description:
      "Search secret and config metadata by name/provider. Real secrets never return raw values; non-secret kind='config' entries include their readable value.",
    inputSchema: {
      type: "object",
      properties: { queries: { type: "array", items: { type: "string" } } },
      required: ["queries"],
    },
  },
  {
    name: "config_get",
    description: "Read a non-secret config value (kind='config') by name or ID. Refuses real secrets.",
    inputSchema: {
      type: "object",
      properties: {
        id_or_name: { type: "string", description: "Config name (e.g. CLOUDFLARE_ACCOUNT_ID) or sec_... ID" },
      },
      required: ["id_or_name"],
    },
  },
  {
    name: "config_set",
    description:
      "Create or update a non-secret config value (kind='config') readable by agents. Rejects secret-like values and never overwrites real secrets.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Config name (e.g. CLOUDFLARE_ACCOUNT_ID)" },
        value: { type: "string", description: "Public/non-secret value" },
        scope: { type: "string", enum: ["personal", "space"] },
        notes: { type: "string" },
        share_with_emails: { type: "array", items: { type: "string" } },
      },
      required: ["name", "value"],
    },
  },
  {
    name: "secret_generate",
    description: "Generate a post-quantum secret inside the vault boundary and return only its handle + public key.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        kind: { type: "string" },
        algorithm: { type: "string" },
        allowed_hosts: { type: "array", items: { type: "string" } },
        rotation: { type: "object" },
      },
      required: ["name", "allowed_hosts", "rotation"],
    },
  },
  {
    name: "secret_request_input",
    description: "Create a single-use blind intake URL so a human can seal a secret directly into the vault.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        kind: { type: "string" },
        allowed_hosts: { type: "array", items: { type: "string" } },
        rotation: { type: "object" },
      },
      required: ["name", "allowed_hosts", "rotation"],
    },
  },
  {
    name: "secret_create_session",
    description:
      "Mint a short-lived (max 15 min) remote sandbox session with placeholders and Base-URL reverse proxy URLs. Requires exact sec_... IDs.",
    inputSchema: {
      type: "object",
      properties: {
        secret_ids: { type: "array", items: { type: "string" } },
        ttl_seconds: { type: "number" },
        label: { type: "string" },
      },
      required: ["secret_ids"],
    },
  },
  {
    name: "secret_audit",
    description: "Audit overdue rotations, duplicate names, and static vs dynamic credentials.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "secret_provider_guide",
    description:
      "Return provider metadata (prefilled create URL with query params, required scopes, create/rotate/revoke steps, verify command) for a provider id or env var name, or list all known providers when query is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Provider id (e.g. cloudflare, apple, github) or env var (e.g. CLOUDFLARE_API_TOKEN)",
        },
        name: { type: "string", description: "Optional token label to prefill in the create URL query params" },
        scopes: {
          type: "array",
          items: { type: "string" },
          description: "Optional scopes to prefill in the create URL query params",
        },
        account_id: { type: "string", description: "Optional provider account ID to prefill in the create URL" },
      },
    },
  },
]

/** Creates a pure Web Fetch handler usable in Cloudflare Workers, Durable Objects, or `Bun.serve`. */
export function makeSecretServer(options: SecretServerOptions): (request: Request) => Promise<Response> {
  const { vault, authenticate, fetchImpl = fetch } = options

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const baseURL = options.publicBaseURL ?? `${url.protocol}//${url.host}`

    if (request.method === "GET" && url.pathname === "/health") {
      return json(200, { ok: true, service: "terces" })
    }

    // 1. Remote sandbox Base-URL reverse proxy: /p/<sessionToken>/<secretID>/<upstreamPath...>
    const proxyMatch = /^\/p\/([^/]+)\/(sec_[a-z0-9]+)(?:\/(.*))?$/u.exec(url.pathname)
    if (proxyMatch && proxyMatch[1] && proxyMatch[2]) {
      let sessionToken: string
      let secretID: Secret.ID
      try {
        sessionToken = decodeURIComponent(proxyMatch[1])
        const idOpt = decodeSecretID(proxyMatch[2])
        if (Option.isNone(idOpt)) {
          return json(400, { ok: false, error: "Invalid secret ID in proxy path." })
        }
        secretID = idOpt.value
      } catch {
        return json(400, { ok: false, error: "Malformed proxy URL encoding." })
      }
      const upstreamPath = proxyMatch[3] ?? ""
      try {
        const resolved = await vault.resolveSandboxSession(sessionToken, secretID)
        if (!resolved) {
          return json(401, { ok: false, error: "Invalid, expired, or revoked sandbox session token." })
        }
        return await handleBaseUrlReverseProxy(
          request,
          secretID,
          upstreamPath,
          { bindings: resolved.bindings },
          fetchImpl,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = /denied|forbidden|not authorized|capability|scope/iu.test(message) ? 403 : 400
        return json(status, { ok: false, error: message })
      }
    }

    // 2. Blind intake HTML + form submission (unauthenticated token-bound single-use link)
    const intakeMatch = /^\/intake\/([^/]+)$/u.exec(url.pathname)
    if (intakeMatch && intakeMatch[1]) {
      let token: string
      try {
        token = decodeURIComponent(intakeMatch[1])
      } catch {
        return json(400, { ok: false, error: "Malformed intake token encoding." })
      }
      if (request.method === "GET") {
        const row = await vault.getIntake(token)
        if (!row) return new Response("Intake link invalid or expired.", { status: 404 })
        const csrfToken = createCsrfToken()
        const secureAttr = url.protocol === "https:" ? "; Secure" : ""
        return new Response(renderIntakeHtml(token, row.spec, csrfToken), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "x-frame-options": "DENY",
            "referrer-policy": "same-origin",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
            "cache-control": "no-store",
            "set-cookie": `${INTAKE_CSRF_COOKIE}=${csrfToken}; Path=/intake; HttpOnly; SameSite=Strict; Max-Age=900${secureAttr}`,
          },
        })
      }
      if (request.method === "POST") {
        try {
          const origin = request.headers.get("origin")
          if (origin !== null && origin !== url.origin) {
            return json(403, { ok: false, error: "Cross-origin intake submission rejected." })
          }
          const secFetchSite = request.headers.get("sec-fetch-site")?.toLowerCase()
          if (secFetchSite !== undefined && secFetchSite !== "same-origin" && secFetchSite !== "none") {
            return json(403, { ok: false, error: "Cross-site intake submission rejected." })
          }

          const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
          let value: string
          if (contentType === "application/json") {
            const body = await readJsonBody(request)
            value = getStr(body, "value") ?? ""
          } else {
            if (secFetchSite !== undefined && secFetchSite !== "same-origin") {
              return json(403, { ok: false, error: "Form intake submission requires same-origin request." })
            }
            const form = await request.formData()
            const cookieCsrf = readCookie(request, INTAKE_CSRF_COOKIE) ?? ""
            const rawCsrf = form.get("_csrf")
            const formCsrf = typeof rawCsrf === "string" ? rawCsrf : ""
            if (!cookieCsrf || !formCsrf || !SecretCrypto.constantTimeEqual(cookieCsrf, formCsrf)) {
              return json(403, { ok: false, error: "Invalid or missing CSRF token." })
            }
            const raw = form.get("value")
            value = typeof raw === "string" ? raw : ""
          }
          const completed = await vault.completeIntake({ token, value })
          return json(200, { ok: true, metadata: completed.metadata, verified: true })
        } catch (error) {
          return json(400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }
    }

    // 3. Authenticated endpoints (Cloudflare Access or Bearer token)
    const actor = await authenticate(request)
    if (!actor) {
      return json(401, { ok: false, error: "Unauthorized. Provide a Bearer token or sign in via Cloudflare Access." })
    }

    if (request.method === "GET" && url.pathname === "/api/me") {
      return json(200, { ok: true, actor })
    }

    // CSRF protection for all authenticated POST routes (/api/* and /mcp):
    // Require application/json (forces browser CORS preflight) and validate Origin / Sec-Fetch-Site when present.
    if (request.method === "POST") {
      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
      if (contentType !== "application/json") {
        return json(415, { ok: false, error: "Content-Type must be application/json." })
      }
      const originHeader = request.headers.get("origin")
      if (originHeader && originHeader !== url.origin) {
        return json(403, { ok: false, error: "Cross-origin POST request rejected." })
      }
      const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase()
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return json(403, { ok: false, error: "Cross-site POST request rejected." })
      }
    }

    try {
      if (request.method === "POST" && url.pathname === "/api/secrets/find") {
        const body = await readJsonBody(request)
        return json(200, await vault.find({ actor, queries: parseStringArray(body.get("queries")) }))
      }

      if (request.method === "POST" && url.pathname === "/api/config/get") {
        const body = await readJsonBody(request)
        const idOrName = getStr(body, "id_or_name") ?? getStr(body, "name") ?? getStr(body, "id") ?? ""
        return json(200, await vault.getConfig({ actor, idOrName }))
      }

      if (request.method === "POST" && url.pathname === "/api/config/set") {
        const body = await readJsonBody(request)
        const scopeOpt = decodeScope(body.get("scope") ?? "personal")
        if (Option.isNone(scopeOpt)) return json(400, { ok: false, error: "Invalid scope." })
        const notes = getStr(body, "notes")
        const force = body.get("force") === true
        return json(
          200,
          await vault.setConfig({
            actor,
            scope: scopeOpt.value,
            name: getStr(body, "name") ?? "",
            value: getStr(body, "value") ?? "",
            ...(notes !== undefined ? { notes } : null),
            shareWithEmails: parseStringArray(body.get("share_with_emails")),
            ...(force ? { force: true } : null),
          }),
        )
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/create") {
        const body = await readJsonBody(request)
        const kindOpt = decodeKind(body.get("kind") ?? "api_key")
        const scopeOpt = decodeScope(body.get("scope") ?? "personal")
        if (Option.isNone(kindOpt) || Option.isNone(scopeOpt)) {
          return json(400, { ok: false, error: "Invalid kind or scope." })
        }
        const isConfig = Secret.isConfigKind(kindOpt.value)
        const rawRotation = body.get("rotation")
        const rotation =
          isConfig && rawRotation === undefined
            ? {
                provider: "config",
                managementURL: "https://terces.local/config",
                strategy: "manual_guided" as const,
                cadenceDays: 3650,
              }
            : parseRotation(rawRotation)
        if (typeof rotation === "string") {
          return json(400, { ok: false, error: rotation })
        }
        const notes = getStr(body, "notes")
        const force = body.get("force") === true
        const created = await vault.create({
          actor,
          scope: scopeOpt.value,
          name: getStr(body, "name") ?? "",
          kind: kindOpt.value,
          value: getStr(body, "value") ?? "",
          allowedHosts: parseStringArray(body.get("allowed_hosts")),
          injection:
            isConfig && body.get("injection") === undefined ? { mode: "none" } : parseInjection(body.get("injection")),
          rotation,
          ...(notes ? { notes } : null),
          shareWithEmails: parseStringArray(body.get("share_with_emails")),
          ...(force ? { force: true } : null),
        })
        return json(200, created)
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/generate") {
        const body = await readJsonBody(request)
        const kindOpt = decodeKind(body.get("kind") ?? "symmetric_key")
        const scopeOpt = decodeScope(body.get("scope") ?? "personal")
        const algoOpt = decodeAlgorithm(body.get("algorithm") ?? "csprng-256-base64url")
        const rotation = parseRotation(body.get("rotation"))
        if (
          Option.isNone(kindOpt) ||
          Option.isNone(scopeOpt) ||
          Option.isNone(algoOpt) ||
          typeof rotation === "string"
        ) {
          return json(400, {
            ok: false,
            error: typeof rotation === "string" ? rotation : "Invalid generate parameters.",
          })
        }
        const notes = getStr(body, "notes")
        const generated = await vault.generate({
          actor,
          scope: scopeOpt.value,
          name: getStr(body, "name") ?? "",
          kind: kindOpt.value,
          algorithm: algoOpt.value,
          allowedHosts: parseStringArray(body.get("allowed_hosts")),
          injection: parseInjection(body.get("injection")),
          rotation,
          ...(notes ? { notes } : null),
          shareWithEmails: parseStringArray(body.get("share_with_emails")),
        })
        return json(200, generated)
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/share") {
        const body = await readJsonBody(request)
        const idOpt = decodeSecretID(body.get("secret_id"))
        if (Option.isNone(idOpt)) return json(400, { ok: false, error: "Invalid secret_id." })
        const granteeEmail = getStr(body, "grantee_email")
        const granteeTenantID = getStr(body, "grantee_tenant_id")
        const granteeAgentID = getStr(body, "grantee_agent_id")
        const capsOpt = decodeCapabilities(body.get("capabilities"))
        const expiresAt = getNum(body, "expires_at")
        const grant = await vault.share({
          actor,
          secretID: idOpt.value,
          ...(granteeEmail ? { granteeEmail } : null),
          ...(granteeTenantID ? { granteeTenantID } : null),
          ...(granteeAgentID ? { granteeAgentID } : null),
          ...(Option.isSome(capsOpt) ? { capabilities: capsOpt.value } : null),
          ...(expiresAt !== undefined ? { expiresAt } : null),
        })
        return json(200, { grant })
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/revoke-grant") {
        const body = await readJsonBody(request)
        const idOpt = decodeGrantID(body.get("grant_id"))
        if (Option.isNone(idOpt)) return json(400, { ok: false, error: "Invalid grant_id." })
        return json(200, await vault.revokeGrant({ actor, grantID: idOpt.value }))
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/revoke-access") {
        const body = await readJsonBody(request)
        const idOpt = decodeSecretID(body.get("secret_id"))
        const granteeEmail = getStr(body, "grantee_email")
        if (Option.isNone(idOpt) || !granteeEmail) {
          return json(400, { ok: false, error: "Send a valid secret_id and grantee_email." })
        }
        return json(200, await vault.revokeAccess({ actor, secretID: idOpt.value, granteeEmail }))
      }

      // Real values, only for an account with its own "reveal" grants. Deliberately not an MCP tool.
      if (request.method === "POST" && url.pathname === "/api/secrets/reveal") {
        const body = await readJsonBody(request)
        const ownerEmail = getStr(body, "owner")
        const rawNames = body.get("names")
        const names = parseStringArray(rawNames)
        // A name that can't be read must fail the request, not go missing from the answer.
        if (!ownerEmail || names.length === 0 || !Array.isArray(rawNames) || names.length !== rawNames.length) {
          return json(400, { ok: false, error: "Send owner (an email) and names (a list of secret names)." })
        }
        return json(200, { secrets: await vault.reveal({ actor, ownerEmail, names }) })
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/push-cloudflare") {
        const body = await readJsonBody(request)
        const accountID = getStr(body, "account_id") ?? ""
        const workerName = getStr(body, "worker") ?? ""
        const cfTokenSecret = getStr(body, "cf_token_secret")
        const rawSecrets = body.get("secrets")
        if (!Array.isArray(rawSecrets) || rawSecrets.length === 0) {
          return json(400, { ok: false, error: "Send account_id, worker, and a non-empty secrets array." })
        }
        const secrets: Array<{ readonly secret: string; readonly bindingName?: string }> = []
        for (const entry of rawSecrets) {
          if (typeof entry === "string" && entry.trim()) {
            const sep = entry.indexOf(":")
            if (sep > 0) {
              secrets.push({ secret: entry.slice(0, sep).trim(), bindingName: entry.slice(sep + 1).trim() })
            } else {
              secrets.push({ secret: entry.trim() })
            }
          } else {
            const rec = toJsonMap(entry)
            const secret = getStr(rec, "secret")?.trim()
            const bindingName = getStr(rec, "binding_name")?.trim() ?? getStr(rec, "bindingName")?.trim()
            if (!secret) {
              return json(400, {
                ok: false,
                error: "Each secrets entry must be a string or { secret, binding_name? }.",
              })
            }
            secrets.push({ secret, ...(bindingName ? { bindingName } : null) })
          }
        }
        const result = await vault.pushCloudflareSecrets({
          actor,
          accountID,
          workerName,
          secrets,
          ...(cfTokenSecret ? { cfTokenSecret } : null),
          fetchImpl,
        })
        return json(200, { ok: true, ...result })
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/compare") {
        const body = await readJsonBody(request)
        const idOpt = decodeSecretID(body.get("secret_id"))
        if (Option.isNone(idOpt)) return json(400, { ok: false, error: "Invalid secret_id." })
        return json(
          200,
          await vault.compare({ actor, secretID: idOpt.value, candidateValue: getStr(body, "value") ?? "" }),
        )
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/rotate") {
        const body = await readJsonBody(request)
        const idOpt = decodeSecretID(body.get("secret_id"))
        if (Option.isNone(idOpt)) return json(400, { ok: false, error: "Invalid secret_id." })
        const newValue = getStr(body, "new_value")
        const algoOpt = body.get("algorithm") ? decodeAlgorithm(body.get("algorithm")) : Option.none()
        return json(
          200,
          await vault.rotate({
            actor,
            secretID: idOpt.value,
            ...(newValue !== undefined ? { newValue } : null),
            ...(Option.isSome(algoOpt) ? { algorithm: algoOpt.value } : null),
          }),
        )
      }

      if (request.method === "GET" && url.pathname === "/api/secrets/audit") {
        return json(200, await vault.audit({ actor }))
      }

      if (request.method === "POST" && url.pathname === "/api/secrets/intake") {
        const body = await readJsonBody(request)
        const kindOpt = decodeKind(body.get("kind") ?? "api_key")
        const scopeOpt = decodeScope(body.get("scope") ?? "personal")
        const rotation = parseRotation(body.get("rotation"))
        if (Option.isNone(kindOpt) || Option.isNone(scopeOpt) || typeof rotation === "string") {
          return json(400, { ok: false, error: typeof rotation === "string" ? rotation : "Invalid intake spec." })
        }
        const notes = getStr(body, "notes")
        const intake = await vault.createIntake({
          actor,
          scope: scopeOpt.value,
          spec: {
            name: getStr(body, "name") ?? "",
            kind: kindOpt.value,
            allowedHosts: parseStringArray(body.get("allowed_hosts")),
            injection: parseInjection(body.get("injection")),
            rotation,
            ...(notes ? { notes } : null),
            shareWithEmails: parseStringArray(body.get("share_with_emails")),
          },
        })
        return json(200, {
          ...intake,
          intakeURL: `${baseURL.replace(/\/+$/u, "")}/intake/${encodeURIComponent(intake.token)}`,
        })
      }

      // Remote Sandbox Sessions API
      if (request.method === "POST" && url.pathname === "/api/sessions") {
        const body = await readJsonBody(request)
        const rawIDs = parseStringArray(body.get("secret_ids"))
        const secretIDs: Array<Secret.ID> = []
        for (const raw of rawIDs) {
          const idOpt = decodeSecretID(raw)
          if (Option.isSome(idOpt)) {
            secretIDs.push(idOpt.value)
          } else {
            const found = await vault.find({ actor, queries: [raw] })
            const exact = found.matches.find((m) => m.name.toLowerCase() === raw.toLowerCase())
            if (!exact) return json(404, { ok: false, error: `Secret "${raw}" not found.` })
            secretIDs.push(exact.id)
          }
        }
        const ttlSeconds = getNum(body, "ttl_seconds")
        const label = getStr(body, "label")
        const created = await vault.createSandboxSession({
          actor,
          secretIDs,
          ...(ttlSeconds !== undefined ? { ttlSeconds } : null),
          ...(label ? { label } : null),
        })
        return json(200, {
          session: created.session,
          token: created.token,
          bindings: created.bindings,
          env: buildSandboxEnv(baseURL, created.token, created.bindings),
        })
      }

      if (request.method === "GET" && url.pathname === "/api/sessions") {
        return json(200, { sessions: await vault.listSandboxSessions({ actor }) })
      }

      const revokeSessionMatch = /^\/api\/sessions\/([^/]+)\/revoke$/u.exec(url.pathname)
      if (request.method === "POST" && revokeSessionMatch && revokeSessionMatch[1]) {
        const idOpt = decodeSessionID(revokeSessionMatch[1])
        if (Option.isNone(idOpt)) return json(400, { ok: false, error: "Invalid session ID." })
        return json(200, { session: await vault.revokeSandboxSession({ actor, sessionID: idOpt.value }) })
      }

      // Standalone MCP 2025-11-25 JSON-RPC endpoint
      if (request.method === "POST" && url.pathname === "/mcp") {
        const body = await readJsonBody(request)
        const rawRpcID = body.get("id")
        const rpcID = typeof rawRpcID === "string" || typeof rawRpcID === "number" ? rawRpcID : null
        const method = getStr(body, "method") ?? ""
        if (method === "initialize") {
          return json(200, {
            jsonrpc: "2.0",
            id: rpcID,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "terces", version: "0.1.0" },
            },
          })
        }
        if (method === "tools/list") {
          return json(200, { jsonrpc: "2.0", id: rpcID, result: { tools: MCP_TOOLS } })
        }
        if (method === "tools/call") {
          const mcpActor: SecretActor = { ...actor, agentID: actor.agentID ?? `mcp:${actor.email}` }
          const params = toJsonMap(body.get("params"))
          const toolName = getStr(params, "name") ?? ""
          const toolArgs = toJsonMap(params.get("arguments"))
          let payload: unknown
          if (toolName === "secret_find") {
            const queries = parseStringArray(toolArgs.get("queries"))
            if (queries.length === 0) throw new Error("queries must be a non-empty array of search terms.")
            payload = await vault.find({ actor: mcpActor, queries })
          } else if (toolName === "config_get") {
            const idOrName = getStr(toolArgs, "id_or_name") ?? getStr(toolArgs, "name") ?? ""
            if (!idOrName.trim()) throw new Error("id_or_name is required.")
            payload = await vault.getConfig({ actor: mcpActor, idOrName })
          } else if (toolName === "config_set") {
            const scopeOpt = decodeScope(toolArgs.get("scope") ?? "personal")
            if (Option.isNone(scopeOpt)) throw new Error("Invalid scope.")
            const notes = getStr(toolArgs, "notes")
            payload = await vault.setConfig({
              actor: mcpActor,
              scope: scopeOpt.value,
              name: getStr(toolArgs, "name") ?? "",
              value: getStr(toolArgs, "value") ?? "",
              ...(notes !== undefined ? { notes } : null),
              shareWithEmails: parseStringArray(toolArgs.get("share_with_emails")),
            })
          } else if (toolName === "secret_audit") {
            payload = await vault.audit({ actor: mcpActor })
          } else if (toolName === "secret_generate") {
            const rotation = parseRotation(toolArgs.get("rotation"))
            if (typeof rotation === "string") throw new Error(rotation)
            const kindOpt = decodeKind(toolArgs.get("kind") ?? "symmetric_key")
            const algoOpt = decodeAlgorithm(toolArgs.get("algorithm") ?? "csprng-256-base64url")
            if (Option.isNone(kindOpt) || Option.isNone(algoOpt)) throw new Error("Invalid kind or algorithm.")
            payload = await vault.generate({
              actor: mcpActor,
              scope: "personal",
              name: getStr(toolArgs, "name") ?? "",
              kind: kindOpt.value,
              algorithm: algoOpt.value,
              allowedHosts: parseStringArray(toolArgs.get("allowed_hosts")),
              injection: parseInjection(toolArgs.get("injection")),
              rotation,
            })
          } else if (toolName === "secret_request_input") {
            const rotation = parseRotation(toolArgs.get("rotation"))
            if (typeof rotation === "string") throw new Error(rotation)
            const kindOpt = decodeKind(toolArgs.get("kind") ?? "api_key")
            if (Option.isNone(kindOpt)) throw new Error("Invalid kind.")
            const intake = await vault.createIntake({
              actor: mcpActor,
              scope: "personal",
              spec: {
                name: getStr(toolArgs, "name") ?? "",
                kind: kindOpt.value,
                allowedHosts: parseStringArray(toolArgs.get("allowed_hosts")),
                injection: parseInjection(toolArgs.get("injection")),
                rotation,
              },
            })
            payload = {
              ...intake,
              intakeURL: `${baseURL.replace(/\/+$/u, "")}/intake/${encodeURIComponent(intake.token)}`,
            }
          } else if (toolName === "secret_create_session") {
            const rawIDs = parseStringArray(toolArgs.get("secret_ids"))
            if (rawIDs.length === 0) throw new Error("secret_ids must be a non-empty array of sec_... IDs.")
            if (rawIDs.length > MCP_MAX_SESSION_SECRETS) {
              throw new Error(`MCP sessions may request at most ${MCP_MAX_SESSION_SECRETS} secrets at a time.`)
            }
            const ids: Array<Secret.ID> = []
            for (const raw of rawIDs) {
              const idOpt = decodeSecretID(raw)
              if (Option.isNone(idOpt)) {
                throw new Error(`Invalid secret_id "${raw}". MCP requires exact sec_... IDs.`)
              }
              ids.push(idOpt.value)
            }
            const rawTtl = getNum(toolArgs, "ttl_seconds")
            const ttlSeconds =
              rawTtl !== undefined
                ? Math.min(Math.max(1, rawTtl), MCP_MAX_SESSION_TTL_SECONDS)
                : MCP_MAX_SESSION_TTL_SECONDS
            const label = getStr(toolArgs, "label")
            const created = await vault.createSandboxSession({
              actor: mcpActor,
              secretIDs: ids,
              ttlSeconds,
              ...(label ? { label } : null),
            })
            payload = {
              session: created.session,
              token: created.token,
              env: buildSandboxEnv(baseURL, created.token, created.bindings),
            }
          } else if (toolName === "secret_provider_guide") {
            const query = getStr(toolArgs, "query")?.trim()
            if (!query) {
              payload = {
                providers: listProviders().map((p) => ({
                  id: p.id,
                  displayName: p.displayName,
                  commonEnvVars: p.commonEnvVars,
                  strategy: p.strategy,
                  createURL: p.urls.create,
                  managementURL: p.urls.management,
                })),
              }
            } else {
              const provider = findProvider(query)
              if (!provider) {
                throw new Error(
                  `Unknown provider or env var "${query}". Known providers: ${listProviders()
                    .map((p) => p.id)
                    .join(", ")}`,
                )
              }
              const nameOpt = getStr(toolArgs, "name")
              const scopesOpt = parseStringArray(toolArgs.get("scopes"))
              const accountOpt = getStr(toolArgs, "account_id")
              const resolvedCreateURL = buildProviderCreateURL(provider, {
                ...(nameOpt ? { name: nameOpt } : null),
                ...(scopesOpt.length > 0 ? { scopes: scopesOpt } : null),
                ...(accountOpt ? { accountId: accountOpt } : null),
              })
              payload = {
                ...provider,
                envPattern: provider.envPattern.source,
                resolvedCreateURL,
              }
            }
          } else {
            return json(200, {
              jsonrpc: "2.0",
              id: rpcID,
              error: { code: -32601, message: `Unknown tool: ${toolName}` },
            })
          }
          return json(200, {
            jsonrpc: "2.0",
            id: rpcID,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
          })
        }
        return json(200, {
          jsonrpc: "2.0",
          id: rpcID,
          error: { code: -32601, message: `Unsupported MCP method: ${method}` },
        })
      }

      return json(404, { ok: false, error: `Not found: ${request.method} ${url.pathname}` })
    } catch (error) {
      return json(400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
}
