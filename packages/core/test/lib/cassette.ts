import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"

const CassetteEntrySchema = Schema.Struct({
  request: Schema.Struct({
    method: Schema.String,
    url: Schema.String,
    body: Schema.optional(Schema.String),
  }),
  response: Schema.Struct({
    status: Schema.Number,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.String,
  }),
})

const CassetteFileSchema = Schema.Struct({
  name: Schema.String,
  entries: Schema.Array(CassetteEntrySchema),
})

const decodeCassetteFile = Schema.decodeUnknownSync(Schema.fromJsonString(CassetteFileSchema))

export type CassetteEntry = typeof CassetteEntrySchema.Type
export type CassetteFile = typeof CassetteFileSchema.Type

const REDACTED_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-github-token",
  "proxy-authorization",
])

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/gu, "[REDACTED_GITHUB_TOKEN]"],
  [/\blin_api_[A-Za-z0-9_]{10,}\b/gu, "[REDACTED_LINEAR_KEY]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gu, "Bearer [REDACTED]"],
]

export function scrubText(value: string): string {
  let out = value
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function scrubHeaders(headers: Headers | Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = Symbol.iterator in headers ? [...headers] : Object.entries(headers)
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.toLowerCase()
    if (REDACTED_HEADERS.has(key)) continue
    out[key] = scrubText(rawValue)
  }
  return out
}

export interface CassetteHandle {
  readonly fetch: typeof fetch
  readonly finish: () => void
}

/**
 * Replay-by-default HTTP cassette for third-party API tests (Linear, GitHub).
 * Set `RECORD=true` (with `CI` unset) locally to record a single cassette against live APIs.
 */
export function openCassette(filePath: string): CassetteHandle {
  const record = process.env.RECORD === "true" && process.env.CI !== "true"
  if (!record) {
    if (!existsSync(filePath)) {
      throw new Error(`Missing HTTP cassette: ${filePath}. Re-run locally with RECORD=true to record.`)
    }
    const data = decodeCassetteFile(readFileSync(filePath, "utf8"))
    let cursor = 0
    const replayFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const req = typeof input === "object" && input !== null && "method" in input ? input : new Request(input, init)
        const entry = data.entries[cursor]
        if (!entry) {
          throw new Error(`Cassette ${filePath} exhausted at ${req.method} ${req.url} (cursor=${cursor}).`)
        }
        if (entry.request.method !== req.method || entry.request.url !== req.url) {
          throw new Error(
            `Cassette ${filePath} mismatch at index ${cursor}: expected ${entry.request.method} ${entry.request.url}, got ${req.method} ${req.url}.`,
          )
        }
        cursor += 1
        return new Response(entry.response.body, {
          status: entry.response.status,
          headers: entry.response.headers,
        })
      },
      { preconnect: fetch.preconnect },
    )

    return {
      fetch: replayFetch,
      finish: () => {
        if (cursor !== data.entries.length) {
          throw new Error(`Cassette ${filePath} had ${data.entries.length - cursor} unused recording(s).`)
        }
      },
    }
  }

  const recorded: CassetteEntry[] = []
  const recordFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = typeof input === "object" && input !== null && "method" in input ? input : new Request(input, init)
      const reqBody = req.method === "GET" || req.method === "HEAD" ? undefined : await req.clone().text()
      const res = await globalThis.fetch(req)
      const resBody = await res.clone().text()
      recorded.push({
        request: {
          method: req.method,
          url: req.url,
          ...(reqBody ? { body: scrubText(reqBody) } : null),
        },
        response: {
          status: res.status,
          headers: scrubHeaders(res.headers),
          body: scrubText(resBody),
        },
      })
      return res
    },
    { preconnect: fetch.preconnect },
  )

  return {
    fetch: recordFetch,
    finish: () => {
      mkdirSync(path.dirname(filePath), { recursive: true })
      const payload: CassetteFile = { name: path.basename(filePath, ".json"), entries: recorded }
      writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    },
  }
}
