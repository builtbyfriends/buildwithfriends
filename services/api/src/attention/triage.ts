export * as AttentionTriage from "./triage.js"

import { Option, Schema } from "effect"

import type { Attention } from "@bwf/schema/attention"

export const DEFAULT_BASE_URL = "https://ai-gateway.vercel.sh"
export const DEFAULT_MODEL = "mistral/ministral-8b"
export const OPENAI_FALLBACK_BASE_URL = "https://api.openai.com"
export const OPENAI_FALLBACK_MODEL = "gpt-4o-mini"
export const DEFAULT_TIMEOUT_MS = 2_500
export const MAX_BODY_CHARS = 1_500

export type ClassifierLevel = Attention.TriageClassifierLevel

export interface TriageProviderConfig {
  readonly enabled?: boolean
  readonly apiKey?: string | null
  readonly baseURL?: string | null
  readonly model?: string | null
  readonly timeoutMs?: number
  readonly usedByoKey?: boolean
}

export interface ClassifyItemInput {
  readonly sender?: string | null
  readonly subject?: string | null
  readonly body?: string | null
  readonly thread_context?: string | null
  readonly nearby_context?: ReadonlyArray<string>
  readonly standing_rules?: ReadonlyArray<string>
  readonly fallbackUrgency?: Attention.UrgencyLevel
}

export interface ClassifyResult {
  readonly urgency: Attention.UrgencyLevel
  readonly level: ClassifierLevel
  readonly raw_urgency: ClassifierLevel
  readonly hide: boolean
  readonly reason: string
  readonly fail_open: boolean
  readonly used_byo_key: boolean
  readonly model: string | null
}

const RULE_STOP_WORDS = new Set([
  "standing",
  "preference",
  "preferences",
  "rule",
  "rules",
  "never",
  "always",
  "hide",
  "show",
  "mute",
  "mark",
  "urgent",
  "high",
  "low",
  "priority",
  "messages",
  "message",
  "items",
  "item",
  "emails",
  "email",
  "notifications",
  "notification",
  "from",
  "matching",
  "match",
  "subject",
  "this",
  "that",
  "these",
  "those",
  "sender",
  "restored",
  "user",
  "member",
  "for",
  "the",
  "and",
  "with",
  "about",
  "all",
  "any",
  "into",
  "over",
  "under",
  "are",
  "was",
  "were",
  "not",
  "keep",
  "visible",
  "inbox",
  "triage",
  "gmail",
  "slack",
  "linear",
  "github",
  "mcp",
  "external",
])

export function mapClassifierUrgency(level: ClassifierLevel): Attention.UrgencyLevel {
  if (level === 1) return 2
  if (level === 2) return 5
  if (level === 3) return 7
  return 9
}

export function urgencyToClassifierLevel(urgency: Attention.UrgencyLevel): ClassifierLevel {
  if (urgency <= 2) return 1
  if (urgency <= 5) return 2
  if (urgency <= 7) return 3
  return 4
}

export function clampBody(body: string | null | undefined): string {
  if (!body) return ""
  return body.slice(0, MAX_BODY_CHARS)
}

