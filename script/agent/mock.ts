import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AGENT_ROOT, AgentError, assertNotLiveKey, assertToolAllowed, emitOutput, getCopyContext } from "./config.ts"
import type { CopyContext } from "./config.ts"
import { inspectRpc } from "./drive.ts"
import { asNumber, asString, isJsonArray, isJsonObject, parseJsonObject } from "./json.ts"
import type { JsonObject } from "./json.ts"

export const FIXTURE_FILES_DIR = path.join(AGENT_ROOT, "fixtures/files")

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763606060000000040001f61738550000000049454e44ae426082",
  "hex",
)

export function ensureUploadShelf(): Array<{ name: string; kind: string; path: string; bytes: number }> {
  if (!existsSync(FIXTURE_FILES_DIR)) mkdirSync(FIXTURE_FILES_DIR, { recursive: true })
  const specs: Array<{ name: string; kind: string; content: Buffer | string }> = [
    { name: "good.png", kind: "valid_image", content: TINY_PNG },
    { name: "good.txt", kind: "valid_text", content: "Sample uploaded text file.\n" },
    { name: "empty.txt", kind: "empty", content: "" },
    { name: "corrupt.png", kind: "broken_image", content: Buffer.from("89504e47deadbeef", "hex") },
    { name: "oversize.bin", kind: "too_large_26mb", content: Buffer.alloc(26 * 1024 * 1024, 0x41) },
    { name: "disguised.png", kind: "wrong_mime_html_as_png", content: "<html><body>not a png</body></html>" },
  ]
  return specs.map((s) => {
    const full = path.join(FIXTURE_FILES_DIR, s.name)
    const bytes = typeof s.content === "string" ? Buffer.byteLength(s.content) : s.content.byteLength
    if (!existsSync(full) || Bun.file(full).size !== bytes) writeFileSync(full, s.content)
    return { name: s.name, kind: s.kind, path: full, bytes }
  })
}

async function mockReq(ctx: CopyContext, reqPath: string, init?: RequestInit): Promise<JsonObject> {
  const res = await fetch(`${ctx.mockUrl}${reqPath}`, {
    ...init,
    signal: AbortSignal.timeout(5000),
  }).catch(() => {
    throw new AgentError(`Mock server unreachable at ${ctx.mockUrl}`, `Run: bun run agent run start --copy ${ctx.copy}`)
  })
  const text = await res.text()
  const parsed = text ? parseJsonObject(text) : {}
  if (!res.ok) {
    throw new AgentError(
      `Mock ${reqPath} failed (${res.status}): ${JSON.stringify(parsed)}`,
      "Check bun run agent mock status",
    )
  }
  return parsed
}

function parseDurationMs(spec: string): number {
  const m = /^(\d+)([smhd])$/.exec(spec.trim())
  if (!m) throw new AgentError(`Invalid duration "${spec}"`, "Use e.g. 30d, 12h, 15m, 10s")
  const n = Number(m[1])
  const unit = m[2]
  if (unit === "s") return n * 1000
  if (unit === "m") return n * 60_000
  if (unit === "h") return n * 3_600_000
  return n * 86_400_000
}

