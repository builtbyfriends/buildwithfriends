export * as Flags from "./flags.js"

import { Telemetry } from "./telemetry.js"

export type FlagReason = "targeting_match" | "default" | "static" | "override" | "error"

export interface FlagEvaluation<T extends Telemetry.PrimitiveValue = Telemetry.PrimitiveValue> {
  readonly key: string
  readonly value: T
  readonly variant: string
  readonly reason: FlagReason
  readonly version: string
}

/**
 * Parses BWF's flag string (comma-separated enabled flags like `"email-sign-in,voice-v2=canary"`
 * or a JSON object `{"new_sfu":true,"voice_v2":"canary"}`) into a typed map.
 */
export function parseFlagConfig(raw: string | undefined): Record<string, Telemetry.PrimitiveValue> {
  if (!raw) return {}
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
      const out: Record<string, Telemetry.PrimitiveValue> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          out[k] = v
        }
      }
      return out
    } catch {
      return {}
    }
  }
  const out: Record<string, Telemetry.PrimitiveValue> = {}
  for (const token of trimmed.split(",")) {
    const part = token.trim()
    if (part.length === 0) continue
    const eq = part.indexOf("=")
    if (eq < 0) {
      out[part] = true
      continue
    }
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key.length === 0) continue
    if (val === "true") out[key] = true
    else if (val === "false") out[key] = false
    else if (val.length > 0 && !Number.isNaN(Number(val))) out[key] = Number(val)
    else out[key] = val
  }
  return out
}

export interface FlagExposureEvent {
  readonly _time: string
  readonly event_name: "flag.exposure"
  readonly domain: "flag"
  readonly signal_kind: "event"
  readonly sensitivity: "interaction"
  readonly severity: "info"
  readonly outcome: "ok"
  readonly user_id?: string
  readonly session_id?: string
  readonly trace_id?: string
  readonly flags: Readonly<Record<string, Telemetry.PrimitiveValue>>
  readonly attrs: {
    readonly flag_key: string
    readonly variant: string
    readonly reason: FlagReason
    readonly version: string
  }
}

/**
 * Per-request or per-session flag tracker (OpenFeature-style).
 * Tracks ONLY evaluated flags so wide events attach a compact, deduplicated map
 * without serializing every inactive flag in the system.
 */
export class Evaluator {
  private readonly config: Readonly<Record<string, Telemetry.PrimitiveValue>>
  private readonly version: string
  private readonly evaluated = new Map<string, FlagEvaluation>()
  private readonly exposed = new Set<string>()

  constructor(config: Readonly<Record<string, Telemetry.PrimitiveValue>>, version = "1") {
    this.config = config
    this.version = version
  }

  static fromEnvString(raw: string | undefined, version = "1"): Evaluator {
    return new Evaluator(parseFlagConfig(raw), version)
  }

  evaluate(key: string, defaultValue: boolean): FlagEvaluation<boolean>
  evaluate(key: string, defaultValue: number): FlagEvaluation<number>
  evaluate(key: string, defaultValue: string): FlagEvaluation<string>
  evaluate(key: string, defaultValue: Telemetry.PrimitiveValue): FlagEvaluation<Telemetry.PrimitiveValue>
  evaluate(key: string, defaultValue: Telemetry.PrimitiveValue): FlagEvaluation<Telemetry.PrimitiveValue> {
    const existing = this.evaluated.get(key)
    if (existing && typeof existing.value === typeof defaultValue) {
      return existing
    }
    const configured = this.config[key]
    if (configured !== undefined && typeof configured === typeof defaultValue) {
      const result: FlagEvaluation = {
        key,
        value: configured,
        variant: String(configured),
        reason: "static",
        version: this.version,
      }
      this.evaluated.set(key, result)
      return result
    }
    const fallback: FlagEvaluation = {
      key,
      value: defaultValue,
      variant: String(defaultValue),
      reason: "default",
      version: this.version,
    }
    this.evaluated.set(key, fallback)
    return fallback
  }

  /** Compact evaluated-only map suitable for `Telemetry.IngestRecord.flags`. */
  evaluatedMap(): Record<string, Telemetry.PrimitiveValue> | undefined {
    if (this.evaluated.size === 0) return undefined
    const out: Record<string, Telemetry.PrimitiveValue> = {}
    for (const [key, ev] of this.evaluated) {
      out[key] = ev.value
    }
    return Telemetry.sanitizeFlags(out)
  }

  /**
   * Records user-facing exposure once per key (separate from code evaluation) and returns a
   * canonical `flag.exposure` wide event ready to log or ship to `/api/telemetry`.
   */
  recordExposure(
    key: string,
    defaultValue: Telemetry.PrimitiveValue,
    context?: { readonly userID?: string; readonly sessionID?: string; readonly traceID?: string },
  ): FlagExposureEvent | undefined {
    const evalResult = this.evaluate(key, defaultValue)
    if (this.exposed.has(key)) return undefined
    this.exposed.add(key)
    return {
      _time: new Date().toISOString(),
      event_name: "flag.exposure",
      domain: "flag",
      signal_kind: "event",
      sensitivity: "interaction",
      severity: "info",
      outcome: "ok",
      ...(context?.userID ? { user_id: context.userID } : null),
      ...(context?.sessionID ? { session_id: context.sessionID } : null),
      ...(context?.traceID ? { trace_id: context.traceID } : null),
      flags: { [key]: evalResult.value },
      attrs: {
        flag_key: evalResult.key,
        variant: evalResult.variant,
        reason: evalResult.reason,
        version: evalResult.version,
      },
    }
  }
}
