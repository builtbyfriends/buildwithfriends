import { SecretCrypto } from "./crypto.js"
import type { Secret } from "./schema.js"

/**
 * Generalized phantom-token egress proxy for remote sandboxes and Workers.
 *
 * Sandboxes receive opaque `terces_sec_<rand>` placeholders in their environment—never raw secrets.
 * Outbound HTTPS traffic is routed either through the explicit Base-URL reverse proxy
 * (`/p/<session>/<secret_id>/<path>`) or intercepted via `interceptOutboundHttps`.
 *
 * Security invariants:
 * - Fail-closed HTTP 502 if any placeholder appears in a URL query string or disallowed host.
 * - Rejects RFC1918, loopback, link-local, and cloud-metadata IP literals.
 * - Verifies Host header matches the target URL hostname.
 * - Uses `redirect: "manual"` so injected credentials never follow cross-origin redirects.
 * - Scrubs any echoed secret bytes from upstream text/JSON responses.
 */

export interface SecretGatewayProps {
  readonly bindings: ReadonlyArray<Secret.SandboxBinding>
}

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024 // 10 MiB
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const FORBIDDEN_PATH_PATTERN = /\.\.|%2e|%2f|%5c|\\|\0/iu

const STRIPPED_PROXY_HEADERS = new Set([
  // Hop-by-hop headers
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "upgrade",
  "proxy-connection",
  "expect",
  "content-length",
  // Sensitive / forwarding headers
  "host",
  "cookie",
  "referer",
  "origin",
  "authorization",
  "proxy-authorization",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "accept-encoding",
])

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

function toBase64Utf8(input: string): string {
  const bytes = utf8Encoder.encode(input)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64Utf8(input: string): string {
  const binary = atob(input)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return utf8Decoder.decode(bytes)
}

function isBlockedIPv4(ip: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(ip)
  if (!match) return false
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  // 0.0.0.0/8 (this network)
  if (a === 0) return true
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true
  // 100.64.0.0/10 (CGNAT / Tailscale / Alibaba metadata)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true
  return false
}

function parseIPv6Groups(rawAddr: string): ReadonlyArray<number> | undefined {
  const addr = rawAddr.toLowerCase()
  const doubleColonParts = addr.split("::")
  if (doubleColonParts.length > 2) return undefined
  const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : []
  const right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(":") : []
  const missing = 8 - (left.length + right.length)
  if (doubleColonParts.length === 1 && missing !== 0) return undefined
  if (doubleColonParts.length === 2 && missing < 1) return undefined
  const expanded = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right]
  if (expanded.length !== 8) return undefined
  const groups: Array<number> = []
  for (const part of expanded) {
    if (!/^[0-9a-f]{1,4}$/u.test(part)) return undefined
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

function isBlockedIPv6(bracketed: string): boolean {
  const raw = bracketed.slice(1, -1)
  const groups = parseIPv6Groups(raw)
  if (!groups) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  // Unspecified ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return true
  // Loopback ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true
  // IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return true
  // SIIT IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true
  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0000) return true
  // Link-local fe80::/10 (fe80-febf)
  if ((g0 & 0xffc0) === 0xfe80) return true
  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return true
  // ULA fc00::/7 (fc/fd)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // NAT64 64:ff9b::
  if (g0 === 0x0064 && g1 === 0xff9b) return true
  // 6to4 2002::/16
  if (g0 === 0x2002) return true
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true
  return false
}

export function isBlockedHost(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase()
  if (!trimmed || trimmed.includes("\0")) return true
  const stripped = trimmed.replace(/\.+$/u, "")
  if (!stripped) return true

  // Normalize IPv4 (decimal/octal/hex/short) and IPv6 via WHATWG URL parser.
  const urlHost = stripped.includes(":") && !stripped.startsWith("[") ? `[${stripped}]` : stripped
  let normalized: string
  try {
    const parsed = new URL(`https://${urlHost}`)
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.port !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return true
    }
    normalized = parsed.hostname.toLowerCase().replace(/\.+$/u, "")
  } catch {
    return true
  }
  if (!normalized) return true

  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".local") ||
    normalized === "metadata.google.internal" ||
    normalized === "metadata.goog" ||
    normalized.endsWith(".metadata.goog")
  ) {
    return true
  }

  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    return isBlockedIPv6(normalized)
  }

  if (!normalized.includes(".")) return true

  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(normalized)) {
    return isBlockedIPv4(normalized)
  }

  return false
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ _tag: "Terces.GatewayError", message }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

function isHostAllowed(hostname: string, binding: Secret.SandboxBinding): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/u, "")
  return binding.allowedHosts.some((allowed) => allowed.toLowerCase().replace(/\.+$/u, "") === clean)
}

