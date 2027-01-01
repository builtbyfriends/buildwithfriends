export * as Telemetry from "./telemetry.js"

import { Predicate, Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const TRACEPARENT_HEADER = "traceparent"
export const BAGGAGE_HEADER = "baggage"
export const SERVER_TIME_HEADER = "x-bwf-time-ns"
export const MAX_BATCH_EVENTS = 250
export const MAX_BATCH_BYTES = 256 * 1024
export const MAX_FLAGS_PER_EVENT = 32
export const MAX_ATTRS_PER_EVENT = 32
export const MAX_ATTR_STRING_LENGTH = 256

const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/
const ALL_ZERO_TRACE = "00000000000000000000000000000000"
const ALL_ZERO_SPAN = "0000000000000000"

export const TraceID = Schema.String.check(Schema.isPattern(TRACE_ID_RE)).annotate({
  identifier: "Bwf.Telemetry.TraceID",
})
export type TraceID = typeof TraceID.Type

export const SpanID = Schema.String.check(Schema.isPattern(SPAN_ID_RE)).annotate({
  identifier: "Bwf.Telemetry.SpanID",
})
export type SpanID = typeof SpanID.Type

export const Traceparent = Schema.String.check(Schema.isPattern(TRACEPARENT_RE)).annotate({
  identifier: "Bwf.Telemetry.Traceparent",
})
export type Traceparent = typeof Traceparent.Type

export interface ParsedTraceparent {
  readonly version: "00"
  readonly traceId: string
  readonly spanId: string
  readonly flags: string
  readonly sampled: boolean
}

export function parseTraceparent(value: string | null | undefined): ParsedTraceparent | undefined {
  if (!value) return undefined
  const match = TRACEPARENT_RE.exec(value.trim())
  if (!match) return undefined
  const traceId = match[1]
  const spanId = match[2]
  const flags = match[3]
  if (!traceId || !spanId || !flags) return undefined
  if (traceId === ALL_ZERO_TRACE || spanId === ALL_ZERO_SPAN) return undefined
  return {
    version: "00",
    traceId,
    spanId,
    flags,
    sampled: (Number.parseInt(flags, 16) & 0x01) === 0x01,
  }
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`
}

export function newTraceparent(sampled = true): string {
  return formatTraceparent(randomHex(16), randomHex(8), sampled)
}

export function childTraceparent(parent: string | null | undefined, sampled = true): string {
  const parsed = parseTraceparent(parent)
  if (!parsed) return newTraceparent(sampled)
  return formatTraceparent(parsed.traceId, randomHex(8), parsed.sampled)
}

export interface TraceHeaders {
  readonly traceparent: string
  readonly baggage?: string
}

const ALLOWED_BAGGAGE_KEYS = new Set(["session_id", "tenant_id", "workspace_id", "generation", "action_name", "cohort"])

export function sanitizeBaggage(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const kept = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => {
      const eq = entry.indexOf("=")
      if (eq <= 0) return false
      const key = entry.slice(0, eq).trim()
      const val = entry.slice(eq + 1).trim()
      return ALLOWED_BAGGAGE_KEYS.has(key) && val.length > 0 && val.length <= 128
    })
  if (kept.length === 0) return undefined
  return kept.join(",")
}

export function extractTraceHeaders(headers: Headers, ensure = false): TraceHeaders | undefined {
  const incoming = parseTraceparent(headers.get(TRACEPARENT_HEADER))
  const traceparent = incoming
    ? formatTraceparent(incoming.traceId, incoming.spanId, incoming.sampled)
    : ensure
      ? newTraceparent(true)
      : undefined
  if (!traceparent) return undefined
  const baggage = sanitizeBaggage(headers.get(BAGGAGE_HEADER))
  return baggage ? { traceparent, baggage } : { traceparent }
}

export function mergeTraceHeaders(
  target: Record<string, string>,
  trace: TraceHeaders | undefined,
): Record<string, string> {
  if (!trace) return target
  const entries: Array<[string, string]> = [...Object.entries(target), [TRACEPARENT_HEADER, trace.traceparent]]
  if (trace.baggage) entries.push([BAGGAGE_HEADER, trace.baggage])
  return Object.fromEntries(entries)
}

export type AttrKind = "string" | "number" | "boolean"
export type Domain = "ux" | "ui" | "voice" | "dictation" | "sync" | "agent" | "flag" | "sandbox" | "system"
export type SignalKind = "event" | "span" | "wide_event"
export type Sensitivity = "technical" | "interaction"

export interface EventSpec {
  readonly domain: Domain
  readonly kind: SignalKind
  readonly description: string
  readonly sensitivity: Sensitivity
  readonly expires: string
  readonly extraKeys: Readonly<Record<string, AttrKind>>
}

/**
 * Single source of truth for all BWF telemetry signals (Glean-lite registry).
 * Keep attributes strictly allowlisted — never declare fields that can carry
 * message bodies, code, file paths, audio, or secrets.
 */
export const REGISTRY = {
  // UX & User Journey
  "ux.session.start": {
    domain: "ux",
    kind: "event",
    description: "User started an active desktop or web session.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: { previous_session_id: "string", launch_ms: "number", cold_start: "boolean" },
  },
  "ux.session.end": {
    domain: "ux",
    kind: "wide_event",
    description: "Session ended with summary counts.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: { active_ms: "number", actions_count: "number", frustration_count: "number", errors_count: "number" },
  },
  "ux.view.enter": {
    domain: "ux",
    kind: "event",
    description: "User navigated into a named view or panel.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: { referrer_view: "string", previous_dwell_ms: "number", quick_back: "boolean" },
  },
  "ux.action": {
    domain: "ux",
    kind: "span",
    description: "Canonical user intent action span linked to downstream trace.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: {
      action_name: "string",
      target_part_id: "string",
      input_method: "string",
      msg_tag: "string",
    },
  },
  "ux.frustration": {
    domain: "ux",
    kind: "event",
    description: "Detected UX frustration signal (rage_click, dead_click, error_click, undo_retry, abandonment).",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: {
      frustration_kind: "string",
      target_part_id: "string",
      action_name: "string",
      repeat_count: "number",
      time_since_action_ms: "number",
    },
  },

  // UI Rendering & Performance
  "ui.slow_frame": {
    domain: "ui",
    kind: "wide_event",
    description: "Desktop frame exceeded 16.67ms work budget or 50ms total submit budget.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      update_us: "number",
      view_us: "number",
      layout_us: "number",
      bots_us: "number",
      encode_us: "number",
      submit_us: "number",
      input_us: "number",
      scene_nodes: "number",
      heap_allocs: "number",
      msg_tag: "string",
    },
  },
  "ui.hang": {
    domain: "ui",
    kind: "event",
    description: "Main-thread watchdog or frame loop detected a stutter (>=128ms) or hang (>=5000ms).",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      stall_ms: "number",
      permahang: "boolean",
      msg_tag: "string",
      last_msg_tag: "string",
      action_ring: "string",
      rss_mb: "number",
    },
  },
  "ui.crash": {
    domain: "ui",
    kind: "event",
    description: "Native desktop crash or panic report with raw frame PCs for local R2 dSYM symbolication.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      signal: "string",
      binary_uuid: "string",
      load_addr: "string",
      frames_hex: "string",
      last_msg_tag: "string",
      action_ring: "string",
    },
  },
  "ui.perf.interval": {
    domain: "ui",
    kind: "wide_event",
    description: "Periodic UI smoothness and memory summary.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      dropped_frames_pct: "number",
      hitch_time_ms: "number",
      input_p95_ms: "number",
      work_p95_ms: "number",
      rss_mb: "number",
      rss_climb_kb_s: "number",
    },
  },

  // Voice, WebRTC, SFU & DAVE E2EE
  "voice.quality.interval": {
    domain: "voice",
    kind: "wide_event",
    description: "10-second voice call quality interval with E-model MOS and HAL glitch counts.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      room_key: "string",
      sfu_id: "string",
      dave_epoch: "number",
      rtt_ms: "number",
      jitter_ms: "number",
      jb_delay_ms: "number",
      packet_loss_pct: "number",
      csr_pct: "number",
      concealment_events: "number",
      fec_recovered: "number",
      dred_recovered: "number",
      hal_in_glitches: "number",
      hal_out_glitches: "number",
      decrypt_failures: "number",
      mos_cq: "number",
      mos_lq: "number",
    },
  },
  "voice.call.end": {
    domain: "voice",
    kind: "wide_event",
    description: "Voice call summary wide event emitted on leave/disconnect.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      room_key: "string",
      disconnect_reason: "string",
      ice_route: "string",
      min_mos_cq: "number",
      p50_mos_cq: "number",
      total_concealed_ms: "number",
      sfu_migrations: "number",
    },
  },
  "voice.dave.transition": {
    domain: "voice",
    kind: "span",
    description: "DAVE MLS E2EE epoch transition latency from Commit/Welcome to key install.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: { room_key: "string", dave_epoch: "number", prev_epoch_rx_packets: "number" },
  },

  // Dictation & Voice AI Bridge
  "dictation.commit": {
    domain: "dictation",
    kind: "wide_event",
    description: "Dictation utterance commit and implicit proxy-WER edit signal.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: {
      audio_ms: "number",
      grace_cancelled: "boolean",
      cancelled: "boolean",
      committed_chars: "number",
      edit_distance_5s: "number",
      backspace_count_5s: "number",
      abandoned: "boolean",
    },
  },
  "voice.ai.turn": {
    domain: "voice",
    kind: "span",
    description: "End-to-end voice AI turn latency and barge-in breakdown.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      turn_epoch: "number",
      eou_ms: "number",
      stt_ms: "number",
      llm_ttft_ms: "number",
      tts_ttfb_ms: "number",
      ttfa_ms: "number",
      barge_in_flush_ms: "number",
      speculative_resumed: "boolean",
      stale_chunks_dropped: "number",
    },
  },

  // Multiplayer Sync & Presence
  "sync.reconnect": {
    domain: "sync",
    kind: "span",
    description: "WebSocket reconnect and delta hydration latency.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      reason: "string",
      backoff_ms: "number",
      wake_to_fresh_ms: "number",
      catchup_rows: "number",
      sequence_gaps: "number",
    },
  },
  "sync.mutation.rollback": {
    domain: "sync",
    kind: "event",
    description: "Optimistic client mutation was rolled back by authoritative server state.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: { reason: "string", entity_kind: "string", client_tx_id: "string" },
  },

  // AI Agents & LLM Loops
  "agent.turn": {
    domain: "agent",
    kind: "span",
    description: "Multi-turn AI agent invocation with token, cost, and tool rollup.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      conversation_id: "string",
      agent_name: "string",
      provider: "string",
      model: "string",
      ttft_ms: "number",
      tps: "number",
      input_tokens: "number",
      output_tokens: "number",
      cache_read_tokens: "number",
      reasoning_tokens: "number",
      context_utilization: "number",
      tool_calls: "number",
      tool_errors: "number",
      compacted: "boolean",
      finish_reason: "string",
    },
  },
  "agent.hitl": {
    domain: "agent",
    kind: "event",
    description: "Implicit human-in-the-loop quality feedback on an AI agent turn.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: {
      conversation_id: "string",
      hitl_outcome: "string",
      edit_diff_ratio: "number",
      time_to_undo_ms: "number",
      cancel_phase: "string",
    },
  },
  "agent.provider.status": {
    domain: "agent",
    kind: "event",
    description: "Connected AI/CLI provider transitioned to degraded/expired state or failed an auth status probe.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      provider: "string",
      state: "string",
      target: "string",
      reason: "string",
      probe_status: "string",
      probe_ms: "number",
    },
  },

  // Feature Flags
  "flag.exposure": {
    domain: "flag",
    kind: "event",
    description: "User was exposed to a feature flag variant in UI or runtime.",
    sensitivity: "interaction",
    expires: "never",
    extraKeys: { flag_key: "string", variant: "string", reason: "string", version: "string" },
  },

  // Sandboxes & CLI Tunnel
  "sandbox.lifecycle": {
    domain: "sandbox",
    kind: "span",
    description: "Ephemeral sandbox boot, restore, clone, exec, or suspend lifecycle span.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      phase: "string",
      cold_start: "boolean",
      attempts: "number",
      archive_bytes: "number",
      exit_code: "number",
      oom_killed: "boolean",
      queued_ms: "number",
    },
  },

  // Desktop Release Builder
  "system.release.build": {
    domain: "system",
    kind: "wide_event",
    description: "Dev-channel release builder compile, codesign, storage check, and R2 delta upload telemetry.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      channel: "string",
      trigger: "string",
      host: "string",
      sha: "string",
      build_number: "string",
      rebuilt: "string",
      uploaded_blobs: "number",
      uploaded_bytes: "number",
      compile_ms: "number",
      sign_ms: "number",
      storage_check_ms: "number",
      upload_ms: "number",
      total_ms: "number",
    },
  },

  // Desktop Auto-Updater
  "system.update": {
    domain: "system",
    kind: "wide_event",
    description: "Desktop auto-updater staging, apply, or failure timing telemetry.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: {
      channel: "string",
      outcome: "string",
      from_build: "string",
      to_build: "string",
      to_sha: "string",
      auto_apply: "boolean",
      overlay: "boolean",
      changed_files: "number",
      downloaded_bytes: "number",
      clone_ms: "number",
      download_ms: "number",
      codesign_ms: "number",
      total_ms: "number",
      error_reason: "string",
    },
  },

  // Telemetry Self-Health
  "system.telemetry.health": {
    domain: "system",
    kind: "event",
    description: "Client telemetry SDK drop/validation self-diagnostics.",
    sensitivity: "technical",
    expires: "never",
    extraKeys: { dropped_debug: "number", dropped_error: "number", spool_bytes: "number", invalid_events: "number" },
  },
} as const satisfies Record<string, EventSpec>

export type EventName = keyof typeof REGISTRY

export const EVENT_NAMES = [
  "ux.session.start",
  "ux.session.end",
  "ux.view.enter",
  "ux.action",
  "ux.frustration",
  "ui.slow_frame",
  "ui.hang",
  "ui.crash",
  "ui.perf.interval",
  "voice.quality.interval",
  "voice.call.end",
  "voice.dave.transition",
  "dictation.commit",
  "voice.ai.turn",
  "sync.reconnect",
  "sync.mutation.rollback",
  "agent.turn",
  "agent.hitl",
  "agent.provider.status",
  "flag.exposure",
  "sandbox.lifecycle",
  "system.release.build",
  "system.update",
  "system.telemetry.health",
] as const satisfies ReadonlyArray<EventName>

function assertAllEventNames(_: Exclude<EventName, (typeof EVENT_NAMES)[number]> extends never ? true : never): void {}
assertAllEventNames(true)

export const EventNameSchema = Schema.Literals(EVENT_NAMES).annotate({
  identifier: "Bwf.Telemetry.EventName",
})

export const Severity = Schema.Literals(["debug", "info", "warn", "error", "fatal"]).annotate({
  identifier: "Bwf.Telemetry.Severity",
})
export type Severity = typeof Severity.Type

export const Outcome = Schema.Literals(["ok", "error", "timeout", "cancelled"]).annotate({
  identifier: "Bwf.Telemetry.Outcome",
})
export type Outcome = typeof Outcome.Type

export const Platform = Schema.Literals([
  "macos-arm64",
  "macos-x64",
  "linux-x64",
  "linux-arm64",
  "windows-x64",
  "web",
  "worker",
]).annotate({
  identifier: "Bwf.Telemetry.Platform",
})
export type Platform = typeof Platform.Type

export const PrimitiveValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
export type PrimitiveValue = typeof PrimitiveValue.Type

export const IngestRecord = Schema.Struct({
  name: EventNameSchema,
  ts_ms: Schema.Number,
  mono_ns: optional(NonNegativeInt),
  duration_ms: optional(Schema.Number),
  severity: optional(Severity),
  trace_id: optional(TraceID),
  span_id: optional(SpanID),
  parent_span_id: optional(SpanID),
  workspace_id: optional(Schema.String),
  view: optional(Schema.String),
  outcome: optional(Outcome),
  error_code: optional(Schema.String),
  flags: optional(Schema.Record(Schema.String, PrimitiveValue)),
  attrs: optional(Schema.Record(Schema.String, PrimitiveValue)),
}).annotate({ identifier: "Bwf.Telemetry.IngestRecord" })
export type IngestRecord = typeof IngestRecord.Type

export const IngestBatch = Schema.Struct({
  schema_version: Schema.Literal(1),
  session_id: Schema.String.check(Schema.isNonEmpty()),
  device_id: optional(Schema.String),
  boot_id: optional(Schema.String),
  build_version: Schema.String.check(Schema.isNonEmpty()),
  build_commit: optional(Schema.String),
  platform: Platform,
  clock_offset_ns: optional(Schema.Number),
  events: Schema.Array(IngestRecord),
}).annotate({ identifier: "Bwf.Telemetry.IngestBatch" })
export type IngestBatch = typeof IngestBatch.Type

const SECRET_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|bwf_agent)_[A-Za-z0-9_-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\/(?:Users|home)\/[^/\s]+/g,
]

const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/

export function classifyBuildEnv(buildVersion: string): "prod" | "dev" {
  return RELEASE_VERSION_RE.test(buildVersion.trim()) ? "prod" : "dev"
}

export function scrubString(value: string): string {
  const truncated = value.length > MAX_ATTR_STRING_LENGTH ? value.slice(0, MAX_ATTR_STRING_LENGTH) : value
  return SECRET_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "[REDACTED]"), truncated)
}

function matchesAttrKind(value: PrimitiveValue, kind: AttrKind): boolean {
  if (kind === "string") return Predicate.isString(value)
  if (kind === "number") return Predicate.isNumber(value)
  return Predicate.isBoolean(value)
}

/**
 * Validates and scrubs a record's `attrs` against its `REGISTRY` allowlist,
 * dropping any undeclared keys or mismatched primitive types.
 */
export function sanitizeEventAttrs(
  name: EventName,
  attrs: Readonly<Record<string, PrimitiveValue>> | undefined,
): Record<string, PrimitiveValue> {
  if (!attrs) return {}
  const allowed: Readonly<Record<string, AttrKind>> = REGISTRY[name].extraKeys
  const entries: Array<[string, PrimitiveValue]> = []
  for (const [key, value] of Object.entries(attrs)) {
    if (entries.length >= MAX_ATTRS_PER_EVENT) break
    const expected = allowed[key]
    if (!expected || !matchesAttrKind(value, expected)) continue
    if (Predicate.isNumber(value) && !Number.isFinite(value)) continue
    entries.push([key, Predicate.isString(value) ? scrubString(value) : value])
  }
  return Object.fromEntries(entries)
}

export function sanitizeFlags(
  flags: Readonly<Record<string, PrimitiveValue>> | undefined,
): Readonly<Record<string, PrimitiveValue>> | undefined {
  if (!flags) return undefined
  const out: Record<string, PrimitiveValue> = {}
  let count = 0
  for (const [key, value] of Object.entries(flags)) {
    if (count >= MAX_FLAGS_PER_EVENT) break
    if (key.length === 0 || key.length > 64) continue
    if (Predicate.isNumber(value) && !Number.isFinite(value)) continue
    out[key] = Predicate.isString(value) ? scrubString(value) : value
    count += 1
  }
  return count > 0 ? out : undefined
}
