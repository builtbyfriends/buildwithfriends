#!/usr/bin/env bun
/**
 * Loopback stand-in server for all external services + readable local inbox + movable clock.
 * Runs per copy on 127.0.0.1:<mockPort>. Zero outbound network traffic.
 */
import { createHmac } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { asNumber, asString, isJsonObject, parseJsonObject } from "./json.ts"
import type { JsonValue } from "./json.ts"

const PORT = Number(process.env.BWF_MOCK_PORT || "5190")
const STATE_DIR = process.env.BWF_STATE_DIR || path.resolve(".cloudflare/agent/default")
const GATEWAY_URL = process.env.BWF_GATEWAY_URL || "https://localhost:8787"
const GITHUB_WEBHOOK_SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET || "agent-mock-webhook-secret"

export type ProviderName = "email" | "linear" | "github" | "triage" | "stt" | "braid" | "google"
export type OutcomeMode =
  | "ok"
  | "refuse"
  | "confirm"
  | "delay"
  | "reverse"
  | "dispute"
  | "timeout"
  | "down"
  | "lost_response"
  | "malformed_json"

const PROVIDERS: ReadonlySet<string> = new Set(["email", "linear", "github", "triage", "stt", "braid", "google"])
const OUTCOMES: ReadonlySet<string> = new Set([
  "ok",
  "refuse",
  "confirm",
  "delay",
  "reverse",
  "dispute",
  "timeout",
  "down",
  "lost_response",
  "malformed_json",
])

function isProviderName(v: string): v is ProviderName {
  return PROVIDERS.has(v)
}

function isOutcomeMode(v: string): v is OutcomeMode {
  return OUTCOMES.has(v)
}

interface RecordedCall {
  readonly id: number
  readonly ts: string
  readonly provider: ProviderName
  readonly method: string
  readonly path: string
  readonly outcome: OutcomeMode
  readonly status: number
  readonly traceId?: string
}

interface StuckJob {
  readonly id: string
  readonly kind: "webhook" | "email" | "cron"
  readonly target: string
  readonly payload: JsonValue
  status: "failed" | "waiting" | "done"
  error?: string
  attempts: number
}

interface InboxMessage {
  readonly id: string
  readonly source: "auth" | "api" | "mock"
  readonly from: string
  readonly to: string
  readonly subject: string
  readonly text: string
  readonly html: string
  readonly code?: string
  readonly links: ReadonlyArray<string>
  readonly delivered: boolean
}

const providerOutcomes: Record<ProviderName, OutcomeMode> = {
  email: "ok",
  linear: "ok",
  github: "ok",
  triage: "ok",
  stt: "ok",
  braid: "ok",
  google: "ok",
}

const providerModes: Record<ProviderName, "fake" | "test"> = {
  email: "fake",
  linear: "fake",
  github: "fake",
  triage: "fake",
  stt: "fake",
  braid: "fake",
  google: "fake",
}

let clockOffsetMs = 0
let callSeq = 0
const calls: RecordedCall[] = []
const stuckJobs: StuckJob[] = []
const syntheticInbox: InboxMessage[] = []
const cronRuns: Array<{ readonly job: string; readonly ts: string; readonly daysAdvanced: number }> = []

function nowMs(): number {
  return Date.now() + clockOffsetMs
}

function nowIso(): string {
  return new Date(nowMs()).toISOString()
}

function recordCall(provider: ProviderName, req: Request, outcome: OutcomeMode, status: number): void {
  const url = new URL(req.url)
  callSeq += 1
  calls.push({
    id: callSeq,
    ts: nowIso(),
    provider,
    method: req.method,
    path: url.pathname,
    outcome,
    status,
    traceId: req.headers.get("x-bwf-trace-id") ?? undefined,
  })
  if (calls.length > 500) calls.shift()
}

