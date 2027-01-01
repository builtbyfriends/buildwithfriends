import { existsSync, readdirSync, readFileSync, statSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Telemetry } from "../packages/schema/src/telemetry.js"

function readProxyUrlFromVirtualFile(): string | undefined {
  const filePath = process.env.TERCES_FILE
  if (!filePath || !existsSync(filePath)) return undefined
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
  if (typeof parsed !== "object" || parsed === null || !("secrets" in parsed)) return undefined
  const secrets = parsed.secrets
  if (typeof secrets !== "object" || secrets === null) return undefined
  for (const [key, rawEntry] of Object.entries(secrets)) {
    if (key !== "AXIOM_API_TOKEN") continue
    const entry: unknown = rawEntry
    if (typeof entry === "object" && entry !== null && "proxyUrl" in entry && typeof entry.proxyUrl === "string") {
      return entry.proxyUrl
    }
  }
  return undefined
}

function resolveAxiomProxyUrl(): string | undefined {
  return process.env.AXIOM_API_TOKEN_PROXY_URL || readProxyUrlFromVirtualFile()
}

const DEFAULT_DATASET = process.env.AXIOM_DATASET || process.env.AXIOM_LOGS_DATASET || "bwf-prod-logs"
const DEFAULT_TRACES_DATASET = process.env.AXIOM_TRACES_DATASET || "bwf-prod-traces"

interface ParsedArgs {
  readonly command: string
  readonly positional: ReadonlyArray<string>
  readonly window: string
  readonly dataset: string
  readonly dsym?: string
  readonly aplOnly: boolean
  readonly narrative: boolean
  readonly limit: number
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const positional: string[] = []
  let window = "24h"
  let dataset = DEFAULT_DATASET
  let dsym: string | undefined
  let aplOnly = false
  let narrative = false
  let limit = 100

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    const next = argv[i + 1]
    if (arg === "--window" && next) {
      window = next
      i += 1
    } else if (arg === "--dataset" && next) {
      dataset = next
      i += 1
    } else if (arg === "--dsym" && next) {
      dsym = next
      i += 1
    } else if (arg === "--limit" && next) {
      const parsed = Number.parseInt(next, 10)
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(parsed, 1000)
      i += 1
    } else if (arg === "--apl") {
      aplOnly = true
    } else if (arg === "--narrative") {
      narrative = true
    } else {
      positional.push(arg)
    }
  }

  return {
    command: positional[0] ?? "help",
    positional: positional.slice(1),
    window,
    dataset,
    dsym,
    aplOnly,
    narrative,
    limit,
  }
}

