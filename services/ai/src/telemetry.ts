import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"

export interface TelemetryWideEvent {
  readonly event_name: "agent.turn" | "agent.hitl"
  readonly domain: "agent"
  readonly signal_kind: "span" | "event"
  readonly sensitivity: "technical" | "interaction"
  readonly tenant_id: string
  readonly workspace_id: string
  readonly session_id: string
  readonly duration_ms?: number
  readonly severity: "info" | "warn" | "error" | "fatal"
  readonly outcome: "ok" | "cancelled" | "error"
  readonly error_code?: string
  readonly attrs: {
    readonly conversation_id: string
    readonly agent_name?: string
    readonly provider?: string
    readonly model?: string
    readonly finish_reason?: string
    readonly hitl_outcome?: string
    readonly cancel_phase?: string
  }
}

export interface TelemetryPluginOptions {
  readonly tenantID: string
  readonly emit?: (event: TelemetryWideEvent) => void
}

interface TurnTracker {
  readonly startedAtMs: number
  agentName?: string
  provider?: string
  model?: string
}

const MAX_SEEN_EVENTS = 1024

function emitWideEvent(event: TelemetryWideEvent): void {
  const line = JSON.stringify({ _time: new Date().toISOString(), ...event })
  if (event.severity === "error" || event.severity === "fatal") {
    console.error(line)
    return
  }
  if (event.severity === "warn") {
    console.warn(line)
    return
  }
  console.info(line)
}

function formatErrorCode(error: { readonly type: string; readonly status?: number }): string {
  if (error.status !== undefined) return `${error.type}:${error.status}`
  return error.type
}

/**
 * Emits canonical `agent.turn` and `agent.hitl` wide events to Workers Logs (`bwf-axiom-logs-prod`)
 * without ever capturing raw user prompts or model completions.
 */
export function makeTelemetryPlugin(options: TelemetryPluginOptions) {
  const emit = options.emit ?? emitWideEvent
  // OpenCode activates each plugin once per loaded workspace/location instance in a Durable Object,
  // while `ctx.event.subscribe` receives the global event bus. Keep turn state and terminal event
  // deduplication in the plugin closure so multi-workspace DOs emit exactly one wide event per turn.
  const activeTurns = new Map<string, TurnTracker>()
  const seenTerminalEvents = new Set<string>()

  function recordStart(sessionID: string, startedAtMs: number): void {
    if (activeTurns.has(sessionID)) return
    activeTurns.set(sessionID, { startedAtMs })
  }

  function recordModel(
    sessionID: string,
    agent: string,
    model: { readonly providerID: string; readonly id: string },
  ): void {
    const existing = activeTurns.get(sessionID)
    if (existing) {
      existing.agentName = agent
      existing.provider = model.providerID
      existing.model = model.id
      return
    }
    activeTurns.set(sessionID, {
      startedAtMs: Date.now(),
      agentName: agent,
      provider: model.providerID,
      model: model.id,
    })
  }

  function markTerminalSeen(eventID: string): boolean {
    if (seenTerminalEvents.has(eventID)) return false
    seenTerminalEvents.add(eventID)
    if (seenTerminalEvents.size > MAX_SEEN_EVENTS) {
      const oldest = seenTerminalEvents.values().next().value
      if (oldest !== undefined) seenTerminalEvents.delete(oldest)
    }
    return true
  }

  return Plugin.define({
    id: "bwf.telemetry",
    effect: (ctx) =>
      Effect.gen(function* () {
        if (ctx.session?.hook) {
          yield* ctx.session.hook("prompt", (input) =>
            Effect.sync(() => {
              recordStart(input.sessionID, Date.now())
              return undefined
            }),
          )

          yield* ctx.session.hook("experimental.model.resolve", (input) =>
            Effect.sync(() => {
              if (input.kind !== "primary") return undefined
              recordModel(input.sessionID, input.agent, input.model)
              return undefined
            }),
          )

          yield* ctx.session.hook("model.request", (input) =>
            Effect.sync(() => {
              if (input.kind !== "primary") return undefined
              recordModel(input.sessionID, input.agent, input.model)
              return undefined
            }),
          )
        }

        if (!ctx.event?.subscribe) return
        const stream = ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
        })

        yield* Effect.forkScoped(
          stream.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                const sessionID = event.data.sessionID
                if (event.type === "session.execution.started") {
                  recordStart(sessionID, event.created || Date.now())
                  return
                }

                if (!markTerminalSeen(event.id)) return

                const tracked = activeTurns.get(sessionID)
                activeTurns.delete(sessionID)

                const session =
                  (!tracked?.agentName || !tracked?.provider || !tracked?.model) && ctx.session?.get
                    ? yield* ctx.session.get({ sessionID }).pipe(Effect.orElseSucceed(() => undefined))
                    : undefined

                const endedAtMs = event.created || Date.now()
                const durationMs = tracked ? Math.max(0, endedAtMs - tracked.startedAtMs) : 0
                const agentName = tracked?.agentName ?? session?.agent ?? "default"
                const provider = tracked?.provider ?? session?.model?.providerID
                const model = tracked?.model ?? session?.model?.id
                const outcome =
                  event.type === "session.execution.succeeded"
                    ? "ok"
                    : event.type === "session.execution.interrupted"
                      ? "cancelled"
                      : "error"
                const finishReason =
                  event.type === "session.execution.succeeded"
                    ? "stop"
                    : event.type === "session.execution.interrupted"
                      ? "cancelled"
                      : "error"
                const errorCode =
                  event.type === "session.execution.failed" ? formatErrorCode(event.data.error) : undefined

                emit({
                  event_name: "agent.turn",
                  domain: "agent",
                  signal_kind: "span",
                  sensitivity: "technical",
                  tenant_id: options.tenantID,
                  workspace_id: options.tenantID,
                  session_id: sessionID,
                  duration_ms: durationMs,
                  severity: outcome === "error" ? "error" : "info",
                  outcome,
                  ...(errorCode ? { error_code: errorCode } : null),
                  attrs: {
                    conversation_id: sessionID,
                    agent_name: agentName,
                    ...(provider ? { provider } : null),
                    ...(model ? { model } : null),
                    finish_reason: finishReason,
                  },
                })

                if (event.type === "session.execution.interrupted") {
                  emit({
                    event_name: "agent.hitl",
                    domain: "agent",
                    signal_kind: "event",
                    sensitivity: "interaction",
                    tenant_id: options.tenantID,
                    workspace_id: options.tenantID,
                    session_id: sessionID,
                    severity: "info",
                    outcome: "cancelled",
                    attrs: {
                      conversation_id: sessionID,
                      hitl_outcome: "cancel",
                      cancel_phase: "streaming",
                    },
                  })
                }
              }),
            ),
            Effect.catch(() => Effect.void),
          ),
        )
      }),
  })
}
