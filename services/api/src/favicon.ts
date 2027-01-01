/**
 * Ultra-fast SSRF-safe favicon & URL metadata unfurler for Cloudflare Workers.
 *
 * - Validates every URL and redirect hop against private/loopback/metadata IP ranges.
 * - Uses Cloudflare Edge Cache (`caches.default`) with `stale-while-revalidate`.
 * - Streams `<head>` through `HTMLRewriter` and cancels the body reader immediately at `</head>`.
 * - Races `/favicon.ico` against discovered `<link rel="icon">` raster icons and falls back
 *   to DuckDuckGo / Google S2 rasterizers when origins block bots or only serve SVG.
 */

import { BwfError } from "@bwf/schema/error"

export const UNFURL_PATH = "/api/unfurl"
export const FAVICON_PATH = "/api/favicon"

const MAX_REDIRECTS = 3
const MAX_HEAD_BYTES = 64 * 1024
const MAX_ICON_BYTES = 512 * 1024
const HTML_TIMEOUT_MS = 2_500
const ICON_TIMEOUT_MS = 2_000
const CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800"
const USER_AGENT = "BuildWithFriendsBot/1.0 (+https://buildwithfriends.dev)"

export interface UnfurlPayload {
  readonly ok: true
  readonly url: string
  readonly origin: string
  readonly host: string
  readonly title: string
  readonly iconUrl: string
  readonly cached: boolean
}

const RASTER_CONTENT_TYPES = new Set([
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/jpeg",
  "image/gif",
  "image/bmp",
  "image/avif",
])

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replaceAll(/^\[|\]$/gu, "")
  if (
    host.length === 0 ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    const c = Number(ipv4[3])
    const d = Number(ipv4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return true
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }

  // Hex / decimal / octal single-number IPv4 obfuscation
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) return true

  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true
    if (host.startsWith("fc") || host.startsWith("fd")) return true
    if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
      return true
    }
    if (host.includes("::ffff:")) {
      const mapped = host.slice(host.lastIndexOf(":") + 1)
      if (isBlockedHost(mapped)) return true
      // Also block hex-encoded IPv4-mapped IPv6 like ::ffff:7f00:1
      if (!mapped.includes(".")) return true
    }
    return false
  }

  const dot = host.lastIndexOf(".")
  if (dot <= 0) return true
  return host.slice(dot + 1).length < 2
}

export function parseSafeTargetUrl(raw: string): URL | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 2048) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
  if (parsed.username || parsed.password) return undefined
  if (isBlockedHost(parsed.hostname)) return undefined
  return parsed
}

async function fetchSafe(target: URL, timeoutMs: number, accept: string): Promise<Response | undefined> {
  let current = target
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response
    try {
      response = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "user-agent": USER_AGENT,
          accept,
        },
      })
    } catch {
      return undefined
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location")
      if (!location) return undefined
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return undefined
      }
      if (!parseSafeTargetUrl(next.toString())) return undefined
      current = next
      continue
    }
    return response
  }
  return undefined
}

interface HeadMetadata {
  readonly title: string
  readonly iconUrls: ReadonlyArray<string>
}

interface IconCandidate {
  readonly url: string
  readonly score: number
}

function scoreIconLink(rel: string, type: string, sizes: string, href: string): number {
  const lowType = type.toLowerCase()
  const lowHref = href.toLowerCase()
  if (lowType.includes("svg") || lowHref.endsWith(".svg")) return -10
  let score = 10
  if (rel.includes("apple-touch-icon")) score += 8
  if (lowType.includes("png") || lowHref.endsWith(".png")) score += 12
  if (lowType.includes("webp") || lowHref.endsWith(".webp")) score += 10
  if (lowHref.endsWith(".ico")) score += 4
  const match = /(\d+)x(\d+)/u.exec(sizes)
  if (match) {
    const dim = Number(match[1])
    if (dim >= 32 && dim <= 128) score += 10
    else if (dim > 128 && dim <= 256) score += 5
  }
  return score
}