function quoteApl(value: string): string {
  return `"${value.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

function windowToRange(window: string): { readonly startTime: string; readonly endTime: string } {
  const match = /^(\d+)([mhd])$/.exec(window.trim())
  const now = Date.now()
  const amount = match?.[1] ? Number.parseInt(match[1], 10) : 24
  const unit = match?.[2] ?? "h"
  const mult = unit === "m" ? 60_000 : unit === "d" ? 86_400_000 : 3_600_000
  return {
    startTime: new Date(now - amount * mult).toISOString(),
    endTime: new Date(now).toISOString(),
  }
}

type AxiomScalar = string | number | boolean | null
type AxiomRow = Record<string, AxiomScalar>

interface CompactResult {
  readonly rowsMatched: number
  readonly rowsExamined?: number
  readonly rows: ReadonlyArray<AxiomRow>
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function toAxiomScalar(value: unknown): AxiomScalar | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value
  if (value === null || value === undefined) return undefined
  return JSON.stringify(value)
}

function compactAxiomResult(raw: unknown): CompactResult {
  if (typeof raw !== "object" || raw === null) return { rowsMatched: 0, rows: [] }
  const status = "status" in raw && typeof raw.status === "object" && raw.status !== null ? raw.status : undefined
  const rowsMatchedRaw =
    status && "rowsMatched" in status && typeof status.rowsMatched === "number" ? status.rowsMatched : undefined
  const rowsExamined =
    status && "rowsExamined" in status && typeof status.rowsExamined === "number" ? status.rowsExamined : undefined

  const tables = "tables" in raw && isUnknownArray(raw.tables) ? raw.tables : undefined
  const table = tables?.[0]
  if (typeof table !== "object" || table === null) return { rowsMatched: 0, rows: [] }
  const rawFields = "fields" in table && isUnknownArray(table.fields) ? table.fields : undefined
  const rawColumns = "columns" in table && isUnknownArray(table.columns) ? table.columns : undefined
  if (!rawFields || !rawColumns) return { rowsMatched: 0, rows: [] }

  const fieldNames = rawFields.map((f) =>
    typeof f === "object" && f !== null && "name" in f && typeof f.name === "string" ? f.name : "",
  )
  const columns = rawColumns.map((col) => (isUnknownArray(col) ? col : []))
  const rowCount = columns[0]?.length ?? 0
  const rows: Array<AxiomRow> = []
  for (let r = 0; r < rowCount; r++) {
    const obj: AxiomRow = {}
    for (let c = 0; c < fieldNames.length; c++) {
      const fieldName = fieldNames[c]
      if (!fieldName) continue
      const scalar = toAxiomScalar(columns[c]?.[r])
      if (scalar !== undefined) {
        obj[fieldName] = scalar
      }
    }
    rows.push(obj)
  }
  return {
    rowsMatched: rowsMatchedRaw ?? rows.length,
    rowsExamined,
    rows,
  }
}

async function runApl(apl: string, window: string): Promise<CompactResult> {
  const proxyUrl = resolveAxiomProxyUrl()
  if (proxyUrl) {
    const range = windowToRange(window)
    const response = await fetch(`${proxyUrl.replace(/\/+$/u, "")}/v1/datasets/_apl?format=tabular`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apl,
        startTime: range.startTime,
        endTime: range.endTime,
      }),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`Axiom APL query failed (HTTP ${response.status}): ${text.slice(0, 300)}`)
    }
    return compactAxiomResult(JSON.parse(text))
  }
  const proc = Bun.spawn(
    [
      "bwf",
      "secret",
      "run",
      "--local",
      "--name",
      "AXIOM_API_TOKEN",
      "--",
      "bun",
      "script/obs.ts",
      ...process.argv.slice(2),
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) {
    throw new Error(
      err.trim() ||
        "AXIOM_API_TOKEN is not in the local bwf secret vault. Run `bwf secret create --local --name AXIOM_API_TOKEN` or pass --apl.",
    )
  }
  process.stdout.write(out)
  process.exit(0)
}

function formatNarrative(rows: ReadonlyArray<AxiomRow>): ReadonlyArray<string> {
  const first = rows[0]
  if (!first) return []
  const t0 = Date.parse(String(first._time ?? "")) || 0
  return rows.map((r) => {
    const t = Date.parse(String(r._time ?? "")) || t0
    const dt = `+${((t - t0) / 1000).toFixed(2)}s`
    const name = String(r.event_name ?? "event")
    const view = r.view ? ` @${String(r.view)}` : ""
    const act = r.action_name ?? r["attrs.action_name"]
    const frust = r.frustration_kind ?? r["attrs.frustration_kind"]
    const err = r.error_code ? ` [ERROR ${String(r.error_code)}]` : r.outcome === "error" ? " [ERROR]" : ""
    const dur = r.duration_ms !== undefined ? ` (${String(r.duration_ms)}ms)` : ""
    if (name === "ux.view.enter") {
      const ref = r["attrs.referrer_view"] ? ` from ${String(r["attrs.referrer_view"])}` : ""
      const qb = r["attrs.quick_back"] === true ? " [quick_back]" : ""
      return `${dt} VIEW ${String(r.view ?? "")}${ref}${qb}`
    }
    if (name === "ux.action") {
      return `${dt} ACT ${String(act ?? "unknown")}${view}${dur}${err}`
    }
    if (name === "ux.frustration") {
      const rep = r["attrs.repeat_count"] ? ` x${String(r["attrs.repeat_count"])}` : ""
      return `${dt} FRUSTRATION ${String(frust ?? "unknown")}${rep} on ${String(act ?? "")}${view}`
    }
    if (name === "ui.slow_frame") {
      return `${dt} SLOW_FRAME${dur}${view} msg=${String(r.msg_tag ?? r["attrs.msg_tag"] ?? "")}`
    }
    return `${dt} ${name}${view}${dur}${err}`
  })
}

function synthesizeInspectRepro(sessionID: string, rows: ReadonlyArray<AxiomRow>): string {
  const lines: string[] = [
    `#!/usr/bin/env bash`,
    `# Synthesized local repro from Axiom session ${sessionID} (${rows.length} events)`,
    `set -euo pipefail`,
    `SOCK="/tmp/bwf-repro-${sessionID.replaceAll(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}.sock"`,
    `rm -f "$SOCK"`,
    `(cd packages/desktop && ./app --no-window --inspect-socket "$SOCK") &`,
    `APP_PID=$!`,
    `trap 'kill "$APP_PID" 2>/dev/null || true; rm -f "$SOCK"' EXIT`,
    `for _ in $(seq 1 40); do [ -S "$SOCK" ] && break; sleep 0.1; done`,
    ``,
  ]

  const actionToInspect: Record<string, string> = {
    "gate.switch_signin": `action '{"text":"Sign in"}'`,
    "gate.switch_signup": `action '{"text":"Sign up"}'`,
    "gate.submit": `action '{"text":"Sign in"}'`,
    "search.open": `input '{"events":[{"kind":"key","key":"cmd+k"}]}'`,
    "search.close": `input '{"events":[{"kind":"key","key":"escape"}]}'`,
    "setting.leave": `input '{"events":[{"kind":"key","key":"escape"}]}'`,
  }

  for (const r of rows) {
    const name = String(r.event_name ?? "")
    const act = String(r.action_name ?? r["attrs.action_name"] ?? "")
    if (name === "ux.action" && act) {
      const cmd = actionToInspect[act]
      if (cmd) {
        lines.push(`(cd packages/desktop && ./app --inspect "$SOCK" ${cmd}) # ${act} @${String(r.view ?? "")}`)
      } else {
        lines.push(
          `# Unmapped action: ${act} @${String(r.view ?? "")} (part=${String(r.target_part_id ?? r["attrs.target_part_id"] ?? "none")})`,
        )
      }
    } else if (name === "ux.frustration") {
      lines.push(
        `# ORACLE: expected frustration=${String(r.frustration_kind ?? r["attrs.frustration_kind"] ?? "")} on ${act}`,
      )
    } else if (name === "ui.slow_frame") {
      lines.push(`# ORACLE: observed slow_frame duration_ms=${String(r.duration_ms ?? "")} @${String(r.view ?? "")}`)
    }
  }

  lines.push(
    `(cd packages/desktop && ./app --inspect "$SOCK" snap '{"path":"/tmp/bwf-repro-final.png"}')`,
    `(cd packages/desktop && ./app --inspect "$SOCK" quit '{"confirm":true}')`,
  )
  return lines.join("\n")
}

