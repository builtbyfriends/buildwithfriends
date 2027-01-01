export * as AttentionStt from "./stt.js"

import type { Attention } from "@bwf/schema/attention"

export const DEFAULT_BASE_URL = "https://api.openai.com"
export const DEFAULT_MODEL = "whisper-1"
export const DEFAULT_TIMEOUT_MS = 3_500
const MAX_TIMEOUT_MS = 4_500
const MAX_PROMPT_CHARS = 800

export interface SttProviderConfig {
  readonly baseURL?: string | null
  readonly apiKey?: string | null
  readonly model?: string | null
  readonly timeoutMs?: number
}

export interface TranscribeInput {
  readonly audio: Uint8Array
  readonly contentType?: string | null
  readonly filename?: string | null
  readonly mode?: Attention.VoiceTranscribeMode
  readonly styleHint?: string | null
  readonly standingRules?: ReadonlyArray<string>
  readonly explicitTranscript?: string | null
}

export interface TranscribeError {
  readonly ok: false
  readonly status: 400 | 502 | 503 | 504
  readonly code: string
  readonly message: string
}

export interface TranscribeSuccess {
  readonly ok: true
  readonly result: Attention.VoiceTranscribeResult
}

export type TranscribeOutcome = TranscribeSuccess | TranscribeError

export function normalizeStandingRules(rules: ReadonlyArray<string> | undefined): Array<string> {
  if (!rules || rules.length === 0) return []
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const raw of rules) {
    for (const line of raw.split(/\r?\n/u)) {
      const cleaned = line
        .trim()
        .replace(/^[-*•]+\s+/u, "")
        .replace(/^\d+\.\s+/u, "")
        .trim()
      if (!cleaned || cleaned.startsWith("#")) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(cleaned)
    }
  }
  return out
}

export function buildPromptHint(input: {
  readonly mode: Attention.VoiceTranscribeMode
  readonly styleHint?: string | null
  readonly rules: ReadonlyArray<string>
}): string {
  const parts: Array<string> = []
  if (input.mode === "steer") parts.push("mode: steer")
  const hint = input.styleHint?.trim()
  if (hint) parts.push(`style: ${hint}`)
  if (input.rules.length > 0) parts.push(`rules: ${input.rules.join("; ")}`)
  const combined = parts.join(" | ").trim()
  if (combined.length <= MAX_PROMPT_CHARS) return combined
  return combined.slice(0, MAX_PROMPT_CHARS)
}

