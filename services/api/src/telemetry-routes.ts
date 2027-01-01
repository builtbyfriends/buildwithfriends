import { Telemetry } from "@bwf/schema/telemetry"
import type { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"

export const TELEMETRY_INGEST_PATH = "/api/telemetry"
const DEFAULT_AXIOM_INGEST_URL = "https://us-east-1.aws.edge.axiom.co"
const DEFAULT_AXIOM_DATASET = "bwf-prod-logs"
const DEFAULT_AXIOM_TRACES_DATASET = "bwf-prod-traces"
const DEFAULT_AXIOM_METRICS_DATASET = "bwf-prod-metrics"

const decodeBatch = Schema.decodeUnknownOption(Telemetry.IngestBatch)

export interface TelemetryOptions {
  readonly axiomToken?: string
  readonly axiomDataset?: string
  readonly axiomTracesDataset?: string
  readonly axiomMetricsDataset?: string
  readonly axiomBaseURL?: string
  readonly waitUntil?: (promise: Promise<unknown>) => void
  readonly fetchImpl?: typeof fetch
}

export interface EnrichedTelemetryEvent {
  readonly _time: string
  readonly service: { readonly name: string }
  readonly env: "prod" | "dev"
  readonly event_name: Telemetry.EventName
  readonly domain: Telemetry.Domain
  readonly signal_kind: Telemetry.SignalKind
  readonly sensitivity: Telemetry.Sensitivity
  readonly user_id: User.ID
  readonly session_id: string
  readonly device_id?: string
  readonly boot_id?: string
  readonly build_version: string
  readonly build_commit?: string
  readonly platform: Telemetry.Platform
  readonly server_rx_ms: number
  readonly mono_ns?: number
  readonly duration_ms?: number
  readonly severity: Telemetry.Severity
  readonly trace_id?: string
  readonly span_id?: string
  readonly parent_span_id?: string
  readonly workspace_id?: string
  readonly view?: string
  readonly outcome?: Telemetry.Outcome
  readonly error_code?: string
  readonly flags?: Record<string, Telemetry.PrimitiveValue>
  readonly attrs: Record<string, Telemetry.PrimitiveValue>
  readonly action_name?: string
  readonly frustration_kind?: string
  readonly target_part_id?: string
  readonly msg_tag?: string
  readonly geo_country?: string
  readonly ingested_via: "edge-proxy"
  readonly [key: `flag_${string}`]: Telemetry.PrimitiveValue
}

function json(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  })
}

async function readBodyBytes(request: Request): Promise<Uint8Array | "too_large" | "bad_encoding"> {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase()
  const raw = new Uint8Array(await request.arrayBuffer())
  if (raw.byteLength > Telemetry.MAX_BATCH_BYTES) return "too_large"
  if (!encoding || encoding === "identity") return raw
  if (encoding !== "gzip") return "bad_encoding"

  try {
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > Telemetry.MAX_BATCH_BYTES) {
        await reader.cancel()
        return "too_large"
      }
      chunks.push(value)
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return merged
  } catch {
    return "bad_encoding"
  }
}

function readGeoCountry(request: Request): string | undefined {
  const cf = (request as Request & { readonly cf?: { readonly country?: unknown } }).cf
  return typeof cf?.country === "string" && cf.country.length > 0 ? cf.country : undefined
}