function buildApl(args: ParsedArgs): string | undefined {
  const ds = `['${args.dataset}']`
  switch (args.command) {
    case "user-timeline": {
      const userID = args.positional[0]
      if (!userID) throw new Error("Usage: bun run obs user-timeline <user_id> [--narrative] [--window 24h]")
      return `${ds} | where user_id == ${quoteApl(userID)} | sort by _time asc | take ${args.limit}`
    }
    case "trace-waterfall": {
      const traceID = args.positional[0]
      if (!traceID) throw new Error("Usage: bun run obs trace-waterfall <trace_id> [--window 24h]")
      const tracesDs = args.dataset === DEFAULT_DATASET ? `['${DEFAULT_TRACES_DATASET}']` : ds
      return `${tracesDs} | where trace_id == ${quoteApl(traceID)} | sort by _time asc | take ${args.limit}`
    }
    case "top-pain-points": {
      return `${ds} | where event_name in ("ux.frustration", "ui.slow_frame", "sync.mutation.rollback", "agent.hitl") or outcome == "error" or severity in ("error", "fatal") | summarize events=count(), users=dcount(user_id) by event_name, domain, outcome | sort by events desc | take ${args.limit}`
    }
    case "flag-impact": {
      const flagKey = args.positional[0]
      if (!flagKey) throw new Error("Usage: bun run obs flag-impact <flag_key> [--window 7d]")
      if (!/^[A-Za-z0-9_-]+$/.test(flagKey)) throw new Error(`Invalid flag key: ${flagKey}`)
      return `${ds} | where isnotnull(['flags.${flagKey}']) | summarize events=count(), users=dcount(user_id), errors=countif(outcome == "error"), frustrations=countif(event_name == "ux.frustration") by variant=tostring(['flags.${flagKey}']) | sort by events desc`
    }
    case "voice-health": {
      return `${ds} | where event_name in ("voice.quality.interval", "voice.call.end", "voice.ai.turn", "dictation.commit") | summarize samples=count(), users=dcount(user_id) by event_name, outcome`
    }
    case "agent-quality": {
      return `${ds} | where event_name in ("agent.turn", "agent.hitl") | summarize turns=count(), errors=countif(outcome == "error"), cancels=countif(outcome == "cancelled") by event_name, outcome | sort by turns desc`
    }
    case "synth-repro": {
      const sessionID = args.positional[0]
      if (!sessionID) throw new Error("Usage: bun run obs synth-repro <session_id> [--window 24h]")
      return `${ds} | where session_id == ${quoteApl(sessionID)} and event_name in ("ux.view.enter", "ux.action", "ux.frustration", "ui.slow_frame") | sort by _time asc | take ${args.limit}`
    }
    case "query": {
      const apl = args.positional.join(" ").trim()
      if (!apl) throw new Error('Usage: bun run obs query "<APL>" [--window 24h]')
      return apl
    }
    default:
      return undefined
  }
}