function hasForbiddenPathChars(pathname: string): boolean {
  if (FORBIDDEN_PATH_PATTERN.test(pathname)) return true
  let current = pathname
  for (let i = 0; i < 5; i += 1) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      return true
    }
    if (FORBIDDEN_PATH_PATTERN.test(decoded)) return true
    if (decoded === current) return false
    current = decoded
  }
  return true
}

function isPathAllowed(pathname: string, binding: Secret.SandboxBinding): boolean {
  if (hasForbiddenPathChars(pathname)) return false
  if (!binding.allowedPaths || binding.allowedPaths.length === 0) return true
  return binding.allowedPaths.some((prefix) => {
    const cleanPrefix = prefix.replace(/\/+$/u, "") || "/"
    if (cleanPrefix === "/") return pathname.startsWith("/")
    return pathname === cleanPrefix || pathname.startsWith(`${cleanPrefix}/`)
  })
}

type BasicRewriteResult =
  | { readonly status: "none" }
  | { readonly status: "invalid" }
  | { readonly status: "matched"; readonly value: string }

function rewriteBasicAuth(headerValue: string, binding: Secret.SandboxBinding): BasicRewriteResult {
  if (binding.injection.mode !== "basic") return { status: "none" }
  if (!headerValue.toLowerCase().startsWith("basic ")) return { status: "none" }
  try {
    const decoded = fromBase64Utf8(headerValue.slice(6).trim())
    if (!decoded.includes(binding.placeholder)) return { status: "none" }
    const expected = `${binding.injection.username}:${binding.placeholder}`
    if (decoded !== expected) return { status: "invalid" }
    return { status: "matched", value: `Basic ${toBase64Utf8(`${binding.injection.username}:${binding.value}`)}` }
  } catch {
    return { status: "none" }
  }
}

function collectSecretValues(bindings: ReadonlyArray<Secret.SandboxBinding>): ReadonlyArray<string> {
  const values: Array<string> = []
  for (const binding of bindings) {
    values.push(binding.value)
    if (binding.injection.mode === "basic") {
      values.push(toBase64Utf8(`${binding.injection.username}:${binding.value}`))
    } else if (binding.injection.mode === "header" && binding.injection.prefix) {
      values.push(`${binding.injection.prefix}${binding.value}`)
    }
  }
  return values
}