function enrichBatch(
  batch: Telemetry.IngestBatch,
  userID: User.ID,
  nowMs: number,
  geoCountry: string | undefined,
): { readonly events: ReadonlyArray<EnrichedTelemetryEvent>; readonly invalidEvents: number } {
  const sessionID = Telemetry.scrubString(batch.session_id)
  const buildVersion = Telemetry.scrubString(batch.build_version)
  const env = Telemetry.classifyBuildEnv(buildVersion)
  const serviceName = batch.platform === "web" ? "bwf-web" : batch.platform === "worker" ? "bwf-worker" : "bwf-desktop"
  const deviceID = batch.device_id ? Telemetry.scrubString(batch.device_id) : undefined
  const bootID = batch.boot_id ? Telemetry.scrubString(batch.boot_id) : undefined
  const buildCommit = batch.build_commit ? Telemetry.scrubString(batch.build_commit) : undefined
  let invalidEvents = 0

  const events = batch.events.map((record) => {
    const spec = Telemetry.REGISTRY[record.name]
    const clampedTs =
      Number.isFinite(record.ts_ms) && Math.abs(nowMs - record.ts_ms) < 7 * 24 * 60 * 60 * 1000 ? record.ts_ms : nowMs
    const flags = Telemetry.sanitizeFlags(record.flags)
    const rawAttrCount = record.attrs ? Object.keys(record.attrs).length : 0
    const attrs = Telemetry.sanitizeEventAttrs(record.name, record.attrs)
    if (rawAttrCount > Object.keys(attrs).length) invalidEvents += 1
    const flatFlags: Record<`flag_${string}`, Telemetry.PrimitiveValue> = {}
    if (flags) {
      for (const [key, value] of Object.entries(flags)) {
        const safeKey = key.replaceAll(/[^A-Za-z0-9_]/g, "_")
        if (safeKey.length > 0) flatFlags[`flag_${safeKey}`] = value
      }
    }
    return {
      _time: new Date(clampedTs).toISOString(),
      service: { name: serviceName },
      env,
      event_name: record.name,
      domain: spec.domain,
      signal_kind: spec.kind,
      sensitivity: spec.sensitivity,
      user_id: userID,
      session_id: sessionID,
      ...(deviceID ? { device_id: deviceID } : null),
      ...(bootID ? { boot_id: bootID } : null),
      build_version: buildVersion,
      ...(buildCommit ? { build_commit: buildCommit } : null),
      platform: batch.platform,
      server_rx_ms: nowMs,
      ...(record.mono_ns !== undefined ? { mono_ns: record.mono_ns } : null),
      ...(record.duration_ms !== undefined && Number.isFinite(record.duration_ms)
        ? { duration_ms: record.duration_ms }
        : null),
      severity: record.severity ?? "info",
      ...(record.trace_id ? { trace_id: record.trace_id } : null),
      ...(record.span_id ? { span_id: record.span_id } : null),
      ...(record.parent_span_id ? { parent_span_id: record.parent_span_id } : null),
      ...(record.workspace_id ? { workspace_id: Telemetry.scrubString(record.workspace_id) } : null),
      ...(record.view ? { view: Telemetry.scrubString(record.view) } : null),
      ...(record.outcome ? { outcome: record.outcome } : null),
      ...(record.error_code ? { error_code: Telemetry.scrubString(record.error_code) } : null),
      ...(flags ? { flags } : null),
      ...flatFlags,
      attrs,
      ...(typeof attrs.action_name === "string" ? { action_name: attrs.action_name } : null),
      ...(typeof attrs.frustration_kind === "string" ? { frustration_kind: attrs.frustration_kind } : null),
      ...(typeof attrs.target_part_id === "string" ? { target_part_id: attrs.target_part_id } : null),
      ...(typeof attrs.msg_tag === "string" ? { msg_tag: attrs.msg_tag } : null),
      ...(geoCountry ? { geo_country: geoCountry } : null),
      ingested_via: "edge-proxy" as const,
    }
  })

  if (invalidEvents === 0) return { events, invalidEvents }

  const healthSpec = Telemetry.REGISTRY["system.telemetry.health"]
  const healthEvent: EnrichedTelemetryEvent = {
    _time: new Date(nowMs).toISOString(),
    service: { name: serviceName },
    env,
    event_name: "system.telemetry.health",
    domain: healthSpec.domain,
    signal_kind: healthSpec.kind,
    sensitivity: healthSpec.sensitivity,
    user_id: userID,
    session_id: sessionID,
    ...(deviceID ? { device_id: deviceID } : null),
    ...(bootID ? { boot_id: bootID } : null),
    build_version: buildVersion,
    ...(buildCommit ? { build_commit: buildCommit } : null),
    platform: batch.platform,
    server_rx_ms: nowMs,
    severity: "warn",
    outcome: "error",
    error_code: "invalid_event_attrs",
    attrs: { invalid_events: invalidEvents },
    ...(geoCountry ? { geo_country: geoCountry } : null),
    ingested_via: "edge-proxy",
  }

  return { events: [...events, healthEvent], invalidEvents }
}

type OtlpAttrValue =
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly stringValue: string }

interface OtlpAttr {
  readonly key: string
  readonly value: OtlpAttrValue
}

interface OtlpGaugeDataPoint {
  readonly timeUnixNano: string
  readonly asDouble: number
  readonly attributes?: ReadonlyArray<OtlpAttr>
}

interface OtlpSumDataPoint {
  readonly startTimeUnixNano: string
  readonly timeUnixNano: string
  readonly asInt: string
  readonly attributes: ReadonlyArray<OtlpAttr>
}

type OtlpMetric =
  | {
      readonly name: string
      readonly unit: string
      readonly sum: {
        readonly aggregationTemporality: number
        readonly isMonotonic: boolean
        readonly dataPoints: ReadonlyArray<OtlpSumDataPoint>
      }
    }
  | {
      readonly name: string
      readonly unit: string
      readonly gauge: { readonly dataPoints: ReadonlyArray<OtlpGaugeDataPoint> }
    }