export function maskApiKey(apiKey: string | null | undefined): string | null {
  const trimmed = apiKey?.trim()
  if (!trimmed) return null
  if (trimmed.length <= 8) return "****"
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`
}

function normalizeRuleLines(standingRules: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>()
  const lines: Array<string> = []
  for (const doc of standingRules) {
    for (const rawLine of doc.split(/\r?\n/)) {
      const cleaned = rawLine
        .trim()
        .replace(/^[-*•]\s+/, "")
        .trim()
      if (!cleaned) continue
      if (cleaned.startsWith("#")) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      lines.push(cleaned)
    }
  }
  return lines
}

function extractEmails(text: string): Array<string> {
  const matches = text.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g)
  return matches ?? []
}

function extractQuotedPhrases(text: string): Array<string> {
  const phrases: Array<string> = []
  const regex = /"([^"]{2,})"|'([^']{2,})'/g
  let match = regex.exec(text)
  while (match !== null) {
    const value = (match[1] ?? match[2] ?? "").trim().toLowerCase()
    if (value.length >= 2) phrases.push(value)
    match = regex.exec(text)
  }
  return phrases
}

function extractTargetTokens(text: string): Array<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9@._-]+/)
    .filter((token) => token.length >= 3 && !RULE_STOP_WORDS.has(token))
  return [...new Set(tokens)]
}

function extractExplicitFromTarget(text: string): string | undefined {
  const match = /\bfrom\s+(?:"([^"]{2,})"|'([^']{2,})')/i.exec(text)
  const value = (match?.[1] ?? match?.[2] ?? "").trim().toLowerCase()
  return value.length >= 2 ? value : undefined
}

function ruleMatchesItem(rule: string, haystackLower: string): boolean {
  const emails = extractEmails(rule)
  if (emails.length > 0) {
    return emails.some((email) => haystackLower.includes(email))
  }
  const explicitFrom = extractExplicitFromTarget(rule)
  if (explicitFrom) {
    return haystackLower.includes(explicitFrom)
  }
  const phrases = extractQuotedPhrases(rule)
  if (phrases.length > 0) {
    return phrases.some((phrase) => haystackLower.includes(phrase))
  }
  const tokens = extractTargetTokens(rule)
  if (tokens.length === 0) return false
  return tokens.some((token) => haystackLower.includes(token))
}

export function filterMatchingStandingRules(
  standingRules: ReadonlyArray<string> | undefined,
  item: {
    readonly sender?: string | null
    readonly subject?: string | null
    readonly body?: string | null
  },
): Array<string> {
  if (!standingRules || standingRules.length === 0) return []
  const lines = normalizeRuleLines(standingRules)
  if (lines.length === 0) return []
  const haystackLower = [item.sender ?? "", item.subject ?? "", clampBody(item.body)].join("\n").toLowerCase()
  return lines.filter((line) => ruleMatchesItem(line, haystackLower))
}

function failOpenResult(
  cause: string,
  fallbackUrgency: Attention.UrgencyLevel,
  usedByoKey: boolean,
  model: string | null,
): ClassifyResult {
  const level = urgencyToClassifierLevel(fallbackUrgency)
  return {
    urgency: fallbackUrgency,
    level,
    raw_urgency: level,
    hide: false,
    reason: `triage_fail_open: ${cause}`,
    fail_open: true,
    used_byo_key: usedByoKey,
    model,
  }
}

const ClassificationContentSchema = Schema.fromJsonString(
  Schema.Struct({
    urgency: Schema.Literals([1, 2, 3, 4]),
    hide: Schema.Boolean,
    reason: Schema.String,
  }),
)
const decodeClassificationContent = Schema.decodeUnknownOption(ClassificationContentSchema)

const ChatCompletionResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.Array(
      Schema.Struct({
        message: Schema.Struct({
          content: Schema.String,
        }),
      }),
    ),
  }),
)
const decodeChatCompletionResponse = Schema.decodeUnknownOption(ChatCompletionResponseSchema)

function parseClassificationContent(
  rawContent: string,
): { readonly urgency: ClassifierLevel; readonly hide: boolean; readonly reason: string } | undefined {
  const trimmed = rawContent.trim()
  const unwrapped = trimmed.startsWith("```")
    ? trimmed
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim()
    : trimmed
  const parsed = decodeClassificationContent(unwrapped)
  if (Option.isNone(parsed)) return undefined
  return {
    urgency: parsed.value.urgency,
    hide: parsed.value.hide,
    reason: parsed.value.reason.trim() || "Classified",
  }
}

function buildUserPrompt(input: {
  readonly sender: string
  readonly subject: string
  readonly body: string
  readonly nearbyContext: ReadonlyArray<string>
  readonly matchingRules: ReadonlyArray<string>
}): string {
  const sections: Array<string> = []
  if (input.sender) sections.push(`Sender: ${input.sender}`)
  if (input.subject) sections.push(`Subject: ${input.subject}`)
  if (input.body) sections.push(`Body:\n${input.body}`)
  if (input.nearbyContext.length > 0) {
    sections.push(`Nearby context:\n${input.nearbyContext.map((line) => `- ${line}`).join("\n")}`)
  }
  if (input.matchingRules.length > 0) {
    sections.push(`Matching standing preference rules:\n${input.matchingRules.map((rule) => `- ${rule}`).join("\n")}`)
  }
  return sections.join("\n\n")
}

