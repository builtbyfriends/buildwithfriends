import path from "node:path"
import { Option, Schema } from "../../services/api/node_modules/effect/dist/index.js"
import type { ChaosProxyHandle } from "./proxy.ts"
import type { ChaosActor } from "./stack.ts"
import type { DesktopSessionHandle } from "./tier2.ts"
import type { ReplayEvent, ReplayStats, ShrinkStats } from "./types.ts"

const ReplayLineSchema = Schema.fromJsonString(
  Schema.Struct({
    seq: Schema.Number,
    ts: Schema.Number,
    tier: Schema.Literals([1, 2, 3]),
    actor: Schema.String,
    action: Schema.String,
    payload: Schema.optional(Schema.Unknown),
    fault: Schema.optional(Schema.String),
    outcome: Schema.optional(Schema.String),
  }),
)

const decodeReplayLine = Schema.decodeUnknownOption(ReplayLineSchema)

export interface ReplayRunOptions {
  readonly sourcePath: string
  readonly events?: ReadonlyArray<ReplayEvent>
  readonly proxy: ChaosProxyHandle
  readonly tenantID: string
  readonly defaultChannelID: string
  readonly actorsByLabel: ReadonlyMap<string, ChaosActor>
  readonly fallbackActor: ChaosActor
  readonly desktopSession?: DesktopSessionHandle
  readonly onEvent?: (event: Omit<ReplayEvent, "seq" | "ts">) => void
  readonly onReal5xx?: (detail: { method: string; path: string; status: number }) => void
}

export async function loadReplayEvents(sourcePath: string): Promise<ReadonlyArray<ReplayEvent>> {
  const text = await Bun.file(sourcePath).text()
  const events: Array<ReplayEvent> = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const decoded = decodeReplayLine(line)
    if (Option.isSome(decoded)) events.push(decoded.value)
  }
  return events
}

export function isActionReplayEvent(ev: ReplayEvent): boolean {
  if (ev.actor === "proxy" || ev.actor === "oracle") return false
  if (ev.action === "ui.error" || ev.action === "tarpit.escape") return false
  return true
}

/**
 * Faithfully re-drives recorded Tier 1 (per-actor HTTP + exact WS frames), Tier 2, and Tier 3 actions
 * from a `replay.jsonl` file in exact sequence order.
 */
export async function runReplay(options: ReplayRunOptions): Promise<ReplayStats> {
  const all = options.events ?? (await loadReplayEvents(options.sourcePath))
  const actions = all.filter(isActionReplayEvent)
  const orderedActions: Array<string> = []
  let replayedHttp = 0
  let replayedWs = 0
  let replayedUi = 0

  const wsByActor = new Map<string, WebSocket>()
  const wsBase = options.proxy.url.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:")

  const getActor = (label: string): ChaosActor => options.actorsByLabel.get(label) ?? options.fallbackActor

  const ensureWs = async (label: string): Promise<WebSocket> => {
    const existing = wsByActor.get(label)
    if (existing && existing.readyState === WebSocket.OPEN) return existing
    const actor = getActor(label)
    const ws = new WebSocket(
      `${wsBase}/t/${encodeURIComponent(options.tenantID)}/social/ws?auth_token=${encodeURIComponent(actor.token)}`,
    )
    wsByActor.set(label, ws)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_500)
      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener("error", () => {
        clearTimeout(timer)
        resolve()
      })
    })
    return ws
  }

  for (const ev of actions) {
    orderedActions.push(`T${ev.tier}:${ev.actor}:${ev.action}`)

    if (ev.tier === 1) {
      if (ev.action.startsWith("http:")) {
        replayedHttp += 1
        await replayHttpAction(ev, getActor(ev.actor), options)
      }
      if (ev.action.startsWith("ws:")) {
        replayedWs += 1
        const ws = await ensureWs(ev.actor)
        replayWsAction(ev, ws, options.defaultChannelID)
      }
    }

    if ((ev.tier === 2 || ev.tier === 3) && options.desktopSession && options.desktopSession.isAlive()) {
      replayedUi += 1
      await replayDesktopAction(ev, options.desktopSession)
    }

    options.onEvent?.({
      tier: ev.tier,
      actor: ev.actor,
      action: ev.action,
      payload: ev.payload,
      outcome: "replayed",
    })
  }

  for (const ws of wsByActor.values()) {
    if (ws.readyState === WebSocket.OPEN) ws.close(1000, "replay-done")
  }

  return {
    sourcePath: options.sourcePath,
    replayedEvents: actions.length,
    replayedHttp,
    replayedWs,
    replayedUi,
    orderedActions,
  }
}

/**
 * Delta-debugging (ddmin) trace shrinker: reduces a `replay.jsonl` to the smallest subset
 * of events that still satisfies `reproduces(subset)` (e.g. triggers a 5xx or target failure).
 */