function parseLogInbox(logFile: string, source: "auth" | "api"): InboxMessage[] {
  const full = path.join(STATE_DIR, logFile)
  if (!existsSync(full)) return []
  const lines = readFileSync(full, "utf8").split("\n")
  const out: InboxMessage[] = []
  let from = ""
  let to = ""
  let subject = ""
  let textPath = ""
  let idx = 0
  for (const line of lines) {
    if (line.startsWith("From: ")) from = line.slice(6).trim()
    else if (line.startsWith("To: ")) to = line.slice(4).trim()
    else if (line.startsWith("Subject: ")) subject = line.slice(9).trim()
    else if (line.startsWith("Text: ")) textPath = line.slice(6).trim()
    else if (line.startsWith("HTML: ")) {
      const htmlPath = line.slice(6).trim()
      const text = textPath && existsSync(textPath) ? readFileSync(textPath, "utf8") : ""
      const html = htmlPath && existsSync(htmlPath) ? readFileSync(htmlPath, "utf8") : ""
      const code = text.match(/\b([0-9]{6})\b/)?.[1]
      const links = [
        ...new Set([...(text.match(/https?:\/\/[^\s"'<>]+/g) ?? []), ...(html.match(/https?:\/\/[^\s"'<>]+/g) ?? [])]),
      ]
      idx += 1
      out.push({
        id: `${source}-${idx}`,
        source,
        from,
        to,
        subject,
        text,
        html,
        code,
        links,
        delivered: providerOutcomes.email !== "refuse" && providerOutcomes.email !== "down",
      })
    }
  }
  return out
}

function allInboxMessages(toFilter?: string): InboxMessage[] {
  const all = [...parseLogInbox("auth.log", "auth"), ...parseLogInbox("api.log", "api"), ...syntheticInbox]
  if (!toFilter) return all
  const needle = toFilter.toLowerCase()
  return all.filter((m) => m.to.toLowerCase().includes(needle))
}

async function applyFault(provider: ProviderName, req: Request): Promise<Response | null> {
  const mode = providerOutcomes[provider]
  if (mode === "ok") return null
  if (mode === "delay") {
    await Bun.sleep(600)
    return null
  }
  if (mode === "timeout") {
    await Bun.sleep(1500)
    recordCall(provider, req, mode, 504)
    return Response.json({ error: `${provider} timeout` }, { status: 504 })
  }
  if (mode === "down") {
    recordCall(provider, req, mode, 503)
    return Response.json({ error: `${provider} unavailable` }, { status: 503 })
  }
  if (mode === "refuse") {
    recordCall(provider, req, mode, 403)
    return Response.json({ error: `${provider} refused` }, { status: 403 })
  }
  if (mode === "confirm") {
    recordCall(provider, req, mode, 202)
    return Response.json({ status: "confirmation_required", provider }, { status: 202 })
  }
  if (mode === "reverse") {
    recordCall(provider, req, mode, 200)
    return Response.json({ status: "reversed", provider }, { status: 200 })
  }
  if (mode === "dispute") {
    recordCall(provider, req, mode, 409)
    return Response.json({ status: "disputed", provider }, { status: 409 })
  }
  if (mode === "malformed_json") {
    recordCall(provider, req, mode, 200)
    return new Response("{broken json", { status: 200, headers: { "content-type": "application/json" } })
  }
  if (mode === "lost_response") {
    stuckJobs.push({
      id: `lost-${Date.now()}-${callSeq}`,
      kind: "webhook",
      target: new URL(req.url).pathname,
      payload: { provider, applied: true },
      status: "waiting",
      error: "response lost after work succeeded",
      attempts: 1,
    })
    recordCall(provider, req, mode, 502)
    return Response.json({ error: "upstream response lost after mutation", applied: true }, { status: 502 })
  }
  return null
}

async function deliverWebhook(
  provider: "github",
  targetPath: string,
  payload: JsonValue,
  delivery: "ok" | "late" | "duplicate" | "out_of_order" | "fail",
): Promise<{ delivered: number; statuses: number[]; jobId?: string }> {
  const body = JSON.stringify(payload)
  const headerName = "x-hub-signature-256"
  const sign = (raw: string) => {
    const sig = createHmac("sha256", GITHUB_WEBHOOK_SECRET).update(raw).digest("hex")
    return `sha256=${sig}`
  }

  if (delivery === "fail") {
    const job: StuckJob = {
      id: `wh-${Date.now()}-${stuckJobs.length + 1}`,
      kind: "webhook",
      target: targetPath,
      payload: { provider, payload },
      status: "failed",
      error: "simulated delivery failure",
      attempts: 1,
    }
    stuckJobs.push(job)
    return { delivered: 0, statuses: [503], jobId: job.id }
  }

  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const sendOnce = async (b: string) => {
    const res = await fetch(`${GATEWAY_URL}${targetPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [headerName]: sign(b),
        ...(provider === "github" ? { "x-github-event": "push" } : null),
      },
      body: b,
    })
    return res.status
  }

  if (delivery === "late") await Bun.sleep(250)
  const statuses: number[] = []
  if (delivery === "duplicate") {
    statuses.push(await sendOnce(body))
    statuses.push(await sendOnce(body))
  } else if (delivery === "out_of_order") {
    const base = isJsonObject(payload) ? payload : {}
    const second = JSON.stringify({ ...base, seq: 2 })
    const first = JSON.stringify({ ...base, seq: 1 })
    statuses.push(await sendOnce(second))
    statuses.push(await sendOnce(first))
  } else {
    statuses.push(await sendOnce(body))
  }
  return { delivered: statuses.length, statuses }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)
    const p = url.pathname

    if (p === "/_mock/health") {
      return Response.json({
        ok: true,
        port: PORT,
        now: nowIso(),
        clockOffsetMs,
        outcomes: providerOutcomes,
        modes: providerModes,
        calls: calls.length,
        inbox: allInboxMessages().length,
        stuck: stuckJobs.filter((j) => j.status !== "done").length,
      })
    }

    if (p === "/_mock/outcome" && req.method === "POST") {
      const body = parseJsonObject(await req.text())
      const provider = asString(body.provider)
      const outcome = asString(body.outcome)
      if (!isProviderName(provider) || !isOutcomeMode(outcome)) {
        return Response.json({ error: `Invalid provider/outcome: ${provider}/${outcome}` }, { status: 400 })
      }
      providerOutcomes[provider] = outcome
      return Response.json({ provider, outcome })
    }

    if (p === "/_mock/mode" && req.method === "POST") {
      const body = parseJsonObject(await req.text())
      const provider = asString(body.provider)
      const mode = asString(body.mode)
      if (!isProviderName(provider) || (mode !== "fake" && mode !== "test")) {
        return Response.json({ error: `Invalid provider/mode: ${provider}/${mode}` }, { status: 400 })
      }
      providerModes[provider] = mode
      return Response.json({ provider, mode })
    }

    if (p === "/_mock/clock") {
      if (req.method === "POST") {
        const body = parseJsonObject(await req.text())
        const action = asString(body.action)
        if (action === "reset") {
          clockOffsetMs = 0
        } else if (action === "set") {
          const iso = asString(body.iso)
          const parsed = Date.parse(iso)
          if (!iso || Number.isNaN(parsed)) {
            return Response.json({ error: `Invalid ISO timestamp: ${iso}` }, { status: 400 })
          }
          clockOffsetMs = parsed - Date.now()
        } else if (action === "advance") {
          const ms = asNumber(body.ms)
          clockOffsetMs += ms
          const days = Math.max(1, Math.floor(ms / 86_400_000))
          cronRuns.push({ job: "daily_tick", ts: nowIso(), daysAdvanced: days })
        }
      }
      return Response.json({ now: nowIso(), clockOffsetMs, cronRuns: cronRuns.slice(-10) })
    }

    if (p === "/_mock/cron" && req.method === "POST") {
      const body = parseJsonObject(await req.text())
      const job = asString(body.job, "all")
      const run = { job, ts: nowIso(), daysAdvanced: 0 }
      cronRuns.push(run)
      return Response.json({ ok: true, run })
    }

    if (p === "/_mock/inbox") {
      if (req.method === "POST") {
        const body = parseJsonObject(await req.text())
        const text = asString(body.text)
        const to = asString(body.to)
        const delivered = providerOutcomes.email !== "refuse" && providerOutcomes.email !== "down"
        const msg: InboxMessage = {
          id: `mock-${syntheticInbox.length + 1}`,
          source: "mock",
          from: asString(body.from, "noreply@bwf.example"),
          to,
          subject: asString(body.subject),
          text,
          html: asString(body.html),
          code: text.match(/\b([0-9]{6})\b/)?.[1],
          links: text.match(/https?:\/\/[^\s"'<>]+/g) ?? [],
          delivered,
        }
        if (!delivered) {
          stuckJobs.push({
            id: `mail-${msg.id}`,
            kind: "email",
            target: to,
            payload: { id: msg.id, to: msg.to, subject: msg.subject },
            status: "failed",
            error: `email provider ${providerOutcomes.email}`,
            attempts: 1,
          })
          return Response.json({ error: `email ${providerOutcomes.email}`, jobId: `mail-${msg.id}` }, { status: 503 })
        }
        syntheticInbox.push(msg)
        return Response.json(msg)
      }
      const to = url.searchParams.get("to") ?? undefined
      const id = url.searchParams.get("id") ?? undefined
      const list = allInboxMessages(to)
      if (id) {
        const found = list.find((m) => m.id === id)
        return found ? Response.json(found) : Response.json({ error: "not found" }, { status: 404 })
      }
      return Response.json({
        count: list.length,
        messages: list.map((m) => ({
          id: m.id,
          source: m.source,
          to: m.to,
          subject: m.subject,
          code: m.code,
          links: m.links.length,
          delivered: m.delivered,
        })),
      })
    }

    if (p === "/_mock/webhook" && req.method === "POST") {
      const body = parseJsonObject(await req.text())
      const provider = "github" as const
      const target = asString(body.target) || "/api/github/webhook"
      const rawDel = asString(body.delivery, "ok")
      const delivery =
        rawDel === "late" || rawDel === "duplicate" || rawDel === "out_of_order" || rawDel === "fail" ? rawDel : "ok"
      const payload: JsonValue = body.payload ?? { test: true }
      const result = await deliverWebhook(provider, target, payload, delivery)
      return Response.json(result)
    }

    if (p === "/_mock/calls") {
      const provider = url.searchParams.get("provider")
      const filtered = provider ? calls.filter((c) => c.provider === provider) : calls
      return Response.json({ count: filtered.length, calls: filtered.slice(-50) })
    }

    if (p === "/_mock/stuck") {
      if (req.method === "POST") {
        const body = parseJsonObject(await req.text())
        const id = asString(body.id)
        const job = stuckJobs.find((j) => j.id === id)
        if (!job) return Response.json({ error: "job not found" }, { status: 404 })
        job.attempts += 1
        if (job.kind === "webhook") {
          const pObj = isJsonObject(job.payload) ? job.payload : {}
          const res = await deliverWebhook("github", job.target, pObj.payload ?? { retried: true }, "ok")
          const allOk = res.statuses.length > 0 && res.statuses.every((s) => s >= 200 && s < 300)
          if (!allOk) {
            job.status = "failed"
            job.error = `retry HTTP ${res.statuses.join(",")}`
            return Response.json({ ok: false, job, delivery: res }, { status: 502 })
          }
          job.status = "done"
          job.error = undefined
          return Response.json({ ok: true, job, delivery: res })
        }
        job.status = "done"
        job.error = undefined
        return Response.json({ ok: true, job })
      }
      return Response.json({
        count: stuckJobs.filter((j) => j.status !== "done").length,
        jobs: stuckJobs,
      })
    }

    if (p === "/v1/chat/completions") {
      const fault = await applyFault("triage", req)
      if (fault) return fault
      recordCall("triage", req, "ok", 200)
      return Response.json({
        id: `chatcmpl-mock-${callSeq}`,
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({ urgency: 2, hide: false, reason: "mock-triage" }),
            },
          },
        ],
      })
    }

    if (p === "/v1/audio/transcriptions") {
      const fault = await applyFault("stt", req)
      if (fault) return fault
      recordCall("stt", req, "ok", 200)
      return Response.json({ text: "mock voice transcript", duration_ms: 420 })
    }

    if (p === "/graphql") {
      const fault = await applyFault("linear", req)
      if (fault) return fault
      recordCall("linear", req, "ok", 200)
      return Response.json({ data: { viewer: { id: "lin_mock", name: "Mock Linear" }, issues: { nodes: [] } } })
    }

    if (p.startsWith("/braid/")) {
      const fault = await applyFault("braid", req)
      if (fault) return fault
      recordCall("braid", req, "ok", 200)
      return Response.json({ runs: [], changes: [], locks: [] })
    }

    if (p.startsWith("/github/")) {
      const fault = await applyFault("github", req)
      if (fault) return fault
      recordCall("github", req, "ok", 200)
      return Response.json({ ok: true, items: [] })
    }

    if (p === "/google/userinfo") {
      const fault = await applyFault("google", req)
      if (fault) return fault
      recordCall("google", req, "ok", 200)
      return Response.json({ email: "ada@bwf.example", email_verified: true, name: "Ada Owner" })
    }

    return Response.json({ error: `unknown mock route ${p}` }, { status: 404 })
  },
})

console.log(`mock-server listening on http://127.0.0.1:${server.port}`)
