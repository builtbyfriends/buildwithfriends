export * as AttentionMcp from "./mcp.js"

import type { Attention } from "@bwf/schema/attention"
import { Predicate } from "effect"
import { PromptAuthor } from "../gateway/author.js"

export type JsonPrimitive = string | number | boolean | null | undefined
export type JsonObject = { readonly [key: string]: JsonValue }
export type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject

type MutableDecisionOption = {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export const AGENT_TOKEN_PREFIX = "bwf_agent_"
export const MCP_DEFAULT_EXPIRES_IN_S = 30 * 86_400
export const MCP_DEFAULT_EXPIRES_IN_MS = MCP_DEFAULT_EXPIRES_IN_S * 1000
export const MCP_MAX_EXPIRES_IN_S = 30 * 86_400
export const MCP_MAX_CONTEXT_WORDS = 45
export const MCP_MAX_DONE_STEPS = 6

const SCRIPT_TAG_BLOCK = /<script\b[^>]*>[\s\S]*?<\/script\s*>/giu
const INLINE_EVENT_HANDLER = /\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu
const JAVASCRIPT_URI = /\bjavascript\s*:/giu
const LEFT_ANGLE_HOMOGLYPHS = /[<˂‹〈❬❮❰⟨⟪⧼〈《﹤＜]/gu
const RIGHT_ANGLE_HOMOGLYPHS = /[>˃›〉❭❯❱⟩⟫⧽〉》﹥＞]/gu

function stripControlChars(value: string): string {
  let out = ""
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      continue
    }
    out += value[i]
  }
  return out
}

function isJsonArray(value: JsonValue): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value)
}

const encoder = new TextEncoder()

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function isAgentToken(token: string): boolean {
  return token.startsWith(AGENT_TOKEN_PREFIX)
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value))
  return toHex(new Uint8Array(digest))
}

export async function hmacSha256Hex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value))
  return toHex(new Uint8Array(signature))
}

export async function generateAgentToken(): Promise<{
  readonly rawToken: string
  readonly tokenPrefix: string
  readonly tokenHash: string
}> {
  const randomBytes = new Uint8Array(32)
  crypto.getRandomValues(randomBytes)
  const rawToken = `${AGENT_TOKEN_PREFIX}${toBase64Url(randomBytes)}`
  const tokenHash = await sha256Hex(rawToken)
  return {
    rawToken,
    tokenPrefix: rawToken.slice(0, 18),
    tokenHash,
  }
}

export async function hashAgentToken(rawToken: string): Promise<string> {
  return sha256Hex(rawToken)
}

export function sanitizeTier3Text(value: string): string {
  return stripControlChars(
    value.replaceAll(SCRIPT_TAG_BLOCK, "").replaceAll(INLINE_EVENT_HANDLER, "").replaceAll(JAVASCRIPT_URI, ""),
  )
    .replaceAll("&", "&amp;")
    .replaceAll(LEFT_ANGLE_HOMOGLYPHS, "&lt;")
    .replaceAll(RIGHT_ANGLE_HOMOGLYPHS, "&gt;")
    .trim()
}

export function sanitizeTier3Payload(value: JsonValue): JsonValue {
  if (Predicate.isString(value)) return sanitizeTier3Text(value)
  if (isJsonArray(value)) return value.map((entry) => sanitizeTier3Payload(entry))
  if (!Predicate.isObject(value)) return value
  const next: { [key: string]: JsonValue } = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === PromptAuthor.METADATA_KEY) continue
    next[key] = sanitizeTier3Payload(entry)
  }
  return next
}

export function tagUntrustedExternal<T extends Record<string, unknown>>(
  payload: T,
): T & { readonly trust_tier: 3; readonly untrusted: true } {
  return {
    ...payload,
    trust_tier: 3,
    untrusted: true,
  }
}

export function clampContextWords(text: string, maxWords = MCP_MAX_CONTEXT_WORDS): string {
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (words.length <= maxWords) return words.join(" ")
  return `${words.slice(0, maxWords).join(" ")}…`
}