export async function shrinkReplay(options: {
  readonly sourcePath: string
  readonly outDir: string
  readonly reproduces: (subset: ReadonlyArray<ReplayEvent>) => Promise<boolean>
}): Promise<ShrinkStats> {
  const all = (await loadReplayEvents(options.sourcePath)).filter(isActionReplayEvent)
  let current = [...all]
  let n = 2
  let iterations = 0

  while (current.length >= 2 && iterations < 24) {
    const chunkSize = Math.max(1, Math.ceil(current.length / n))
    let reduced = false

    for (let i = 0; i < current.length; i += chunkSize) {
      iterations += 1
      const candidate = [...current.slice(0, i), ...current.slice(i + chunkSize)]
      if (candidate.length === 0) continue
      if (await options.reproduces(candidate)) {
        current = candidate
        n = Math.max(2, n - 1)
        reduced = true
        break
      }
      if (iterations >= 24) break
    }

    if (!reduced) {
      if (n >= current.length) break
      n = Math.min(current.length, n * 2)
    }
  }

  const minimalReplayPath = path.join(options.outDir, "minimal-replay.jsonl")
  await Bun.write(minimalReplayPath, current.map((e) => JSON.stringify(e)).join("\n") + "\n")

  return {
    sourcePath: options.sourcePath,
    originalEvents: all.length,
    minimalEvents: current.length,
    iterations,
    minimalReplayPath,
  }
}

async function replayHttpAction(ev: ReplayEvent, actor: ChaosActor, options: ReplayRunOptions): Promise<void> {
  const payload = typeof ev.payload === "object" && ev.payload !== null ? ev.payload : undefined
  const method = payload && "method" in payload && typeof payload.method === "string" ? payload.method : "GET"
  const rawPath =
    payload && "path" in payload && typeof payload.path === "string"
      ? payload.path
      : `/api/tenants/${options.tenantID}/channels`
  const body = payload && "body" in payload ? payload.body : undefined
  // Rewrite tenant ID in recorded paths so cross-run replay targets the fresh tenant
  const reqPath = rawPath.replaceAll(/ten_[a-z0-9]+/gu, options.tenantID)
  try {
    const res = await fetch(`${options.proxy.url}${reqPath}`, {
      method,
      headers: {
        authorization: `Bearer ${actor.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : null),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (res.status >= 500 && !res.headers.has("x-bwf-chaos-fault")) {
      options.onReal5xx?.({ method, path: reqPath, status: res.status })
    }
  } catch {
    // Non-fatal network error during replay
  }
}

function replayWsAction(ev: ReplayEvent, ws: WebSocket, defaultChannelID: string): void {
  if (ws.readyState !== WebSocket.OPEN) return
  const payload = typeof ev.payload === "object" && ev.payload !== null ? ev.payload : undefined
  if (payload && "raw" in payload && typeof payload.raw === "string") {
    // Rewrite channel IDs to target current run's channel
    ws.send(payload.raw.replaceAll(/chn_[a-z0-9]+/gu, defaultChannelID))
    return
  }
  if (ev.action === "ws:chat.send") {
    ws.send(JSON.stringify({ type: "chat.send", channelID: defaultChannelID, body: `[replay#${ev.seq}]` }))
  }
}

async function replayDesktopAction(ev: ReplayEvent, session: DesktopSessionHandle): Promise<void> {
  const payload = typeof ev.payload === "object" && ev.payload !== null ? ev.payload : undefined
  try {
    if (
      (ev.action === "ui.click" || ev.action === "click") &&
      payload &&
      "id" in payload &&
      typeof payload.id === "string"
    ) {
      await session.client.action(payload.id, "click")
    }
    if (ev.action === "double_click" && payload && "targetId" in payload && typeof payload.targetId === "string") {
      await session.client.action(payload.targetId, "click")
      await session.client.action(payload.targetId, "click")
    }
    if (ev.action === "ui.type" || ev.action === "type") {
      const text = payload && "text" in payload && typeof payload.text === "string" ? payload.text : "replay"
      await session.client.input([{ kind: "text", text }])
    }
    if (ev.action === "ui.key" || ev.action === "key") {
      const key = payload && "key" in payload && typeof payload.key === "string" ? payload.key : "escape"
      await session.client.input([{ kind: "key", key }])
    }
    if (ev.action === "ui.scroll" || ev.action === "scroll") {
      const dy = payload && "dy" in payload && typeof payload.dy === "number" ? payload.dy : 240
      await session.client.input([{ kind: "wheel", x: 640, y: 400, dy }])
    }
    if (ev.action === "ui.resize" || ev.action === "resize") {
      const w = payload && "w" in payload && typeof payload.w === "number" ? payload.w : 1024
      const h = payload && "h" in payload && typeof payload.h === "number" ? payload.h : 720
      await session.client.setWindow({ w, h })
    }
    if (ev.action === "ui.theme-flip") {
      await session.client.setWindow({ theme: "light" })
      await session.client.setWindow({ theme: "dark" })
    }
    await session.client.clock(34).catch(() => undefined)
  } catch {
    // Non-fatal replay miss when node IDs differ across fresh launches
  }
}