export function transformSecretRequest(
  request: Request,
  props: SecretGatewayProps,
):
  | { readonly ok: true; readonly request: Request; readonly injectedValues: ReadonlyArray<string> }
  | { readonly ok: false; readonly response: Response } {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return { ok: false, response: errorResponse(502, "Invalid request URL.") }
  }
  if (url.protocol !== "https:") {
    return { ok: false, response: errorResponse(502, "SecretGateway requires HTTPS upstream requests.") }
  }
  if (url.username !== "" || url.password !== "" || url.port !== "") {
    return { ok: false, response: errorResponse(502, "SecretGateway forbids URL userinfo or non-default ports.") }
  }
  if (isBlockedHost(url.hostname)) {
    return { ok: false, response: errorResponse(502, `Blocked private or metadata target host: ${url.hostname}`) }
  }

  const hostHeader = request.headers.get("host")
  if (hostHeader !== null) {
    const trimmedHost = hostHeader.trim()
    if (!trimmedHost) {
      return { ok: false, response: errorResponse(502, "Empty Host header is not allowed.") }
    }
    try {
      const parsedHost = new URL(`https://${trimmedHost}`)
      if (
        parsedHost.username !== "" ||
        parsedHost.password !== "" ||
        parsedHost.pathname !== "/" ||
        parsedHost.search !== "" ||
        parsedHost.hash !== "" ||
        parsedHost.host.toLowerCase() !== url.host.toLowerCase()
      ) {
        return { ok: false, response: errorResponse(502, "Host header does not match TLS target hostname.") }
      }
    } catch {
      return { ok: false, response: errorResponse(502, "Malformed Host header.") }
    }
  }

  // Fail-closed 502 if any placeholder leaks anywhere in the request URL (userinfo/path/query/hash).
  for (const binding of props.bindings) {
    if (request.url.includes(binding.placeholder) || url.href.includes(binding.placeholder)) {
      return {
        ok: false,
        response: errorResponse(502, `Blocked placeholder "${binding.envName}" in request URL.`),
      }
    }
  }

  const headers = new Headers(request.headers)
  const injectedValues: Array<string> = []

  for (const [headerName, initialHeaderValue] of Array.from(headers.entries())) {
    let currentValue = initialHeaderValue
    let mutated = false
    const lowerHeader = headerName.toLowerCase()

    for (const binding of props.bindings) {
      const basicResult: BasicRewriteResult =
        binding.injection.mode === "basic" && lowerHeader === "authorization"
          ? rewriteBasicAuth(currentValue, binding)
          : { status: "none" }
      const directMatch = currentValue.includes(binding.placeholder)
      if (!directMatch && basicResult.status === "none") continue

      if (basicResult.status === "invalid") {
        return {
          ok: false,
          response: errorResponse(
            502,
            `Blocked secret "${binding.envName}" with invalid Basic auth credentials in "${headerName}".`,
          ),
        }
      }

      if (binding.injection.mode === "header") {
        if (lowerHeader !== binding.injection.name.toLowerCase()) {
          return {
            ok: false,
            response: errorResponse(502, `Blocked secret "${binding.envName}" in unauthorized header "${headerName}".`),
          }
        }
        const expectedValue = `${binding.injection.prefix ?? ""}${binding.placeholder}`
        if (initialHeaderValue !== expectedValue) {
          return {
            ok: false,
            response: errorResponse(
              502,
              `Blocked secret "${binding.envName}" in header "${headerName}" with unexpected header format.`,
            ),
          }
        }
      } else if (binding.injection.mode === "basic") {
        if (lowerHeader !== "authorization" || basicResult.status !== "matched") {
          return {
            ok: false,
            response: errorResponse(502, `Blocked secret "${binding.envName}" in unauthorized header "${headerName}".`),
          }
        }
      } else {
        return {
          ok: false,
          response: errorResponse(502, `Secret "${binding.envName}" is not configured for HTTP header injection.`),
        }
      }

      if (!isHostAllowed(url.hostname, binding)) {
        return {
          ok: false,
          response: errorResponse(502, `Blocked secret "${binding.envName}" on disallowed host "${url.hostname}".`),
        }
      }
      if (!isPathAllowed(url.pathname, binding)) {
        return {
          ok: false,
          response: errorResponse(502, `Blocked secret "${binding.envName}" on disallowed path "${url.pathname}".`),
        }
      }

      currentValue =
        basicResult.status === "matched"
          ? basicResult.value
          : `${binding.injection.mode === "header" ? (binding.injection.prefix ?? "") : ""}${binding.value}`
      mutated = true
      injectedValues.push(binding.value)
      if (binding.injection.mode === "basic") {
        injectedValues.push(toBase64Utf8(`${binding.injection.username}:${binding.value}`))
      }
      break
    }

    if (mutated) {
      headers.set(headerName, currentValue)
    }
  }

  if (injectedValues.length > 0) {
    headers.set("accept-encoding", "identity")
  }

  return {
    ok: true,
    request: injectedValues.length > 0 ? new Request(request, { headers }) : request,
    injectedValues,
  }
}

/**
 * Explicit Base-URL reverse proxy handler (`/p/<session>/<secret_id>/<upstream_path>`).
 * Eliminates TLS MITM and CA cert injection for SDKs that support `*_BASE_URL`.
 */