export function clampDoneSteps(
  steps: ReadonlyArray<Attention.DoneStep>,
  maxSteps = MCP_MAX_DONE_STEPS,
): Array<Attention.DoneStep> {
  return steps.slice(0, maxSteps).map((step) => ({
    text: sanitizeTier3Text(step.text),
    state: step.state,
  }))
}

export function sanitizeDecisionOptions(
  options: ReadonlyArray<Attention.DecisionOption>,
): Array<Attention.DecisionOption> {
  return options.map((opt) => {
    const entry: MutableDecisionOption = {
      id: sanitizeTier3Text(opt.id),
      label: sanitizeTier3Text(opt.label),
    }
    if (opt.description !== undefined) entry.description = sanitizeTier3Text(opt.description)
    if (opt.recommended !== undefined) entry.recommended = opt.recommended
    return entry
  })
}

export function canonicalJson(value: JsonValue): string {
  if (!Predicate.isObject(value)) return JSON.stringify(value)
  if (isJsonArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`
}

export async function computeCardDigest(input: {
  readonly dedupKey: string
  readonly title: string
  readonly context: string
  readonly options: ReadonlyArray<Attention.DecisionOption>
}): Promise<string> {
  return sha256Hex(
    canonicalJson({
      dedup_key: input.dedupKey,
      title: input.title,
      context: input.context,
      options: input.options,
    }),
  )
}

export type SignedResolutionPayload = {
  readonly handle: string
  readonly dedup_key: string
  readonly card_digest: string
  readonly option_id: string
  readonly answered_by: string
  readonly answered_at: number
}

export async function signDecisionResolution(
  secret: string,
  payload: SignedResolutionPayload,
): Promise<{ readonly digest: string; readonly signature: string }> {
  const canonical = canonicalJson(payload)
  const digest = await sha256Hex(canonical)
  const signature = await hmacSha256Hex(secret, digest)
  return { digest, signature }
}

export async function verifyDecisionResolution(
  secret: string,
  payload: SignedResolutionPayload,
  signature: string,
): Promise<boolean> {
  const expected = await signDecisionResolution(secret, payload)
  return constantTimeEqual(expected.signature, signature)
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

export function jsonRpcSuccess<T>(id: string | number | null, result: T): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

export function jsonRpcError<T = undefined>(
  id: string | number | null,
  code: number,
  message: string,
  data?: T,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

export const MCP_APP_RESOURCES = [
  {
    uri: "ui://terces/intake",
    name: "BWF Blind Secret Intake",
    description: "Zero-exposure interactive form for pasting or generating post-quantum secrets directly into BWF.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: { prefersBorder: false },
      "com.google.antigravity/ui": { scrollable: false },
    },
  },
  {
    uri: "ui://terces/share",
    name: "BWF Email Secret Sharing",
    description:
      "Grant or revoke BWF email access (`use` by default, zero plaintext exposure) and inspect access receipts.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: { prefersBorder: false },
      "com.google.antigravity/ui": { scrollable: false },
    },
  },
  {
    uri: "ui://terces/rotation",
    name: "BWF Rotation & Offboarding Queue",
    description: "Trigger auto-rotations or launch exact provider management URLs for guided zero-copy-paste rotation.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: { prefersBorder: false },
      "com.google.antigravity/ui": { scrollable: false },
    },
  },
  {
    name: "search_workspace",
    description:
      "Ultra-fast full-text search across everything in a BWF space (messages, channels, projects, issues, issue comments, board cards, Linear documents, changes, commits, repo files, project room messages, memory files, decisions, attention items, media, and members). Returns compact ranked hits with a cached `searchID` for instant pagination via `offset`.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        target_space_id: { type: "string" },
        query: { type: "string", minLength: 1 },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "channel",
              "project",
              "issue",
              "change",
              "card",
              "decision",
              "document",
              "memory",
              "file",
              "commit",
              "member",
              "attention",
              "thread",
              "message",
              "room_message",
              "issue_comment",
              "media",
            ],
          },
        },
        scope_id: { type: "string" },
        author: { type: "string" },
        after: { type: "number" },
        before: { type: "number" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: { type: "integer", minimum: 0 },
        search_id: { type: "string" },
      },
    },
  },
] as const