export async function classify(input: ClassifyItemInput, config?: TriageProviderConfig): Promise<ClassifyResult> {
  const fallbackUrgency: Attention.UrgencyLevel = input.fallbackUrgency ?? 5
  const usedByoKey = Boolean(config?.usedByoKey)

  if (!config || config.enabled === false) {
    return failOpenResult("triage disabled", fallbackUrgency, usedByoKey, null)
  }
  const apiKey = config.apiKey?.trim()
  if (!apiKey) {
    return failOpenResult("missing api key", fallbackUrgency, usedByoKey, null)
  }

  const isDirectOpenAiKey = usedByoKey || (apiKey.startsWith("sk-") && !config.baseURL?.trim())
  const defaultBase = isDirectOpenAiKey ? OPENAI_FALLBACK_BASE_URL : DEFAULT_BASE_URL
  const defaultModel = isDirectOpenAiKey ? OPENAI_FALLBACK_MODEL : DEFAULT_MODEL
  const model = config.model?.trim() || defaultModel
  const baseURL = (config.baseURL?.trim() || defaultBase).replace(/\/+$/, "")
  const timeoutMs =
    config.timeoutMs !== undefined && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.min(config.timeoutMs, 4_500)
      : DEFAULT_TIMEOUT_MS

  const sender = (input.sender ?? "").trim()
  const subject = (input.subject ?? "").trim()
  const clampedBody = clampBody(input.body)
  const nearbyContext: Array<string> = []
  if (input.thread_context?.trim()) {
    nearbyContext.push(input.thread_context.trim().slice(0, 500))
  }
  if (input.nearby_context) {
    for (const ctx of input.nearby_context.slice(0, 5)) {
      const cleaned = ctx.trim()
      if (cleaned) nearbyContext.push(cleaned.slice(0, 300))
    }
  }
  const matchingRules = filterMatchingStandingRules(input.standing_rules, {
    sender,
    subject,
    body: clampedBody,
  })

  const userContent = buildUserPrompt({
    sender,
    subject,
    body: clampedBody,
    nearbyContext,
    matchingRules,
  })

  const requestBody = JSON.stringify({
    model,
    temperature: 0,
    max_tokens: 160,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content:
          'You are an inbox triage classifier. Classify the message and respond ONLY with a JSON object: {"urgency": 1|2|3|4, "hide": boolean, "reason": string}. Follow any matching standing preference rules.',
      },
      {
        role: "user",
        content: userContent,
      },
    ],
  })

  let response: Response
  try {
    response = await fetch(`${baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: requestBody,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const name = error instanceof Error ? error.name : "network_error"
    const cause = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error"
    return failOpenResult(cause, fallbackUrgency, usedByoKey, model)
  }

  if (!response.ok) {
    return failOpenResult(`http_${response.status}`, fallbackUrgency, usedByoKey, model)
  }

  let rawText: string
  try {
    rawText = await response.text()
  } catch {
    return failOpenResult("read_error", fallbackUrgency, usedByoKey, model)
  }

  const outer = decodeChatCompletionResponse(rawText)
  if (Option.isNone(outer)) {
    return failOpenResult("malformed_json", fallbackUrgency, usedByoKey, model)
  }
  const content = outer.value.choices[0]?.message.content
  if (content === undefined) {
    return failOpenResult("malformed_json", fallbackUrgency, usedByoKey, model)
  }

  const classified = parseClassificationContent(content)
  if (!classified) {
    return failOpenResult("malformed_json", fallbackUrgency, usedByoKey, model)
  }

  return {
    urgency: mapClassifierUrgency(classified.urgency),
    level: classified.urgency,
    raw_urgency: classified.urgency,
    hide: classified.hide,
    reason: classified.reason,
    fail_open: false,
    used_byo_key: usedByoKey,
    model,
  }
}