/** Propagate clock offset to local Postgres (_agent_clock table via bun SQL) and active desktop sockets. */
async function syncClockTargets(
  ctx: CopyContext,
  offsetMs: number,
  iso: string,
): Promise<{ pgSynced: boolean; desktopsSynced: number }> {
  let pgSynced: boolean
  let sql: Bun.SQL | undefined
  try {
    sql = new Bun.SQL(`postgres://bwf:local@127.0.0.1:${ctx.ports.pg}/postgres`)
    await sql`CREATE TABLE IF NOT EXISTS _agent_clock (id int PRIMARY KEY, offset_ms bigint NOT NULL, effective_at timestamptz NOT NULL)`
    await sql`INSERT INTO _agent_clock (id, offset_ms, effective_at) VALUES (1, ${offsetMs}, ${iso}) ON CONFLICT (id) DO UPDATE SET offset_ms = ${offsetMs}, effective_at = ${iso}`
    pgSynced = true
  } catch {
    pgSynced = false
  } finally {
    await sql?.close().catch(() => undefined)
  }

  let desktopsSynced = 0
  const prefix = `bwf-agent-${ctx.copy}-`
  try {
    for (const file of readdirSync("/tmp")) {
      if (!file.startsWith(prefix) || !file.endsWith(".sock")) continue
      const sock = path.join("/tmp", file)
      try {
        if (offsetMs <= 0) {
          await inspectRpc(sock, "clock", { mode: "wall" })
        } else {
          await inspectRpc(sock, "clock", { mode: "virtual" })
          await inspectRpc(sock, "clock", { advance: Math.min(offsetMs, 60_000) })
        }
        desktopsSynced += 1
      } catch {
        // socket closed
      }
    }
  } catch {
    // ignore /tmp scan failure
  }
  return { pgSynced, desktopsSynced }
}