export function applyStandingStyle(input: {
  readonly text: string
  readonly mode: Attention.VoiceTranscribeMode
  readonly styleHint?: string | null
  readonly rules: ReadonlyArray<string>
}): { readonly styledDraft: string; readonly appliedRules: Array<string> } {
  const raw = input.text.replaceAll(/\s+/gu, " ").trim()
  if (!raw) return { styledDraft: "", appliedRules: [] }

  const appliedRules: Array<string> = []
  const hint = input.styleHint?.trim() ?? ""
  const directiveCorpus = [hint, ...input.rules].join("\n").toLowerCase()

  const stripFiller = /concise|direct|brief|short|no filler|skip.*greeting|no greeting|single[- ]sentence/u.test(
    directiveCorpus,
  )
  const useBullets = /\bbullet(ed|s)?\b/u.test(directiveCorpus)

  let draft = raw

  if (input.mode === "steer") {
    const strippedSteer = draft.replace(/^(?:\/steer|steer)\s*[:,-]?\s+/iu, "").trim()
    if (strippedSteer) draft = strippedSteer
  }

  if (stripFiller) {
    const withoutGreeting = draft
      .replace(/^(?:(?:hello|hi|hey|dear)\b[^,.!?]{0,24}[,.!]\s*)+/iu, "")
      .replace(/^(?:(?:um|uh|well|so|actually|basically)[,\s]+)+/iu, "")
      .trim()
    if (withoutGreeting.length >= 4) {
      draft = withoutGreeting
      appliedRules.push("concise_direct")
    }
  }

  if (useBullets) {
    const sentences = draft
      .split(/(?<=[.!?])\s+/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (sentences.length > 1) {
      draft = sentences.map((part) => `- ${part}`).join("\n")
      appliedRules.push("bullets")
    }
  }

  if (input.rules.length > 0 && appliedRules.length === 0) {
    appliedRules.push(...input.rules.slice(0, 3))
  }
  if (hint && !appliedRules.includes(hint)) {
    appliedRules.push(hint)
  }

  const normalized = draft.trim()
  if (!normalized) return { styledDraft: raw, appliedRules }
  return {
    styledDraft: normalized,
    appliedRules,
  }
}

export async function transcribe(input: TranscribeInput, config?: SttProviderConfig): Promise<TranscribeOutcome> {
  if (input.audio.byteLength === 0) {
    return {
      ok: false,
      status: 400,
      code: "empty_audio",
      message: "Audio payload must not be empty.",
    }
  }

  const apiKey = config?.apiKey?.trim() ?? ""
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: "stt_unconfigured",
      message: "Voice transcription provider is not configured.",
    }
  }

  const baseURL = (config?.baseURL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/u, "")
  const model = config?.model?.trim() || DEFAULT_MODEL
  const rawTimeout = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.floor(rawTimeout), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS
  const mode: Attention.VoiceTranscribeMode = input.mode === "steer" ? "steer" : "draft"
  const rules = normalizeStandingRules(input.standingRules)
  const promptHint = buildPromptHint({ mode, styleHint: input.styleHint, rules })

  const form = new FormData()
  const contentType = input.contentType?.trim() || "application/octet-stream"
  const filename = input.filename?.trim() || "audio.bin"
  form.append("file", new Blob([input.audio.slice()], { type: contentType }), filename)
  form.append("model", model)
  if (promptHint) form.append("prompt", promptHint)

  const headers = new Headers({
    authorization: `Bearer ${apiKey}`,
  })
  const explicitTranscript = input.explicitTranscript?.trim()
  if (explicitTranscript) headers.set("x-e2e-transcript", explicitTranscript)

  let response: Response
  try {
    response = await fetch(`${baseURL}/v1/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        status: 504,
        code: "stt_timeout",
        message: "Speech-to-text provider timed out.",
      }
    }
    return {
      ok: false,
      status: 503,
      code: "stt_network_error",
      message: "Speech-to-text provider is unreachable.",
    }
  }

  if (!response.ok) {
    const detail = await readUpstreamErrorMessage(response)
    if (response.status === 400) {
      return {
        ok: false,
        status: 400,
        code: "stt_bad_request",
        message: detail || "Speech-to-text provider rejected the audio payload.",
      }
    }
    if (response.status === 503) {
      return {
        ok: false,
        status: 503,
        code: "stt_unavailable",
        message: detail || "Speech-to-text provider is temporarily unavailable.",
      }
    }
    if (response.status === 504) {
      return {
        ok: false,
        status: 504,
        code: "stt_timeout",
        message: detail || "Speech-to-text provider timed out.",
      }
    }
    return {
      ok: false,
      status: 502,
      code: "stt_upstream_error",
      message: detail || `Speech-to-text provider returned HTTP ${response.status}.`,
    }
  }

  const parsed = await parseTranscriptionJson(response)
  if (!parsed) {
    return {
      ok: false,
      status: 502,
      code: "stt_invalid_response",
      message: "Speech-to-text provider returned an invalid JSON response.",
    }
  }

  const styled = applyStandingStyle({
    text: parsed.text,
    mode,
    styleHint: input.styleHint,
    rules,
  })

  return {
    ok: true,
    result: {
      text: parsed.text,
      styled_draft: styled.styledDraft,
      mode,
      ...(typeof parsed.duration_ms === "number" ? { duration_ms: parsed.duration_ms } : null),
      model: parsed.model ?? model,
      ...(styled.appliedRules.length > 0 ? { applied_rules: styled.appliedRules } : null),
    },
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === "TimeoutError" || error.name === "AbortError"
}

async function readUpstreamErrorMessage(response: Response): Promise<string> {
  try {
    const raw = await response.json<{
      readonly message?: unknown
      readonly error?: unknown
    }>()
    if (typeof raw.message === "string" && raw.message.trim()) return raw.message.trim()
    if (typeof raw.error === "string" && raw.error.trim()) return raw.error.trim()
    if (raw.error && typeof raw.error === "object" && "message" in raw.error) {
      const nested = raw.error.message
      if (typeof nested === "string" && nested.trim()) return nested.trim()
    }
    return ""
  } catch {
    return ""
  }
}

async function parseTranscriptionJson(
  response: Response,
): Promise<{ readonly text: string; readonly duration_ms?: number; readonly model?: string | null } | null> {
  try {
    const body = await response.json<{
      readonly text?: unknown
      readonly duration_ms?: unknown
      readonly model?: unknown
    }>()
    if (typeof body.text !== "string") return null
    return {
      text: body.text,
      ...(typeof body.duration_ms === "number" ? { duration_ms: body.duration_ms } : null),
      ...(typeof body.model === "string" ? { model: body.model } : null),
    }
  } catch {
    return null
  }
}