async function extractHeadMetadata(target: URL): Promise<HeadMetadata> {
  const response = await fetchSafe(target, HTML_TIMEOUT_MS, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1")
  if (!response || !response.ok) return { title: "", iconUrls: [] }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
    await response.body?.cancel().catch(() => {})
    return { title: "", iconUrls: [] }
  }

  let title = ""
  let ogTitle = ""
  let headClosed = false
  const candidates: Array<IconCandidate> = []

  const canUseRewriter = typeof HTMLRewriter !== "undefined"
  if (canUseRewriter) {
    const transformed = new HTMLRewriter()
      .on("head", {
        element(el) {
          el.onEndTag(() => {
            headClosed = true
          })
        },
      })
      .on("title", {
        text(chunk) {
          if (title.length < 200) title += chunk.text
        },
      })
      .on('meta[property="og:title"]', {
        element(el) {
          const content = el.getAttribute("content")
          if (content && !ogTitle) ogTitle = content
        },
      })
      .on('link[rel*="icon"]', {
        element(el) {
          const href = el.getAttribute("href")
          if (!href) return
          const rel = (el.getAttribute("rel") ?? "").toLowerCase()
          const type = el.getAttribute("type") ?? ""
          const sizes = el.getAttribute("sizes") ?? ""
          const score = scoreIconLink(rel, type, sizes, href)
          if (score < 0) return
          try {
            const resolved = new URL(href, target)
            if (parseSafeTargetUrl(resolved.toString())) {
              candidates.push({ url: resolved.toString(), score })
            }
          } catch {
            // ignore invalid href
          }
        },
      })
      .transform(response)

    const reader = transformed.body?.getReader()
    if (reader) {
      let readBytes = 0
      try {
        while (readBytes < MAX_HEAD_BYTES && !headClosed) {
          const chunk = await reader.read()
          if (chunk.done) break
          const value: unknown = chunk.value
          if (ArrayBuffer.isView(value)) readBytes += value.byteLength
        }
      } catch {
        // stream cancelled or aborted early
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
  } else {
    // Fallback for non-Workers local runtimes (e.g., Bun tests)
    const reader = response.body?.getReader()
    let html = ""
    if (reader) {
      const decoder = new TextDecoder()
      let readBytes = 0
      try {
        while (readBytes < MAX_HEAD_BYTES) {
          const chunk = await reader.read()
          if (chunk.done) break
          const value: unknown = chunk.value
          if (!ArrayBuffer.isView(value)) continue
          readBytes += value.byteLength
          html += decoder.decode(value, { stream: true })
          if (html.toLowerCase().includes("</head>")) break
        }
      } catch {
        // ignore
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)
    if (titleMatch?.[1]) title = titleMatch[1]
    const ogMatch = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/iu.exec(html)
    if (ogMatch?.[1]) ogTitle = ogMatch[1]
    const linkRe = /<link\b[^>]*>/giu
    for (const tag of html.match(linkRe) ?? []) {
      const rel = /rel=["']([^"']+)["']/iu.exec(tag)?.[1]?.toLowerCase() ?? ""
      if (!rel.includes("icon")) continue
      const href = /href=["']([^"']+)["']/iu.exec(tag)?.[1]
      if (!href) continue
      const type = /type=["']([^"']+)["']/iu.exec(tag)?.[1] ?? ""
      const sizes = /sizes=["']([^"']+)["']/iu.exec(tag)?.[1] ?? ""
      const score = scoreIconLink(rel, type, sizes, href)
      if (score < 0) continue
      try {
        const resolved = new URL(href, target)
        if (parseSafeTargetUrl(resolved.toString())) {
          candidates.push({ url: resolved.toString(), score })
        }
      } catch {
        // ignore
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score)
  const cleanTitle = decodeBasicEntities((ogTitle || title).replaceAll(/\s+/gu, " ").trim()).slice(0, 140)
  return {
    title: cleanTitle,
    iconUrls: [...new Set(candidates.map((c) => c.url))].slice(0, 4),
  }
}

function decodeBasicEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
}

interface FetchedIcon {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly contentType: string
  readonly source: string
}

async function fetchRasterIcon(iconUrl: string, source: string): Promise<FetchedIcon | undefined> {
  const parsed = parseSafeTargetUrl(iconUrl)
  if (!parsed) return undefined
  const response = await fetchSafe(parsed, ICON_TIMEOUT_MS, "image/png,image/webp,image/x-icon,image/*;q=0.8")
  if (!response || !response.ok) return undefined

  const rawType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  if (rawType.includes("svg") || rawType.includes("html") || rawType.includes("text/")) {
    await response.body?.cancel().catch(() => {})
    return undefined
  }
  const contentLength = Number(response.headers.get("content-length") ?? "0")
  if (contentLength > MAX_ICON_BYTES) {
    await response.body?.cancel().catch(() => {})
    return undefined
  }

  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      const value: unknown = part.value
      if (!ArrayBuffer.isView(value)) continue
      total += value.byteLength
      if (total > MAX_ICON_BYTES) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    }
  } catch {
    return undefined
  }
  if (total < 16) return undefined

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  const contentType = detectRasterContentType(bytes, rawType)
  if (!contentType) return undefined
  return { bytes, contentType, source }
}

function detectRasterContentType(bytes: Uint8Array, headerType: string): string | undefined {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png"
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon"
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif"
  }
  if (RASTER_CONTENT_TYPES.has(headerType)) return headerType
  return undefined
}

async function firstSuccessful<T>(tasks: ReadonlyArray<Promise<T | undefined>>): Promise<T | undefined> {
  if (tasks.length === 0) return undefined
  return new Promise((resolve) => {
    let remaining = tasks.length
    let settled = false
    for (const task of tasks) {
      task
        .then((value) => {
          if (!settled && value !== undefined) {
            settled = true
            resolve(value)
            return
          }
          remaining -= 1
          if (!settled && remaining === 0) resolve(undefined)
        })
        .catch(() => {
          remaining -= 1
          if (!settled && remaining === 0) resolve(undefined)
        })
    }
  })
}

interface CloudflareCacheStorage extends CacheStorage {
  readonly default?: Cache
}

function edgeCache(): Cache | undefined {
  if (typeof caches === "undefined") return undefined
  // SAFETY: Cloudflare Workers extends global CacheStorage with a `default` Cache property; optional chaining handles non-CF runtimes.
  return (caches as CloudflareCacheStorage).default
}

function invalidUrlResponse(): Response {
  const err = new BwfError.InvalidRequestError({ message: "Invalid or disallowed URL." })
  return new Response(JSON.stringify({ _tag: err._tag, message: err.message }), {
    status: 400,
    headers: { "content-type": "application/json" },
  })
}

export async function handleUnfurl(request: Request, url: URL): Promise<Response> {
  const rawTarget = url.searchParams.get("url") ?? ""
  const target = parseSafeTargetUrl(rawTarget)
  if (!target) {
    return invalidUrlResponse()
  }

  const cache = edgeCache()
  const cacheKey = new Request(`https://cache.bwf.internal/unfurl?url=${encodeURIComponent(target.toString())}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const body = await hit.text()
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": CACHE_CONTROL,
          "x-bwf-cache": "HIT",
        },
      })
    }
  }

  const meta = await extractHeadMetadata(target)
  const payload: UnfurlPayload = {
    ok: true,
    url: target.toString(),
    origin: target.origin,
    host: target.hostname.replace(/^www\./u, ""),
    title: meta.title || target.hostname.replace(/^www\./u, ""),
    iconUrl: meta.iconUrls[0] ?? `${target.origin}/favicon.ico`,
    cached: false,
  }
  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": CACHE_CONTROL,
      "x-bwf-cache": "MISS",
    },
  })
  if (cache && request.method === "GET") {
    await cache.put(cacheKey, response.clone()).catch(() => {})
  }
  return response
}

export async function handleFavicon(request: Request, url: URL): Promise<Response> {
  const rawTarget = url.searchParams.get("url") ?? ""
  const target = parseSafeTargetUrl(rawTarget)
  if (!target) {
    return invalidUrlResponse()
  }

  const cache = edgeCache()
  const cacheKey = new Request(`https://cache.bwf.internal/favicon?origin=${encodeURIComponent(target.origin)}`)
  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const headers = new Headers(hit.headers)
      headers.set("x-bwf-cache", "HIT")
      return new Response(hit.body, { status: hit.status, headers })
    }
  }

  // Tier 1: fetch `/favicon.ico` and HTML `<head>` discovery concurrently, preferring `<head>` icons.
  const rootIconTask = fetchRasterIcon(`${target.origin}/favicon.ico`, "origin-root")
  const headTask: Promise<{ readonly meta: HeadMetadata; readonly icon: FetchedIcon | undefined }> =
    extractHeadMetadata(target).then(async (meta) => {
      if (meta.iconUrls.length === 0) return { meta, icon: undefined }
      const icon = await firstSuccessful(meta.iconUrls.map((u) => fetchRasterIcon(u, "html-link")))
      return { meta, icon }
    })

  const [rootIcon, headResult] = await Promise.all([rootIconTask, headTask])
  let chosen = headResult.icon ?? rootIcon

  // Tier 2: concurrently race Google S2 and DuckDuckGo rasterizers if origin blocked or SVG-only.
  if (!chosen) {
    const host = encodeURIComponent(target.hostname)
    chosen = await firstSuccessful([
      fetchRasterIcon(`https://www.google.com/s2/favicons?domain=${host}&sz=64`, "google-s2"),
      fetchRasterIcon(`https://icons.duckduckgo.com/ip3/${host}.ico`, "ddg"),
    ])
  }

  if (!chosen) {
    const miss = new Response(null, {
      status: 404,
      headers: {
        "cache-control": "public, max-age=300",
        "x-bwf-cache": "MISS",
      },
    })
    if (cache && request.method === "GET") {
      await cache.put(cacheKey, miss.clone()).catch(() => {})
    }
    return miss
  }

  const headers = new Headers({
    "content-type": chosen.contentType,
    "cache-control": CACHE_CONTROL,
    "x-bwf-cache": "MISS",
    "x-bwf-icon-source": chosen.source,
  })
  if (headResult.meta.title) {
    headers.set("x-bwf-page-title", encodeURIComponent(headResult.meta.title))
  }
  const response = new Response(chosen.bytes, { status: 200, headers })
  if (cache && request.method === "GET") {
    await cache.put(cacheKey, response.clone()).catch(() => {})
  }
  return response
}