const args = parseArgs(process.argv.slice(2))

if (args.command === "schema") {
  console.log(JSON.stringify({ schema_version: 1, events: Telemetry.REGISTRY }, null, 2))
  process.exit(0)
}

if (args.command === "help" || args.command === "--help" || args.command === "-h") {
  console.log(`Usage: bun run obs <command> [options]

Commands (AI-ready JSON output):
  schema                               Print the full Glean-lite telemetry schema registry
  user-timeline <user_id>              Chronological timeline (--narrative for compact lines)
  trace-waterfall <trace_id>           Cross-domain OTLP spans from bwf-prod-traces
  top-pain-points                      Ranked frustration, slow frames, rollbacks & errors
  ux-friction                          Markov quick_back transitions + impact-ranked UX friction
  quality-scores                       Composite [0,1] Q_agent, Q_dict, and Q_voice scores
  synth-repro <session_id>             Synthesize executable ./app --inspect-socket repro script
  symbolicate [session_id]             Symbolicate latest ui.crash via R2/local dSYM + atos
  flag-impact <flag_key>               Compare errors & frustration by flag variant
  voice-health                         Voice MOS, RTT, loss, and dictation summary
  agent-quality                        AI agent turn latency, error, and cancel breakdown
  query "<APL>"                        Run a raw APL query against Axiom

Options:
  --window <15m|24h|7d>                Time window (default: 24h)
  --dataset <name>                     Axiom dataset (default: ${DEFAULT_DATASET})
  --dsym <path>                        Local .dSYM bundle or binary path (for symbolicate)
  --limit <n>                          Max rows (default: 100)
  --narrative                          Compact 1-line-per-event format (for user-timeline)
  --apl                                Print the generated APL query without executing it`)
  process.exit(0)
}

function findDwarfBinary(dsymPath: string): string {
  if (!existsSync(dsymPath)) throw new Error(`dSYM path does not exist: ${dsymPath}`)
  if (!statSync(dsymPath).isDirectory()) return dsymPath
  const dwarfDir = join(dsymPath, "Contents", "Resources", "DWARF")
  if (!existsSync(dwarfDir)) throw new Error(`Missing Contents/Resources/DWARF inside ${dsymPath}`)
  const entries = readdirSync(dwarfDir).filter((name) => !name.startsWith("."))
  const firstEntry = entries[0]
  if (!firstEntry) throw new Error(`No DWARF binaries inside ${dwarfDir}`)
  return join(dwarfDir, firstEntry)
}