function toOtlpAttr(key: string, value: Telemetry.PrimitiveValue): OtlpAttr {
  if (typeof value === "boolean") return { key, value: { boolValue: value } }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } }
  }
  return { key, value: { stringValue: value } }
}

function toOtlpTracePayload(events: ReadonlyArray<EnrichedTelemetryEvent>) {
  const first = events[0]
  const serviceName = first.platform === "web" ? "bwf-web" : first.platform === "worker" ? "bwf-worker" : "bwf-desktop"
  const spans = events.map((event) => {
    const startMs = Date.parse(event._time)
    const startNs = BigInt(Number.isFinite(startMs) ? startMs : event.server_rx_ms) * 1_000_000n
    const durationMs =
      event.duration_ms !== undefined && Number.isFinite(event.duration_ms)
        ? Math.max(1, Math.round(event.duration_ms))
        : 1
    const endNs = startNs + BigInt(durationMs) * 1_000_000n
    const actionSuffix = typeof event.attrs.action_name === "string" ? `:${event.attrs.action_name}` : ""
    const attributes: Array<OtlpAttr> = [
      toOtlpAttr("user.id", event.user_id),
      toOtlpAttr("session.id", event.session_id),
      toOtlpAttr("bwf.domain", event.domain),
      toOtlpAttr("bwf.event_name", event.event_name),
      ...(event.view ? [toOtlpAttr("bwf.view", event.view)] : []),
      ...(event.workspace_id ? [toOtlpAttr("bwf.workspace_id", event.workspace_id)] : []),
      ...(event.outcome ? [toOtlpAttr("bwf.outcome", event.outcome)] : []),
      ...(event.error_code ? [toOtlpAttr("error.type", event.error_code)] : []),
      ...Object.entries(event.attrs).map(([k, v]) => toOtlpAttr(`bwf.${k}`, v)),
      ...Object.entries(event.flags ?? {}).map(([k, v]) => toOtlpAttr(`feature_flag.${k}`, v)),
    ]
    return {
      traceId: event.trace_id,
      spanId: event.span_id,
      ...(event.parent_span_id ? { parentSpanId: event.parent_span_id } : null),
      name: `${event.event_name}${actionSuffix}`,
      kind: 3, // SPAN_KIND_CLIENT
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(endNs),
      attributes,
      status: { code: event.outcome === "error" ? 2 : 1 },
    }
  })

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            toOtlpAttr("service.name", serviceName),
            toOtlpAttr("service.version", first.build_version),
            toOtlpAttr("deployment.environment", first.env),
            toOtlpAttr("os.type", first.platform),
            toOtlpAttr("telemetry.sdk.name", "bwf-telemetry"),
            toOtlpAttr(
              "telemetry.sdk.language",
              first.platform === "web" || first.platform === "worker" ? "ts" : "blood",
            ),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "bwf-telemetry", version: "1.0.0" },
            spans,
          },
        ],
      },
    ],
  }
}

