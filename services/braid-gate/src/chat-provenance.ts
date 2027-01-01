export type ChatTurn = {
  id: string
  parentTurnId: string | null
  role: "user" | "assistant" | "tool"
  text: string
  toolName?: string
  ts: string
}

export type EntityAttribution = {
  file: string
  entity: string
  startLine: number
  endLine: number
  turnId: string
}

export type ChatBundleInput = {
  sessionId: string
  agent: string
  intent: string
  turns: ChatTurn[]
  entityMap: EntityAttribution[]
}

export type ScrubbedChatBundle = ChatBundleInput & {
  schemaVersion: 1
  redactions: number
  truncatedToolOutputs: number
}

const MAX_TOOL_OUTPUT_CHARS = 2048

const SECRET_RULES: readonly { readonly tag: string; readonly pattern: RegExp }[] = [
  { tag: "PEM", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { tag: "URL_CREDS", pattern: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi },
  { tag: "AWS", pattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { tag: "GITHUB", pattern: /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g },
  { tag: "GITHUB", pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}\b/g },
  { tag: "SLACK", pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { tag: "APIKEY", pattern: /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test|proj|ant)[-_A-Za-z0-9]{16,}\b/g },
  { tag: "APIKEY", pattern: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{24,}\b/g },
  { tag: "BEARER", pattern: /(Authorization:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi },
  {
    tag: "ENV",
    pattern: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=["'`]?)([^\s"'`]{8,})(["'`]?)/gi,
  },
]

function hexBytes(bytes: Uint8Array) {
  let out = ""
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0")
  }
  return out
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return hexBytes(new Uint8Array(digest))
}

async function hmacTag(secretValue: string, salt: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(secretValue))
  return hexBytes(new Uint8Array(sig)).slice(0, 8)
}

export function shannonEntropy(text: string) {
  if (text.length === 0) return 0
  const counts = new Map<string, number>()
  for (const ch of text) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / text.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}

function isBenignHighEntropy(token: string) {
  if (/^[0-9a-f]{40}$/i.test(token)) return true // git SHA-1
  if (/^[0-9a-f]{64}$/i.test(token)) return true // SHA-256 hex
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return true // UUID
  if ((token.startsWith("http://") || token.startsWith("https://")) && !token.includes("@") && !token.includes("?")) {
    return true
  }
  // Only exempt structured file paths made of short low-entropy path segments (not Base64 secrets containing '/').
  if (/^[a-zA-Z0-9._-]{1,24}(?:\/[a-zA-Z0-9._-]{1,24})+$/.test(token)) {
    const segments = token.split("/")
    if (segments.every((seg) => shannonEntropy(seg) < 4.0)) return true
  }
  return false
}

type SpanReplacement = {
  readonly start: number
  readonly end: number
  readonly value: string
}

function applyReplacements(text: string, replacements: readonly SpanReplacement[]): string {
  if (replacements.length === 0) return text
  const sorted = [...replacements].sort((a, b) => b.start - a.start)
  let out = text
  for (const rep of sorted) {
    out = `${out.slice(0, rep.start)}${rep.value}${out.slice(rep.end)}`
  }
  return out
}

export async function scrubText(input: string, hmacSalt: string): Promise<{ text: string; redactions: number }> {
  let text = input
  let redactions = 0

  for (const rule of SECRET_RULES) {
    const replacements: SpanReplacement[] = []
    for (const match of text.matchAll(rule.pattern)) {
      const full = match[0]
      if (!full || match.index === undefined) continue
      const prefix = match[1] && match[2] ? match[1] : ""
      const secretPart = match[1] && match[2] ? match[2] : full
      const suffix = match[3] ?? ""
      if (secretPart.startsWith("<SECRET:")) continue
      const tag = await hmacTag(secretPart, hmacSalt)
      replacements.push({
        start: match.index,
        end: match.index + full.length,
        value: `${prefix}<SECRET:${rule.tag}:${tag}>${suffix}`,
      })
      redactions += 1
    }
    text = applyReplacements(text, replacements)
  }

  // High-entropy token sweep (e.g., unstructured base64/random secrets)
  const highEntropyReplacements: SpanReplacement[] = []
  for (const match of text.matchAll(/(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{28,}(?![A-Za-z0-9+/=_-])/g)) {
    const token = match[0]
    if (!token || match.index === undefined) continue
    if (token.startsWith("<SECRET:") || isBenignHighEntropy(token)) continue
    if (shannonEntropy(token) >= 4.3) {
      const tag = await hmacTag(token, hmacSalt)
      highEntropyReplacements.push({
        start: match.index,
        end: match.index + token.length,
        value: `<SECRET:HIGH_ENTROPY:${tag}>`,
      })
      redactions += 1
    }
  }
  text = applyReplacements(text, highEntropyReplacements)

  return { text, redactions }
}

function trimToolOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return { text, truncated: false }
  const head = text.slice(0, 900)
  const tail = text.slice(-900)
  const omitted = text.length - 1800
  return {
    text: `${head}\n... [${omitted} chars of tool output stripped] ...\n${tail}`,
    truncated: true,
  }
}

export async function scrubChatBundle(
  input: ChatBundleInput,
  hmacSalt = "bwf-context-v1",
): Promise<ScrubbedChatBundle> {
  let redactions = 0
  let truncatedToolOutputs = 0

  const scrubbedSessionId = await scrubText(input.sessionId, hmacSalt)
  redactions += scrubbedSessionId.redactions

  const scrubbedIntent = await scrubText(input.intent, hmacSalt)
  redactions += scrubbedIntent.redactions

  const turns: ChatTurn[] = []
  for (const turn of input.turns) {
    const scrubbed = await scrubText(turn.text, hmacSalt)
    redactions += scrubbed.redactions
    const trimmed = turn.role === "tool" ? trimToolOutput(scrubbed.text) : { text: scrubbed.text, truncated: false }
    if (trimmed.truncated) truncatedToolOutputs += 1
    const scrubbedToolName = turn.toolName ? await scrubText(turn.toolName, hmacSalt) : undefined
    if (scrubbedToolName) redactions += scrubbedToolName.redactions
    turns.push({
      ...turn,
      text: trimmed.text,
      ...(scrubbedToolName ? { toolName: scrubbedToolName.text } : null),
    })
  }

  const entityMap: EntityAttribution[] = []
  for (const item of input.entityMap) {
    const scrubbedFile = await scrubText(item.file, hmacSalt)
    const scrubbedEntity = await scrubText(item.entity, hmacSalt)
    redactions += scrubbedFile.redactions + scrubbedEntity.redactions
    entityMap.push({
      ...item,
      file: scrubbedFile.text,
      entity: scrubbedEntity.text,
    })
  }

  return {
    schemaVersion: 1,
    sessionId: scrubbedSessionId.text,
    agent: input.agent,
    intent: scrubbedIntent.text,
    turns,
    entityMap,
    redactions,
    truncatedToolOutputs,
  }
}
