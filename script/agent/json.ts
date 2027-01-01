export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { readonly [key: string]: JsonValue | undefined }
export type JsonArray = ReadonlyArray<JsonValue>

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isJsonArray(value: JsonValue | undefined): value is JsonArray {
  return Array.isArray(value)
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item))
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue | undefined> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = v === undefined ? undefined : toJsonValue(v)
    }
    return out
  }
  return null
}

export function parseJson(text: string): JsonValue {
  const raw: unknown = JSON.parse(text)
  return toJsonValue(raw)
}

export function parseJsonObject(text: string): JsonObject {
  const parsed = parseJson(text)
  return isJsonObject(parsed) ? parsed : {}
}

export function asString(value: JsonValue | undefined, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

export function asOptionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined
}

export function asNumber(value: JsonValue | undefined, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function asBoolean(value: JsonValue | undefined, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback
}

export function asStringArray(value: JsonValue | undefined): ReadonlyArray<string> {
  if (!isJsonArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === "string") out.push(item)
  }
  return out
}