async function resolveDsymBinary(
  buildVersion: string,
  explicitPath: string | undefined,
): Promise<{ readonly dwarfBinary: string; readonly source: string; readonly cleanupDir?: string }> {
  if (explicitPath) {
    return { dwarfBinary: findDwarfBinary(explicitPath), source: explicitPath }
  }
  const localDsym = "packages/desktop/app.dSYM"
  if (buildVersion === "dev" && existsSync(localDsym)) {
    return { dwarfBinary: findDwarfBinary(localDsym), source: localDsym }
  }
  const url = `https://downloads.buildwithfriends.dev/symbols/mac/bwf-desktop-${encodeURIComponent(buildVersion)}-arm64.dSYM.tar.gz`
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(
      `Could not fetch dSYM archive from ${url} (HTTP ${response.status}). Pass --dsym <path> for local builds.`,
    )
  }
  const tempDir = mkdtempSync(join(tmpdir(), "bwf-dsym-"))
  const archivePath = join(tempDir, "symbols.dSYM.tar.gz")
  await Bun.write(archivePath, await response.arrayBuffer())
  const extract = Bun.spawnSync(["/usr/bin/tar", "-xzf", archivePath, "-C", tempDir])
  if (extract.exitCode !== 0) {
    rmSync(tempDir, { recursive: true, force: true })
    throw new Error(`Failed to extract ${archivePath}: ${extract.stderr.toString()}`)
  }
  const bundle = readdirSync(tempDir).find((entry) => entry.endsWith(".dSYM"))
  if (!bundle) {
    rmSync(tempDir, { recursive: true, force: true })
    throw new Error(`No .dSYM bundle found in ${url}`)
  }
  return { dwarfBinary: findDwarfBinary(join(tempDir, bundle)), source: url, cleanupDir: tempDir }
}

if (args.command === "symbolicate") {
  const sessionID = args.positional[0]
  const ds = `['${args.dataset}']`
  const filter = sessionID ? ` and session_id == ${quoteApl(sessionID)}` : ""
  const apl = `${ds} | where event_name == "ui.crash"${filter} | sort by _time desc | take 1`
  if (args.aplOnly) {
    console.log(JSON.stringify({ dataset: args.dataset, window: args.window, apl }, null, 2))
    process.exit(0)
  }
  const res = await runApl(apl, args.window)
  const crash = res.rows[0]
  if (!crash) {
    console.log(JSON.stringify({ dataset: args.dataset, window: args.window, found: false, crash: null }, null, 2))
    process.exit(0)
  }
  const buildVersion = String(crash.build_version ?? "dev")
  const loadAddr = String(crash["attrs.load_addr"] ?? "0x100000000")
  const framesRaw = String(crash["attrs.frames_hex"] ?? "")
  const pcs = framesRaw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^0x[0-9a-fA-F]+$/.test(s))

  if (pcs.length === 0) {
    console.log(
      JSON.stringify(
        { dataset: args.dataset, found: true, crash, frames: [], warning: "No valid hex PCs in attrs.frames_hex" },
        null,
        2,
      ),
    )
    process.exit(0)
  }

  const resolvedDsym = await resolveDsymBinary(buildVersion, args.dsym)
  try {
    const tool = process.platform === "darwin" ? "atos" : "llvm-symbolizer"
    const cmd =
      process.platform === "darwin"
        ? ["/usr/bin/atos", "-o", resolvedDsym.dwarfBinary, "-l", loadAddr, ...pcs]
        : ["llvm-symbolizer", "-e", resolvedDsym.dwarfBinary, ...pcs]
    const proc = Bun.spawnSync(cmd)
    if (proc.exitCode !== 0) {
      throw new Error(`${tool} failed (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`)
    }
    const lines = proc.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => line.trim())
    const frames = pcs.map((pc, idx) => ({ pc, resolved: lines[idx] ?? pc }))
    console.log(
      JSON.stringify(
        {
          dataset: args.dataset,
          found: true,
          dsym_source: resolvedDsym.source,
          crash: {
            _time: crash._time,
            session_id: crash.session_id,
            user_id: crash.user_id,
            build_version: buildVersion,
            signal: crash["attrs.signal"],
            binary_uuid: crash["attrs.binary_uuid"],
            load_addr: loadAddr,
            last_msg_tag: crash["attrs.last_msg_tag"],
            action_ring: crash["attrs.action_ring"],
          },
          frames,
        },
        null,
        2,
      ),
    )
  } finally {
    if (resolvedDsym.cleanupDir) rmSync(resolvedDsym.cleanupDir, { recursive: true, force: true })
  }
  process.exit(0)
}