export async function handleMockCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "mock: outside service stand-ins, inbox, clock, cron, upload shelf",
        "  status                                    show providers, clock, inbox, stuck count",
        "  outcome <provider> <mode>                 set ok|refuse|confirm|delay|reverse|dispute|timeout|down|lost_response|malformed_json",
        "  mode <provider> <fake|test> --key <k>     switch provider mode (refuses live keys)",
        "  inbox [email] [--id <id>]                 list inbox or read one message",
        "  inbox-fail <on|off>                       toggle email delivery failures",
        "  webhook github [--delivery <m>]           emit ok|late|duplicate|out_of_order|fail",
        "  clock [get|set <ISO>|advance <Nd>|reset]  move or reset shared clock (mock + Postgres + desktop)",
        "  cron [run <job>]                          trigger scheduled work now",
        "  files                                     list upload fixture shelf",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "mock")

  if (sub === "status") {
    const data = await mockReq(ctx, "/_mock/health")
    emitOutput(data, opts.json, [
      `mock=${ctx.mockUrl} now=${asString(data.now)} calls=${asNumber(data.calls)} inbox=${asNumber(data.inbox)} stuck=${asNumber(data.stuck)}`,
      `outcomes=${JSON.stringify(data.outcomes ?? {})}`,
    ])
    return
  }

  if (sub === "outcome") {
    const provider = args[1]
    const outcome = args[2]
    if (!provider || !outcome) {
      throw new AgentError(
        "Usage: mock outcome <provider> <mode>",
        "Providers: email,linear,github,triage,stt,braid,google",
      )
    }
    const data = await mockReq(ctx, "/_mock/outcome", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, outcome }),
    })
    emitOutput(data, opts.json, [`${provider} -> ${outcome}`])
    return
  }

  if (sub === "mode") {
    const provider = args[1]
    const mode = args[2]
    const keyIdx = args.indexOf("--key")
    const key = keyIdx >= 0 ? args[keyIdx + 1] : undefined
    if (!provider || (mode !== "fake" && mode !== "test")) {
      throw new AgentError(
        "Usage: mock mode <provider> <fake|test> [--key <testKey>]",
        "Example: mock mode linear test --key test_123",
      )
    }
    if (mode === "test" && !key) {
      throw new AgentError(
        `Test mode for ${provider} requires --key <testKey>`,
        "Example: mock mode linear test --key test_123",
      )
    }
    if (key) assertNotLiveKey(key, provider, ctx.policy)
    const data = await mockReq(ctx, "/_mock/mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, mode }),
    })
    emitOutput(data, opts.json, [`${provider} mode -> ${mode}`])
    return
  }

  if (sub === "inbox") {
    const idIdx = args.indexOf("--id")
    const id = idIdx >= 0 ? args[idIdx + 1] : undefined
    const email = args[1] && !args[1].startsWith("--") ? args[1] : undefined
    const q = new URLSearchParams()
    if (email) q.set("to", email)
    if (id) q.set("id", id)
    const data = await mockReq(ctx, `/_mock/inbox?${q}`)
    if (id) {
      emitOutput(data, opts.json, [
        `id=${asString(data.id)} to=${asString(data.to)} subject=${asString(data.subject)} code=${asString(data.code, "-")}`,
        asString(data.text).trim(),
      ])
      return
    }
    const msgs = isJsonArray(data.messages) ? data.messages : []
    const lines: string[] = []
    for (const item of msgs) {
      if (!isJsonObject(item)) continue
      lines.push(
        `${asString(item.id)}  to=${asString(item.to)}  code=${asString(item.code, "-")}  links=${asNumber(item.links)}  subj=${asString(item.subject)}`,
      )
    }
    emitOutput(data, opts.json, lines.length === 0 ? ["inbox empty"] : lines)
    return
  }

  if (sub === "inbox-fail") {
    const on = args[1] === "on"
    const data = await mockReq(ctx, "/_mock/outcome", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "email", outcome: on ? "down" : "ok" }),
    })
    emitOutput(data, opts.json, [`email delivery -> ${on ? "failing" : "ok"}`])
    return
  }

  if (sub === "webhook") {
    const provider = args[1]
    if (provider !== "github") {
      throw new AgentError(
        "Usage: mock webhook github [--delivery ok|late|duplicate|out_of_order|fail]",
        "Only github webhooks are supported",
      )
    }
    const dIdx = args.indexOf("--delivery")
    const delivery = (dIdx >= 0 ? args[dIdx + 1] : "ok") ?? "ok"
    const data = await mockReq(ctx, "/_mock/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, delivery }),
    })
    emitOutput(data, opts.json, [`webhook ${provider} (${delivery}) -> ${JSON.stringify(data)}`])
    return
  }

  if (sub === "clock") {
    assertToolAllowed(ctx.env, "clock")
    const action = args[1] ?? "get"
    let payload: JsonObject | undefined
    if (action === "reset") payload = { action: "reset" }
    else if (action === "set") {
      const isoArg = args[2]
      if (!isoArg) throw new AgentError("Missing ISO timestamp", "Example: mock clock set 2027-01-31T23:59:00Z")
      payload = { action: "set", iso: isoArg }
    } else if (action === "advance") {
      const durArg = args[2]
      if (!durArg) throw new AgentError("Missing duration", "Example: mock clock advance 30d")
      payload = { action: "advance", ms: parseDurationMs(durArg) }
    }
    const data = await mockReq(
      ctx,
      "/_mock/clock",
      payload
        ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
        : undefined,
    )
    const now = asString(data.now)
    const offsetMs = asNumber(data.clockOffsetMs)
    const synced = payload ? await syncClockTargets(ctx, offsetMs, now) : { pgSynced: false, desktopsSynced: 0 }
    emitOutput({ ...data, ...synced }, opts.json, [
      `clock=${now} offsetMs=${offsetMs} pg=${synced.pgSynced} desktops=${synced.desktopsSynced}`,
    ])
    return
  }

  if (sub === "cron") {
    const job = args[1] === "run" ? (args[2] ?? "all") : (args[1] ?? "all")
    const data = await mockReq(ctx, "/_mock/cron", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ job }),
    })
    emitOutput(data, opts.json, [`cron ran: ${JSON.stringify(data)}`])
    return
  }

  if (sub === "files") {
    const files = ensureUploadShelf()
    emitOutput(
      files,
      opts.json,
      files.map((f) => `${f.name.padEnd(15)} ${f.kind.padEnd(24)} ${f.bytes}B  ${f.path}`),
    )
    return
  }

  throw new AgentError(`Unknown mock subcommand "${sub}"`, "Run: bun run agent mock")
}
