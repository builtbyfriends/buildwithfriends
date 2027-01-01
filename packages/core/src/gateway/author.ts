export * as PromptAuthor from "./author.js"

import type { User } from "@bwf/schema/user"

export const METADATA_KEY = "bwfAuthor"

export type JsonPrimitive = string | number | boolean | null | undefined
export type JsonObject = { readonly [key: string]: JsonValue }
export type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject

function isPlainRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue)
  }
  if (typeof value === "object") {
    const out: { [key: string]: JsonValue } = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = toJsonValue(entry)
    }
    return out
  }
  return undefined
}

/**
 * Strips any client-supplied `bwfAuthor` metadata and stamps the verified caller
 * identity onto an OpenCode prompt payload before forwarding to the Tenant OpenCode DO.
 */
export function stampPromptPayload(body: unknown, author: User.Author): JsonObject | undefined {
  if (!isPlainRecord(body)) return undefined
  const record: { [key: string]: JsonValue } = {}
  for (const [key, entry] of Object.entries(body)) {
    record[key] = toJsonValue(entry)
  }
  const existing: { [key: string]: JsonValue } = {}
  if (isPlainRecord(body.metadata)) {
    for (const [key, entry] of Object.entries(body.metadata)) {
      existing[key] = toJsonValue(entry)
    }
  }
  return {
    ...record,
    metadata: {
      ...existing,
      [METADATA_KEY]: {
        userID: author.userID,
        name: author.name,
        ...(author.avatarURL === undefined ? null : { avatarURL: author.avatarURL }),
      },
    },
  }
}

/**
 * Recursively strips any client-forged `bwfAuthor` metadata entries from imported session payloads.
 */
export function stripForgedAuthorMetadata(value: unknown): JsonValue {
  if (Array.isArray(value)) {
    return value.map(stripForgedAuthorMetadata)
  }
  if (typeof value !== "object" || value === null) return toJsonValue(value)
  const out: { [key: string]: JsonValue } = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === METADATA_KEY) continue
    out[key] = stripForgedAuthorMetadata(entry)
  }
  return out
}