if (args.command === "ux-friction") {
  const ds = `['${args.dataset}']`
  const edgesApl = `${ds} | where event_name == "ux.view.enter" | summarize transitions=count(), quick_backs=countif(['attrs.quick_back'] == true), users=dcount(user_id) by from=tostring(['attrs.referrer_view']), to=view | sort by quick_backs desc, transitions desc | take 30`
  const frictionApl = `${ds} | where event_name in ("ux.frustration", "ux.action") and (event_name == "ux.frustration" or outcome == "error") | summarize events=count(), users=dcount(user_id) by event_name, view, outcome, error_code, action=tostring(['attrs.action_name']), kind=tostring(['attrs.frustration_kind']) | sort by users desc, events desc | take 30`
  if (args.aplOnly) {
    console.log(JSON.stringify({ dataset: args.dataset, window: args.window, edgesApl, frictionApl }, null, 2))
    process.exit(0)
  }
  const [edges, friction] = await Promise.all([runApl(edgesApl, args.window), runApl(frictionApl, args.window)])
  const weights: Record<string, number> = {
    abandonment: 5,
    error_click: 4,
    undo_retry: 3,
    rage_click: 3,
    quick_back: 2,
    dead_click: 1,
  }
  const ranked = friction.rows
    .map((row) => {
      const kind = String(row.kind ?? (row.outcome === "error" ? "error_click" : "rage_click"))
      const users = Number(row.users ?? 1)
      const events = Number(row.events ?? 1)
      const w = weights[kind] ?? 2
      return { ...row, impact_score: users * w + Math.round(events * 0.25) }
    })
    .sort((a, b) => b.impact_score - a.impact_score)

  console.log(
    JSON.stringify(
      {
        dataset: args.dataset,
        window: args.window,
        view_transitions: edges.rows,
        ranked_friction: ranked,
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

if (args.command === "quality-scores") {
  const ds = `['${args.dataset}']`
  const apl = `${ds} | where event_name in ("agent.turn", "agent.hitl", "dictation.commit", "voice.quality.interval", "voice.ai.turn") | summarize total=count(), ok=countif(outcome == "ok"), cancelled=countif(outcome == "cancelled"), errored=countif(outcome == "error") by event_name`
  if (args.aplOnly) {
    console.log(JSON.stringify({ dataset: args.dataset, window: args.window, apl }, null, 2))
    process.exit(0)
  }
  const res = await runApl(apl, args.window)
  const byName = new Map(res.rows.map((r) => [String(r.event_name), r]))
  const scoreOf = (name: string): { readonly samples: number; readonly score: number | null } => {
    const row = byName.get(name)
    const total = Number(row?.total ?? 0)
    if (total === 0) return { samples: 0, score: null }
    const ok = Number(row?.ok ?? 0)
    const cancelled = Number(row?.cancelled ?? 0)
    const errored = Number(row?.errored ?? 0)
    const raw = (ok + 0.35 * cancelled) / Math.max(1, total) - 0.15 * (errored / Math.max(1, total))
    return { samples: total, score: Math.max(0, Math.min(1, Number(raw.toFixed(3)))) }
  }
  console.log(
    JSON.stringify(
      {
        dataset: args.dataset,
        window: args.window,
        Q_agent: scoreOf("agent.turn"),
        Q_dict: scoreOf("dictation.commit"),
        Q_voice: scoreOf("voice.quality.interval"),
        raw_counts: res.rows,
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

const apl = buildApl(args)
if (!apl) {
  console.error(`Unknown command: ${args.command}. Run \`bun run obs help\`.`)
  process.exit(1)
}

if (args.aplOnly) {
  console.log(JSON.stringify({ dataset: args.dataset, window: args.window, apl }, null, 2))
  process.exit(0)
}

const result = await runApl(apl, args.window)
if (args.command === "user-timeline" && args.narrative) {
  console.log(
    JSON.stringify(
      {
        dataset: args.dataset,
        window: args.window,
        rowsMatched: result.rowsMatched,
        narrative: formatNarrative(result.rows),
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

if (args.command === "synth-repro") {
  const sessionID = args.positional[0] ?? ""
  console.log(synthesizeInspectRepro(sessionID, result.rows))
  process.exit(0)
}

console.log(JSON.stringify({ dataset: args.dataset, window: args.window, apl, result }, null, 2))