export async function handleBaseUrlReverseProxy(
  request: Request,
  secretID: string,
  upstreamPath: string,
  props: SecretGatewayProps,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const binding = props.bindings.find((b) => b.secretID === secretID)
  if (!binding) return errorResponse(404, `Unknown secret proxy binding: ${secretID}`)

  if (binding.injection.mode !== "header" && binding.injection.mode !== "basic") {
    return errorResponse(502, `Secret ${binding.envName} does not support HTTP proxy injection.`)
  }

  const targetHost = binding.allowedHosts[0]?.trim()
  if (!targetHost) {
    return errorResponse(502, `Invalid target host for secret ${binding.envName}.`)
  }

  if (hasForbiddenPathChars(upstreamPath) || /[?#\r\n\t]/u.test(upstreamPath)) {
    return errorResponse(502, `Forbidden path traversal sequence in proxy path for secret ${binding.envName}.`)
  }

  let targetURL: URL
  try {
    const incomingURL = new URL(request.url)
    targetURL = new URL(`https://${targetHost}/${upstreamPath.replace(/^\/+/u, "")}${incomingURL.search}`)
  } catch {
    return errorResponse(502, `Invalid upstream target URL for secret ${binding.envName}.`)
  }

  if (
    targetURL.protocol !== "https:" ||
    targetURL.username !== "" ||
    targetURL.password !== "" ||
    targetURL.port !== "" ||
    isBlockedHost(targetURL.hostname) ||
    !isHostAllowed(targetURL.hostname, binding)
  ) {
    return errorResponse(502, `Blocked or invalid target host for secret ${binding.envName}.`)
  }

  if (!isPathAllowed(targetURL.pathname, binding)) {
    return errorResponse(502, `Path "${targetURL.pathname}" is not allowed for secret ${binding.envName}.`)
  }

  // Strip hop-by-hop headers (including those listed in Connection), sensitive headers, and cf-* headers.
  const connectionTokens = new Set(
    (request.headers.get("connection") ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length > 0),
  )
  const headers = new Headers()
  for (const [name, value] of request.headers.entries()) {
    const lower = name.toLowerCase()
    if (STRIPPED_PROXY_HEADERS.has(lower) || connectionTokens.has(lower) || lower.startsWith("cf-")) {
      continue
    }
    headers.append(name, value)
  }

  if (binding.injection.mode === "header") {
    const prefix = binding.injection.prefix ?? ""
    headers.set(binding.injection.name, `${prefix}${binding.value}`)
  } else {
    headers.set("authorization", `Basic ${toBase64Utf8(`${binding.injection.username}:${binding.value}`)}`)
  }
  headers.set("accept-encoding", "identity")

  const method = request.method.toUpperCase()
  const requestInit: RequestInit = {
    method,
    headers,
    ...(method !== "GET" && method !== "HEAD" && request.body !== null ? { body: request.body } : null),
  }

  let upstream: Response
  try {
    upstream = await fetchImpl(new Request(targetURL.toString(), requestInit), { redirect: "manual" })
  } catch {
    return errorResponse(502, "Upstream request failed.")
  }

  return scrubUpstreamResponse(upstream, collectSecretValues(props.bindings))
}

async function scrubUpstreamResponse(response: Response, secretValues: ReadonlyArray<string>): Promise<Response> {
  if (secretValues.length === 0) return response

  const contentEncoding = response.headers.get("content-encoding")
  if (contentEncoding !== null) {
    const normalizedEncoding = contentEncoding.trim().toLowerCase()
    if (normalizedEncoding !== "" && normalizedEncoding !== "identity") {
      await response.body?.cancel().catch(() => {})
      return errorResponse(502, "Upstream response used unsupported Content-Encoding.")
    }
  }

  const declaredLength = response.headers.get("content-length")
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength)
    if (Number.isFinite(parsedLength) && parsedLength > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => {})
      return errorResponse(502, "Upstream response exceeded maximum allowed size.")
    }
  }

  const headers = new Headers()
  for (const [name, value] of response.headers.entries()) {
    const lower = name.toLowerCase()
    if (
      lower === "set-cookie" ||
      lower === "content-length" ||
      lower === "content-encoding" ||
      lower === "transfer-encoding" ||
      lower === "connection" ||
      lower === "keep-alive"
    ) {
      continue
    }
    headers.append(name, SecretCrypto.scrubSecrets(value, secretValues))
  }

  const scrubbedStatusText = SecretCrypto.scrubSecrets(response.statusText, secretValues)
  if (response.body === null || NULL_BODY_STATUSES.has(response.status)) {
    if (response.body !== null) {
      await response.body.cancel().catch(() => {})
    }
    return new Response(null, { status: response.status, statusText: scrubbedStatusText, headers })
  }

  const reader = response.body.getReader()
  const chunks: Array<Uint8Array> = []
  let totalBytes = 0
  try {
    while (true) {
      const readResult: { readonly done: boolean; readonly value?: unknown } = await reader.read()
      if (readResult.done) break
      if (readResult.value instanceof Uint8Array) {
        totalBytes += readResult.value.byteLength
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {})
          return errorResponse(502, "Upstream response exceeded maximum allowed size.")
        }
        chunks.push(readResult.value)
      }
    }
  } catch {
    return errorResponse(502, "Failed reading upstream response body.")
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  const raw = utf8Decoder.decode(combined)
  const scrubbed = SecretCrypto.scrubSecrets(raw, secretValues)
  const body = scrubbed === raw ? combined : scrubbed
  return new Response(body, { status: response.status, statusText: scrubbedStatusText, headers })
}

function withIdentityEncoding(request: Request): Request {
  if (request.headers.get("accept-encoding") === "identity") return request
  const headers = new Headers(request.headers)
  headers.set("accept-encoding", "identity")
  return new Request(request, { headers })
}

export const SecretGateway = {
  async fetch(request: Request, _env: unknown, ctx: { readonly props?: SecretGatewayProps }): Promise<Response> {
    const props = ctx.props ?? { bindings: [] }
    const transformed = transformSecretRequest(request, props)
    if (!transformed.ok) return transformed.response
    const outbound = props.bindings.length > 0 ? withIdentityEncoding(transformed.request) : transformed.request
    let upstream: Response
    try {
      upstream = await fetch(outbound, { redirect: "manual" })
    } catch {
      return errorResponse(502, "Upstream request failed.")
    }
    return scrubUpstreamResponse(upstream, props.bindings.length > 0 ? collectSecretValues(props.bindings) : [])
  },
}