async function ingestNdjson(
  doFetch: typeof fetch,
  baseURL: string,
  dataset: string,
  token: string,
  rows: ReadonlyArray<unknown>,
): Promise<void> {
  if (rows.length === 0) return
  const response = await doFetch(`${baseURL}/v1/ingest/${encodeURIComponent(dataset)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-ndjson",
    },
    body: rows.map((row) => JSON.stringify(row)).join("\n"),
  })
  if (!response.ok) {
    console.warn(`Axiom telemetry ingest to ${dataset} returned HTTP ${response.status} for ${rows.length} rows.`)
  }
}

async function ingestOtlpTraces(
  doFetch: typeof fetch,
  baseURL: string,
  dataset: string,
  token: string,
  tracedEvents: ReadonlyArray<EnrichedTelemetryEvent>,
): Promise<void> {
  if (tracedEvents.length === 0) return
  const response = await doFetch(`${baseURL}/v1/traces`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-axiom-dataset": dataset,
      "content-type": "application/json",
    },
    body: JSON.stringify(toOtlpTracePayload(tracedEvents)),
  })
  if (!response.ok) {
    console.warn(
      `Axiom OTLP traces ingest to ${dataset} returned HTTP ${response.status} for ${tracedEvents.length} spans.`,
    )
  }
}

function toOtlpMetricsPayload(events: ReadonlyArray<EnrichedTelemetryEvent>) {
  const first = events[0]
  const serviceName = first.service.name
  const metrics: Array<OtlpMetric> = []

  const eventCounts = new Map<
    string,
    {
      readonly eventName: string
      readonly domain: string
      readonly outcome: string
      count: number
      minNs: bigint
      maxNs: bigint
    }
  >()
  const droppedFramesPoints: Array<OtlpGaugeDataPoint> = []
  const workP95Points: Array<OtlpGaugeDataPoint> = []
  const rssPoints: Array<OtlpGaugeDataPoint> = []
  const hangStallPoints: Array<OtlpGaugeDataPoint> = []
  const voiceRttPoints: Array<OtlpGaugeDataPoint> = []
  const voiceMosPoints: Array<OtlpGaugeDataPoint> = []

  for (const event of events) {
    const tsMs = Date.parse(event._time)
    const tsNs = BigInt(Number.isFinite(tsMs) ? tsMs : event.server_rx_ms) * 1_000_000n
    const outcome = event.outcome ?? "ok"
    const key = `${event.event_name}|${event.domain}|${outcome}`
    const existing = eventCounts.get(key)
    if (existing) {
      existing.count += 1
      if (tsNs < existing.minNs) existing.minNs = tsNs
      if (tsNs > existing.maxNs) existing.maxNs = tsNs
    } else {
      eventCounts.set(key, {
        eventName: event.event_name,
        domain: event.domain,
        outcome,
        count: 1,
        minNs: tsNs,
        maxNs: tsNs,
      })
    }

    const viewAttrs = event.view ? [toOtlpAttr("view", event.view)] : []
    if (event.event_name === "ui.perf.interval") {
      if (typeof event.attrs.dropped_frames_pct === "number") {
        droppedFramesPoints.push({
          timeUnixNano: tsNs.toString(),
          asDouble: event.attrs.dropped_frames_pct,
          attributes: viewAttrs,
        })
      }
      if (typeof event.attrs.work_p95_ms === "number") {
        workP95Points.push({
          timeUnixNano: tsNs.toString(),
          asDouble: event.attrs.work_p95_ms,
          attributes: viewAttrs,
        })
      }
      if (typeof event.attrs.rss_mb === "number") {
        rssPoints.push({
          timeUnixNano: tsNs.toString(),
          asDouble: event.attrs.rss_mb,
          attributes: viewAttrs,
        })
      }
    }
    if (event.event_name === "ui.hang" && typeof event.attrs.stall_ms === "number") {
      hangStallPoints.push({
        timeUnixNano: tsNs.toString(),
        asDouble: event.attrs.stall_ms,
        attributes: viewAttrs,
      })
    }
    if (event.event_name === "voice.quality.interval") {
      if (typeof event.attrs.rtt_ms === "number") {
        voiceRttPoints.push({ timeUnixNano: tsNs.toString(), asDouble: event.attrs.rtt_ms })
      }
      if (typeof event.attrs.mos_cq === "number") {
        voiceMosPoints.push({ timeUnixNano: tsNs.toString(), asDouble: event.attrs.mos_cq })
      }
    }
  }

  metrics.push({
    name: "bwf.telemetry.events",
    unit: "1",
    sum: {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: Array.from(eventCounts.values()).map((entry) => ({
        startTimeUnixNano: entry.minNs.toString(),
        timeUnixNano: (entry.maxNs > entry.minNs ? entry.maxNs : entry.minNs + 1_000_000n).toString(),
        asInt: String(entry.count),
        attributes: [
          toOtlpAttr("event_name", entry.eventName),
          toOtlpAttr("domain", entry.domain),
          toOtlpAttr("outcome", entry.outcome),
        ],
      })),
    },
  })

  if (droppedFramesPoints.length > 0) {
    metrics.push({ name: "bwf.ui.dropped_frames_pct", unit: "%", gauge: { dataPoints: droppedFramesPoints } })
  }
  if (workP95Points.length > 0) {
    metrics.push({ name: "bwf.ui.work_p95_ms", unit: "ms", gauge: { dataPoints: workP95Points } })
  }
  if (rssPoints.length > 0) {
    metrics.push({ name: "bwf.ui.rss_mb", unit: "MiBy", gauge: { dataPoints: rssPoints } })
  }
  if (hangStallPoints.length > 0) {
    metrics.push({ name: "bwf.ui.hang_stall_ms", unit: "ms", gauge: { dataPoints: hangStallPoints } })
  }
  if (voiceRttPoints.length > 0) {
    metrics.push({ name: "bwf.voice.rtt_ms", unit: "ms", gauge: { dataPoints: voiceRttPoints } })
  }
  if (voiceMosPoints.length > 0) {
    metrics.push({ name: "bwf.voice.mos_cq", unit: "1", gauge: { dataPoints: voiceMosPoints } })
  }

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            toOtlpAttr("service.name", serviceName),
            toOtlpAttr("service.version", first.build_version),
            toOtlpAttr("deployment.environment", first.env),
            toOtlpAttr("os.type", first.platform),
          ],
        },
        scopeMetrics: [
          {
            scope: { name: "bwf.telemetry" },
            metrics,
          },
        ],
      },
    ],
  }
}

async function ingestOtlpMetrics(
  doFetch: typeof fetch,
  baseURL: string,
  dataset: string,
  token: string,
  events: ReadonlyArray<EnrichedTelemetryEvent>,
): Promise<void> {
  if (events.length === 0) return
  const response = await doFetch(`${baseURL}/v1/metrics`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-axiom-metrics-dataset": dataset,
      "content-type": "application/json",
    },
    body: JSON.stringify(toOtlpMetricsPayload(events)),
  })
  if (!response.ok) {
    console.warn(
      `Axiom OTLP metrics ingest to ${dataset} returned HTTP ${response.status} for ${events.length} events.`,
    )
  }
}

async function deliverToAxiom(
  events: ReadonlyArray<EnrichedTelemetryEvent>,
  options: TelemetryOptions | undefined,
): Promise<void> {
  if (events.length === 0) return
  if (!options?.axiomToken) {
    // Emit structured JSON lines so Cloudflare Workers Observability forwards them to bwf-axiom-logs-prod.
    for (const event of events) {
      console.log(JSON.stringify(event))
    }
    return
  }

  const rawBase = options.axiomBaseURL ?? DEFAULT_AXIOM_INGEST_URL
  const normalizedBase =
    rawBase.startsWith("http://") || rawBase.startsWith("https://") ? rawBase : `https://${rawBase}`
  const baseURL = normalizedBase.replace(/\/+$/, "")
  const logsDataset = options.axiomDataset ?? DEFAULT_AXIOM_DATASET
  const tracesDataset = options.axiomTracesDataset ?? DEFAULT_AXIOM_TRACES_DATASET
  const metricsDataset = options.axiomMetricsDataset ?? DEFAULT_AXIOM_METRICS_DATASET
  const doFetch = options.fetchImpl ?? fetch
  const token = options.axiomToken

  const traced = events.filter((event) => Boolean(event.trace_id && event.span_id))
  await Promise.all([
    ingestNdjson(doFetch, baseURL, logsDataset, token, events),
    ingestOtlpTraces(doFetch, baseURL, tracesDataset, token, traced),
    ingestOtlpMetrics(doFetch, baseURL, metricsDataset, token, events),
  ])
}

export async function handleTelemetryIngest(input: {
  readonly request: Request
  readonly userID: User.ID
  readonly options?: TelemetryOptions
}): Promise<Response> {
  if (input.request.method !== "POST") {
    return json(405, { _tag: "Bwf.InvalidRequestError", message: "Use POST for telemetry ingest." })
  }

  const raw = await readBodyBytes(input.request)
  if (raw === "too_large") {
    return json(413, { _tag: "Bwf.InvalidRequestError", message: "Telemetry batch exceeds 256 KiB limit." })
  }
  if (raw === "bad_encoding") {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Unsupported or invalid Content-Encoding." })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Telemetry body must be valid JSON." })
  }

  const decoded = decodeBatch(parsed)
  if (Option.isNone(decoded)) {
    return json(400, { _tag: "Bwf.InvalidRequestError", message: "Telemetry batch failed schema validation." })
  }

  const batch = decoded.value
  if (batch.events.length > Telemetry.MAX_BATCH_EVENTS) {
    return json(400, {
      _tag: "Bwf.InvalidRequestError",
      message: `Telemetry batch exceeds ${Telemetry.MAX_BATCH_EVENTS} events.`,
    })
  }

  const nowMs = Date.now()
  const serverTimeNs = String(BigInt(nowMs) * 1_000_000n)
  const enriched = enrichBatch(batch, input.userID, nowMs, readGeoCountry(input.request))

  const delivery = deliverToAxiom(enriched.events, input.options).catch((error: unknown) => {
    console.warn("Telemetry delivery failed:", error instanceof Error ? error.message : String(error))
  })
  if (input.options?.waitUntil) {
    input.options.waitUntil(delivery)
  } else {
    await delivery
  }

  return json(
    202,
    { accepted: batch.events.length, invalid_events: enriched.invalidEvents, server_time_ms: nowMs },
    { [Telemetry.SERVER_TIME_HEADER]: serverTimeNs },
  )
}
