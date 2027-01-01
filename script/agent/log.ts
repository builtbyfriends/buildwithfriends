import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { AgentError, assertToolAllowed, emitOutput, getCopyContext, RECORDINGS_DIR, REPO_ROOT } from "./config.ts"
import type { CopyContext } from "./config.ts"
import { asBoolean, asNumber, asOptionalString, asString, parseJsonObject } from "./json.ts"

const PKG_VERSION = asString(
  parseJsonObject(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version,
  "0.0.0",
)

/** Scrub PII, tokens, JWTs, 6-digit codes, passwords, signed/invite links, and amounts. */
export function scrubPii(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[JWT]")
    .replace(/bwf_agent_[A-Za-z0-9._-]+/g, "bwf_agent_[REDACTED]")
    .replace(/bwf_sec_[A-Za-z0-9._-]+/g, "bwf_sec_[REDACTED]")
    .replace(/\b(sk_live_|sk-proj-|sk-ant-|ghp_|github_pat_|gho_|ghs_|AIza)[A-Za-z0-9._-]+/g, "[KEY]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[EMAIL]")
    .replace(/\b(password|passwd|secret|token|code)\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[REDACTED]")
    .replace(/\b[0-9]{6}\b/g, "[CODE]")
    .replace(/\$\d+(?:,\d{3})*(?:\.\d{2})?/g, "[AMOUNT]")
    .replace(/https?:\/\/[^\s"'<>]*\/(i|invite|verify|reset|intake)\/[^\s"'<>]+/gi, "[PRIVATE_LINK]")
}

interface LogEntry {
  readonly service: string
  readonly ts?: string
  readonly level: string
  readonly msg: string
  readonly traceId?: string
  readonly actor?: string
  readonly fingerprint: string
}

function fingerprintFor(service: string, msg: string): string {
  const norm = scrubPii(msg)
    .replace(/\b[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .slice(0, 120)
  return createHash("sha1").update(`${service}:${norm}`).digest("hex").slice(0, 10)
}

function readAllEntries(ctx: CopyContext): LogEntry[] {
  if (!existsSync(ctx.stateDir)) return []
  const entries: LogEntry[] = []

  const traceFile = path.join(ctx.stateDir, "trace.jsonl")
  if (existsSync(traceFile)) {
    for (const line of readFileSync(traceFile, "utf8").split("\n").filter(Boolean)) {
      try {
        const obj = parseJsonObject(line)
        const ok = asBoolean(obj.ok, true)
        const status = asNumber(obj.status, 200)
        const msg = scrubPii(
          `${asString(obj.kind, "event")} ${asString(obj.method)} ${asString(obj.path)} status=${status}`.trim(),
        )
        entries.push({
          service: "agent-trace",
          ts: asOptionalString(obj.ts),
          level: !ok || status >= 500 ? "error" : status >= 400 ? "warn" : "info",
          msg,
          traceId: asOptionalString(obj.traceId),
          actor: asOptionalString(obj.actor),
          fingerprint: fingerprintFor("agent-trace", msg),
        })
      } catch {
        // skip malformed
      }
    }
  }

  const files = readdirSync(ctx.stateDir).filter((f) => f.endsWith(".log"))
  const errRe = /(error|exception|panic|fatal|unhandled|500|blood trap|failed)/i
  for (const file of files) {
    const service = file.replace(/\.log$/, "")
    const full = path.join(ctx.stateDir, file)
    const fallbackTs = statSync(full).mtime.toISOString()
    const text = readFileSync(full, "utf8")
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      let level = "info"
      let msg = line
      let traceId: string | undefined
      let ts: string = fallbackTs
      if (line.startsWith("{")) {
        try {
          const j = parseJsonObject(line)
          level = asString(j.level, "info").toLowerCase()
          msg = asString(j.msg) || asString(j.message) || line
          traceId = asOptionalString(j.traceId)
          ts = asOptionalString(j.timestamp) ?? fallbackTs
        } catch {
          // plain text
        }
      } else if (errRe.test(line)) {
        level = "error"
      }
      const clean = scrubPii(msg).slice(0, 200)
      entries.push({
        service,
        ts,
        level,
        msg: clean,
        traceId,
        fingerprint: fingerprintFor(service, clean),
      })
    }
  }
  return entries
}

export async function handleLogCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "log: inspect errors and traces (PII scrubbed)",
        "  recent [--minutes N] [--all]     grouped error summary (fingerprint, count, actors, version)",
        "  trace <id|actor|fingerprint>     timeline for one trace id, actor, or error fingerprint",
        "  scrub-check                      verify zero raw PII/tokens appear in agent artifacts",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "log")
  if (ctx.env === "live") {
    throw new AgentError(
      `Live logs (${ctx.policy.gatewayHost}) are served via Axiom, not local .cloudflare/agent/`,
      "Run: bun run obs errors --window 1h",
    )
  }

  const all = readAllEntries(ctx)

  if (sub === "recent") {
    const minIdx = args.indexOf("--minutes")
    const mins = minIdx >= 0 ? Number(args[minIdx + 1]) : 10
    if (!Number.isFinite(mins) || mins <= 0) {
      throw new AgentError(
        `Invalid --minutes value "${args[minIdx + 1] ?? ""}"`,
        "Use a positive number, e.g. --minutes 15",
      )
    }
    const cutoff = Date.now() - mins * 60_000
    const includeAll = args.includes("--all")
    const filtered = all.filter((e) => {
      if (!includeAll && e.level !== "error" && e.level !== "warn") return false
      if (e.ts && Date.parse(e.ts) < cutoff) return false
      return true
    })

    const groups = new Map<
      string,
      { fingerprint: string; service: string; count: number; actors: Set<string>; sinceVersion: string; sample: string }
    >()
    for (const e of filtered) {
      const g = groups.get(e.fingerprint)
      if (g) {
        g.count += 1
        if (e.actor) g.actors.add(e.actor)
      } else {
        groups.set(e.fingerprint, {
          fingerprint: e.fingerprint,
          service: e.service,
          count: 1,
          actors: new Set(e.actor ? [e.actor] : []),
          sinceVersion: PKG_VERSION,
          sample: e.msg,
        })
      }
    }
    const list = [...groups.values()]
      .map((g) => ({ ...g, actors: [...g.actors], actorCount: g.actors.size }))
      .sort((a, b) => b.count - a.count)

    emitOutput(
      { windowMinutes: mins, groups: list },
      opts.json,
      list.length === 0
        ? [`0 errors in last ${mins}m`]
        : [
            `errors (${list.length} unique, pass fingerprint to 'log trace'):`,
            ...list
              .slice(0, 20)
              .map(
                (g) =>
                  `  ${g.fingerprint}  x${g.count}  actors=${g.actorCount}  v${g.sinceVersion}  [${g.service}] ${g.sample.slice(0, 90)}`,
              ),
          ],
    )
    return
  }

  if (sub === "trace") {
    const query = args[1]
    if (!query) throw new AgentError("Missing traceId, actor, or fingerprint", "Run: bun run agent log recent")
    const needle = query.toLowerCase()
    const matches = all.filter(
      (e) =>
        e.fingerprint === query ||
        e.traceId === query ||
        e.actor?.toLowerCase() === needle ||
        e.msg.toLowerCase().includes(needle) ||
        e.service.toLowerCase() === needle,
    )
    emitOutput(
      { query, count: matches.length, events: matches.slice(-40) },
      opts.json,
      matches.length === 0
        ? [`no events matched "${query}"`]
        : matches.slice(-40).map((e) => `${e.ts ?? "-"}  [${e.service}/${e.level}] ${e.traceId ?? "-"}  ${e.msg}`),
    )
    return
  }

  if (sub === "scrub-check") {
    // Scan actual trace.jsonl and recording .meta.json files on disk for leaked tokens/codes/emails
    const leaks: Array<{ file: string; kind: string }> = []
    const patterns: Array<{ kind: string; re: RegExp }> = [
      { kind: "bearer_token", re: /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._-]{12,}/i },
      { kind: "bare_jwt", re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/ },
      { kind: "agent_token", re: /bwf_agent_(?!\[REDACTED\])[A-Za-z0-9._-]{8,}/ },
      { kind: "provider_key", re: /\b(sk_live_|sk-proj-|sk-ant-|ghp_|github_pat_|gho_|ghs_|AIza)[A-Za-z0-9._-]+/ },
      { kind: "raw_email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
    ]
    const toScan: string[] = []
    const traceFile = path.join(ctx.stateDir, "trace.jsonl")
    if (existsSync(traceFile)) toScan.push(traceFile)
    if (existsSync(RECORDINGS_DIR)) {
      for (const f of readdirSync(RECORDINGS_DIR).filter((n) => n.endsWith(".meta.json"))) {
        toScan.push(path.join(RECORDINGS_DIR, f))
      }
    }
    for (const file of toScan) {
      const content = readFileSync(file, "utf8")
      for (const p of patterns) {
        if (p.re.test(content)) leaks.push({ file: path.basename(file), kind: p.kind })
      }
    }
    emitOutput({ ok: leaks.length === 0, scanned: toScan.length, leaks }, opts.json, [
      `${leaks.length === 0 ? "PASS" : "FAIL"} scrub-check scanned=${toScan.length} leaks=${leaks.length}`,
      ...leaks.map((l) => `  LEAK ${l.kind} in ${l.file}`),
    ])
    if (leaks.length > 0) process.exit(1)
    return
  }

  throw new AgentError(`Unknown log subcommand "${sub}"`, "Run: bun run agent log")
}
