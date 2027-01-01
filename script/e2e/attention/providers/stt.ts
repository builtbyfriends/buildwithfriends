import type { RecordedRequest, SttFaultMode } from "../lib/types.ts"

export type SttServerOptions = {
  apiKey?: string
  model?: string
  timeoutDelayMs?: number
}

export type SttRecordedRequest = RecordedRequest & {
  audioBytes: number
  promptHint: string | null
  transcript: string | null
}

export type SttProviderHandle = {
  url: string
  port: number
  apiKey: string
  model: string
  requests: SttRecordedRequest[]
  setFaultMode: (mode: SttFaultMode) => void
  reset: () => void
  stop: () => void
}

const PCM_TEXT_PREFIX = "BWF_PCM_TEXT:"

function recordHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function deriveTranscript(audioBytes: Uint8Array, explicitHeader: string | null, promptHint: string | null): string {
  if (explicitHeader && explicitHeader.trim().length > 0) {
    return explicitHeader.trim()
  }

  const decoded = new TextDecoder().decode(audioBytes)
  const markerIndex = decoded.indexOf(PCM_TEXT_PREFIX)
  if (markerIndex !== -1) {
    const extracted = decoded.slice(markerIndex + PCM_TEXT_PREFIX.length).trim()
    if (extracted.length > 0) return extracted
  }

  if (promptHint && promptHint.toLowerCase().includes("steer")) {
    return "Focus on the failing edge case first and rerun verification."
  }
  if (promptHint && promptHint.toLowerCase().includes("concise")) {
    return "LGTM, ship it."
  }
  return "Looks good to me, let us ship this update."
}

async function extractAudioAndPrompt(
  req: Request,
): Promise<{ ok: true; bytes: Uint8Array; promptHint: string | null } | { ok: false; error: string }> {
  const contentType = req.headers.get("content-type") ?? ""
  if (contentType.toLowerCase().includes("multipart/form-data")) {
    let form: FormData
    try {
      form = await req.formData()
    } catch {
      return { ok: false, error: "Malformed multipart/form-data payload" }
    }
    const fileField = form.get("file") ?? form.get("audio")
    const promptField = form.get("prompt") ?? form.get("style")
    const promptHint = typeof promptField === "string" && promptField.trim().length > 0 ? promptField.trim() : null

    if (
      typeof fileField === "object" &&
      fileField !== null &&
      "arrayBuffer" in fileField &&
      typeof fileField.arrayBuffer === "function"
    ) {
      const buf = await fileField.arrayBuffer()
      return { ok: true, bytes: new Uint8Array(buf), promptHint }
    }
    if (typeof fileField === "string") {
      return { ok: true, bytes: new TextEncoder().encode(fileField), promptHint }
    }
    return { ok: true, bytes: new Uint8Array(0), promptHint }
  }

  const buf = await req.arrayBuffer()
  const promptHint = req.headers.get("x-e2e-prompt") ?? req.headers.get("x-e2e-style")
  return { ok: true, bytes: new Uint8Array(buf), promptHint }
}

export function startSttProvider(options: SttServerOptions = {}): SttProviderHandle {
  const apiKey = options.apiKey ?? "e2e-stt-key"
  const model = options.model ?? "whisper-1-e2e"
  const timeoutDelayMs = options.timeoutDelayMs ?? 5000

  const requests: SttRecordedRequest[] = []
  let faultMode: SttFaultMode = "ok"
  let seq = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const headers = recordHeaders(req.headers)
      seq += 1

      const authHeader = req.headers.get("authorization")
      if (authHeader !== `Bearer ${apiKey}`) {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: null,
          transcript: null,
        })
        return jsonResponse({ error: { message: "Invalid STT API key", type: "authentication_error" } }, 401)
      }

      if (req.method !== "POST" || url.pathname !== "/v1/audio/transcriptions") {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: null,
          transcript: null,
        })
        return jsonResponse({ error: { message: "Not found" } }, 404)
      }

      if (faultMode === "http_503") {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: null,
          transcript: null,
        })
        return jsonResponse({ error: { message: "Simulated STT 503 unavailable" } }, 503)
      }
      if (faultMode === "timeout") {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: null,
          transcript: null,
        })
        await Bun.sleep(timeoutDelayMs)
        return jsonResponse({ error: { message: "Simulated STT timeout" } }, 504)
      }

      const extracted = await extractAudioAndPrompt(req)
      if (!extracted.ok) {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: null,
          transcript: null,
        })
        return jsonResponse({ error: "malformed_multipart", message: extracted.error }, 400)
      }
      if (extracted.bytes.byteLength === 0) {
        requests.push({
          id: `stt-${seq}`,
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers,
          bodyText: "",
          bodyJson: null,
          timestamp: Date.now(),
          audioBytes: 0,
          promptHint: extracted.promptHint,
          transcript: null,
        })
        return jsonResponse({ error: "empty_audio", message: "Audio payload must not be empty" }, 400)
      }

      const transcript = deriveTranscript(extracted.bytes, req.headers.get("x-e2e-transcript"), extracted.promptHint)
      const durationMs = Math.max(100, Math.round(extracted.bytes.byteLength / 32))

      requests.push({
        id: `stt-${seq}`,
        method: req.method,
        path: url.pathname,
        query: url.search,
        headers,
        bodyText: `<binary:${extracted.bytes.byteLength}B>`,
        bodyJson: null,
        timestamp: Date.now(),
        audioBytes: extracted.bytes.byteLength,
        promptHint: extracted.promptHint,
        transcript,
      })

      return jsonResponse({
        text: transcript,
        duration_ms: durationMs,
        bytes: extracted.bytes.byteLength,
        model,
      })
    },
  })

  const port = server.port
  if (port === undefined) {
    void server.stop(true)
    throw new Error("STT provider server failed to bind an ephemeral port")
  }

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    apiKey,
    model,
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
