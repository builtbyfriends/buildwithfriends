#!/usr/bin/env bun
// Posts deploy or desktop-release annotations to Axiom (POST https://api.axiom.co/v2/annotations)
// so AI agents investigating bwf-prod-logs and bwf-prod-traces can correlate anomalies to releases.
import { parseArgs } from "node:util"

const USAGE = `Usage: bun script/axiom-annotate.ts --type <type> --title <title> [options]

Options:
  --type <type>          Annotation type: deploy | desktop-release (lowercase, digits, hyphens)
  --title <text>         Title shown on charts, e.g. bwf-edge-gateway@abc1234
  --time <rfc3339>       Rollout start time in RFC3339 (default: now)
  --end-time <rfc3339>   Rollout end time in RFC3339 (optional)
  --url <url>            Commit or Braid change URL (optional)
  --description <text>   Optional description (max 512 chars)
  --datasets <csv>       Target datasets (default: bwf-prod-logs,bwf-prod-traces)
  --require-token        Fail with exit 1 if AXIOM_API_TOKEN is unset
  -h, --help             Show help`

const parsed = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: false,
  options: {
    type: { type: "string" },
    title: { type: "string" },
    time: { type: "string" },
    "end-time": { type: "string" },
    url: { type: "string" },
    description: { type: "string" },
    datasets: { type: "string", default: "bwf-prod-logs,bwf-prod-traces" },
    "require-token": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
})

if (parsed.values.help) {
  console.log(USAGE)
  process.exit(0)
}

const type = parsed.values.type?.trim()
const title = parsed.values.title?.trim()
if (!type || !title) {
  console.error("axiom-annotate: --type and --title are required")
  process.exit(1)
}

const proxyUrl = process.env.AXIOM_API_TOKEN_PROXY_URL?.trim()
const token = process.env.AXIOM_API_TOKEN?.trim()
if (!token && !proxyUrl) {
  const msg = "axiom-annotate: AXIOM_API_TOKEN is not set; skipping Axiom annotation"
  if (parsed.values["require-token"]) {
    console.error(msg)
    process.exit(1)
  }
  console.warn(msg)
  process.exit(0)
}

const datasets = (parsed.values.datasets ?? "bwf-prod-logs,bwf-prod-traces")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)

type AxiomAnnotationPayload = {
  datasets: string[]
  type: string
  title: string
  time: string
  endTime?: string
  url?: string
  description?: string
}

const payload: AxiomAnnotationPayload = {
  datasets,
  type,
  title,
  time: parsed.values.time?.trim() || new Date().toISOString(),
}

if (parsed.values["end-time"]?.trim()) payload.endTime = parsed.values["end-time"].trim()
if (parsed.values.url?.trim()) payload.url = parsed.values.url.trim()
if (parsed.values.description?.trim()) payload.description = parsed.values.description.trim().slice(0, 512)

const baseUrl = (proxyUrl || process.env.AXIOM_API_URL?.trim() || "https://api.axiom.co").replace(/\/+$/, "")
const headers: Record<string, string> = { "Content-Type": "application/json" }
if (!proxyUrl && token) headers.Authorization = `Bearer ${token}`
const response = await fetch(`${baseUrl}/v2/annotations`, {
  method: "POST",
  headers,
  body: JSON.stringify(payload),
})

if (!response.ok) {
  const body = await response.text()
  console.error(`axiom-annotate: POST /v2/annotations failed (${response.status}): ${body}`)
  process.exit(1)
}

const rawCreated: unknown = await response.json()
const createdId =
  typeof rawCreated === "object" && rawCreated !== null && "id" in rawCreated && typeof rawCreated.id === "string"
    ? rawCreated.id
    : "annotation"
const createdType =
  typeof rawCreated === "object" && rawCreated !== null && "type" in rawCreated && typeof rawCreated.type === "string"
    ? rawCreated.type
    : type
const createdTitle =
  typeof rawCreated === "object" && rawCreated !== null && "title" in rawCreated && typeof rawCreated.title === "string"
    ? rawCreated.title
    : title
console.log(`axiom-annotate: created ${createdId} (${createdType}: ${createdTitle})`)
