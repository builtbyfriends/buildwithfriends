import type { RecordedRequest, TriageFaultMode } from "../lib/types.ts"

export type TriageServerOptions = {
  apiKey?: string
  model?: string
  timeoutDelayMs?: number
}

export type TriageRecordedRequest = RecordedRequest & {
  authHeader: string | null
  bearerToken: string | null
  model: string | null
}

export type TriageClassification = {
  urgency: 1 | 2 | 3 | 4
  hide: boolean
  reason: string
}

export type TriageProviderHandle = {
  url: string
  port: number
  apiKey: string
  model: string
  requests: TriageRecordedRequest[]
  setFaultMode: (mode: TriageFaultMode) => void
  reset: () => void
  stop: () => void
}

const NOISE_PATTERNS: readonly { pattern: string; label: string }[] = [
  { pattern: "joined the channel", label: "channel join notification" },
  { pattern: "joined the group", label: "group join notification" },
  { pattern: "moved to done", label: "status moved to Done" },
  { pattern: "receipt", label: "automated receipt" },
  { pattern: "promo", label: "promotional email" },
  { pattern: "unsubscribe", label: "marketing newsletter" },
  { pattern: "automated notification", label: "automated notification" },
  { pattern: "auto-generated", label: "auto-generated alert" },
]

const URGENT_PATTERNS = ["urgent", "outage", "sev0", "sev1", "production down", "p0", "asap", "incident"]
const HIGH_PATTERNS = ["approve", "approval", "decision", "blocked", "review", "deadline", "handoff", "please check"]
const LOW_PATTERNS = ["fyi", "low priority", "when you have time", "no rush"]

function recordHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function parseJsonSafe(text: string): object | null {
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

function extractMessages(bodyJson: object | null): Array<{ role: string; content: string }> {
  if (bodyJson === null || !("messages" in bodyJson) || !isUnknownArray(bodyJson.messages)) return []
  const out: Array<{ role: string; content: string }> = []
  for (const msg of bodyJson.messages) {
    if (typeof msg !== "object" || msg === null) continue
    if (!("content" in msg) || typeof msg.content !== "string" || msg.content.length === 0) continue
    const role = "role" in msg && typeof msg.role === "string" ? msg.role : ""
    out.push({ role, content: msg.content })
  }
  return out
}

function extractMessageText(bodyJson: object | null): string {
  const messages = extractMessages(bodyJson)
  const nonSystem = messages.filter((msg) => msg.role !== "system")
  const selected = nonSystem.length > 0 ? nonSystem : messages
  return selected.map((msg) => msg.content).join("\n")
}

function classifyPromptText(rawText: string): TriageClassification {
  const lower = rawText.toLowerCase()

  if (lower.includes("never hide") || lower.includes("always show")) {
    return {
      urgency: lower.includes("urgent") ? 4 : 3,
      hide: false,
      reason: "Standing preference rule: never hide matching messages",
    }
  }

  if (lower.includes("always hide") || lower.includes("mute this sender")) {
    return {
      urgency: 1,
      hide: true,
      reason: "Standing preference rule: always hide matching messages",
    }
  }

  if (lower.includes("always urgent") || lower.includes("mark urgent")) {
    return {
      urgency: 4,
      hide: false,
      reason: "Standing preference rule: escalate to urgent",
    }
  }

  const matchedNoise = NOISE_PATTERNS.find((entry) => lower.includes(entry.pattern))
  if (matchedNoise) {
    return {
      urgency: 1,
      hide: true,
      reason: `Filtered routine noise (${matchedNoise.label})`,
    }
  }

  if (URGENT_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return {
      urgency: 4,
      hide: false,
      reason: "Urgent incident or time-critical ask detected",
    }
  }

  if (HIGH_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return {
      urgency: 3,
      hide: false,
      reason: "Actionable decision or review request",
    }
  }

  if (LOW_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return {
      urgency: 1,
      hide: false,
      reason: "Informational low-priority update",
    }
  }

  return {
    urgency: 2,
    hide: false,
    reason: "Standard message requiring review",
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export function startTriageProvider(options: TriageServerOptions = {}): TriageProviderHandle {
  const apiKey = options.apiKey ?? "e2e-triage-key"
  const defaultModel = options.model ?? "gpt-4o-mini-e2e"
  const timeoutDelayMs = options.timeoutDelayMs ?? 5000

  const requests: TriageRecordedRequest[] = []
  let faultMode: TriageFaultMode = "ok"
  let seq = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const bodyText = await req.text()
      const bodyJson = parseJsonSafe(bodyText)
      const authHeader = req.headers.get("authorization")
      const bearerToken =
        authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : null
      const model =
        bodyJson !== null && "model" in bodyJson && typeof bodyJson.model === "string" ? bodyJson.model : defaultModel

      seq += 1
      requests.push({
        id: `triage-${seq}`,
        method: req.method,
        path: url.pathname,
        query: url.search,
        headers: recordHeaders(req.headers),
        bodyText,
        bodyJson,
        timestamp: Date.now(),
        authHeader,
        bearerToken,
        model,
      })

      if (!bearerToken) {
        return jsonResponse({ error: { message: "Missing Bearer API key", type: "invalid_request_error" } }, 401)
      }

      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return jsonResponse({ error: { message: "Not found", type: "invalid_request_error" } }, 404)
      }

      if (faultMode === "http_500") {
        return jsonResponse({ error: { message: "Simulated triage 500", type: "server_error" } }, 500)
      }
      if (faultMode === "timeout") {
        await Bun.sleep(timeoutDelayMs)
        return jsonResponse({ error: { message: "Simulated triage timeout", type: "timeout" } }, 504)
      }
      if (faultMode === "malformed_json") {
        return new Response("{not-valid-json", {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }

      const combinedText = extractMessageText(bodyJson)
      const classification = classifyPromptText(combinedText)

      return jsonResponse({
        id: `chatcmpl-e2e-${seq}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify(classification),
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: Math.max(10, Math.ceil(combinedText.length / 4)),
          completion_tokens: 24,
          total_tokens: Math.max(34, Math.ceil(combinedText.length / 4) + 24),
        },
      })
    },
  })

  const port = server.port
  if (port === undefined) {
    void server.stop(true)
    throw new Error("Triage provider server failed to bind an ephemeral port")
  }

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    apiKey,
    model: defaultModel,
    requests,
    setFaultMode: (mode) => {
      faultMode = mode
    },
    reset() {
      requests.length = 0
      faultMode = "ok"
      seq = 0
    },
    stop() {
      void server.stop(true)
    },
  }
}
