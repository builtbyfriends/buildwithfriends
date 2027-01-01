#!/usr/bin/env bun
// Awareness-gated push-to-checkout sync daemon.
// Subscribes to BraidGateDO `/watch` WebSocket Hibernation events, fetches new `main` objects
// in the background immediately, and fast-forwards ONLY when the working tree is clean
// (for colocated `jj` workspaces, runs `jj git fetch` without touching active edits).
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { applyPushAdvance } from "../packages/core/src/changes/push-sync.ts"
import type { MainAdvancedEvent, SyncOutcome } from "../packages/core/src/changes/push-sync.ts"
import { openWebSocket } from "../packages/core/src/sandbox/bun-ws.js"
import { parseArgs } from "node:util"

export { applyPushAdvance }
export type { MainAdvancedEvent, SyncOutcome }

const DEFAULT_WATCH_URL = "wss://bwf-braid-gate.buildwithfriends.workers.dev/watch"

const USAGE = `Usage: bun script/braid-watch.ts [options]

Awareness-gated push-to-checkout daemon for Braid + Cloudflare Artifacts.

Options:
  --url <ws-url>     Braid Gate WebSocket URL (default: BRAID_WATCH_URL or ${DEFAULT_WATCH_URL})
  --token <token>    Bearer token (default: BRAID_AUTH_TOKEN or ~/.config/bwf/braid-token)
  --remote <name>    Git remote to fetch from (default: origin)
  --branch <name>    Trunk branch to fast-forward (default: main)
  --cwd <path>       Checkout directory to sync (default: current working directory)
  -h, --help         Show help`

function loadBraidToken(explicit?: string): string {
  const fromArg = explicit?.trim()
  if (fromArg) return fromArg
  const fromEnv = (process.env.BRAID_AUTH_TOKEN ?? process.env.BRAID_AUTH ?? "").trim()
  if (fromEnv) return fromEnv
  const tokenPath = resolve(homedir(), ".config/bwf/braid-token")
  if (existsSync(tokenPath)) {
    return readFileSync(tokenPath, "utf8").trim()
  }
  return ""
}

function isMainAdvancedEvent(value: unknown): value is MainAdvancedEvent {
  if (typeof value !== "object" || value === null) return false
  return (
    "type" in value &&
    value.type === "main_advanced" &&
    "ref" in value &&
    typeof value.ref === "string" &&
    "sha" in value &&
    typeof value.sha === "string"
  )
}

function connectWatch(opts: {
  wsUrl: string
  token: string
  cwd: string
  remote: string
  branch: string
  attempt: number
}) {
  console.log(
    `[braid-watch] connecting to ${opts.wsUrl} (cwd=${opts.cwd}, remote=${opts.remote}, branch=${opts.branch})`,
  )
  const headers: Record<string, string> = opts.token ? { Authorization: `Bearer ${opts.token}` } : {}
  const ws = openWebSocket(opts.wsUrl, headers)
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let syncQueue: Promise<void> = Promise.resolve()

  ws.addEventListener("open", () => {
    console.log("[braid-watch] connected")
    opts.attempt = 0
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping")
    }, 30_000)
  })

  ws.addEventListener("message", (evt) => {
    const raw = typeof evt.data === "string" ? evt.data : ""
    if (!raw || raw === "pong") return
    let rawPayload: unknown
    try {
      rawPayload = JSON.parse(raw)
    } catch {
      console.warn("[braid-watch] ignoring malformed JSON frame")
      return
    }
    if (!isMainAdvancedEvent(rawPayload)) return
    if (rawPayload.ref !== `refs/heads/${opts.branch}`) return
    syncQueue = syncQueue
      .then(() =>
        applyPushAdvance({
          cwd: opts.cwd,
          remote: opts.remote,
          branch: opts.branch,
          event: rawPayload,
        }),
      )
      .then((outcome) => {
        console.log(`[braid-watch] ${JSON.stringify(outcome)}`)
      })
      .catch((error: unknown) => {
        console.error("[braid-watch] failed to apply push advance:", error)
      })
  })

  ws.addEventListener("close", (evt) => {
    if (pingTimer) clearInterval(pingTimer)
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(opts.attempt, 5))
    console.log(`[braid-watch] connection closed (code=${evt.code}); reconnecting in ${delayMs}ms`)
    setTimeout(() => connectWatch({ ...opts, attempt: opts.attempt + 1 }), delayMs)
  })

  ws.addEventListener("error", (err) => {
    console.error("[braid-watch] websocket error:", err)
  })
}

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      remote: { type: "string", default: "origin" },
      branch: { type: "string", default: "main" },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (parsed.values.help) {
    console.log(USAGE)
    process.exit(0)
  }

  if (parsed.values.token) {
    console.warn(
      "[braid-watch] Warning: --token is deprecated because CLI args are visible in ps; use BRAID_AUTH_TOKEN or ~/.config/bwf/braid-token.",
    )
  }

  const wsUrl = parsed.values.url ?? process.env.BRAID_WATCH_URL ?? DEFAULT_WATCH_URL
  const token = loadBraidToken(parsed.values.token)
  if (!token) {
    console.error("[braid-watch] BRAID_AUTH_TOKEN is not set and ~/.config/bwf/braid-token was not found")
    process.exit(1)
  }
  const cwd = parsed.values.cwd ? resolve(parsed.values.cwd) : process.cwd()
  const remote = parsed.values.remote ?? "origin"
  const branch = parsed.values.branch ?? "main"

  connectWatch({ wsUrl, token, cwd, remote, branch, attempt: 0 })
}

if (import.meta.main) {
  await main()
}
