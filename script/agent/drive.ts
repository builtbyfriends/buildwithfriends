import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { apiCall, getActor, loadCast, parseSituation } from "./cast.ts"
import { AgentError, assertToolAllowed, emitOutput, ensureDir, getCopyContext, REPO_ROOT } from "./config.ts"
import type { CopyContext } from "./config.ts"
import { asBoolean, asNumber, asString, isJsonArray, isJsonObject, parseJson, parseJsonObject } from "./json.ts"
import type { JsonObject } from "./json.ts"
import { scrubPii } from "./log.ts"
import { sendInspectRpc } from "../lib/inspect-rpc.ts"

export interface InspectNode {
  readonly kind: string
  readonly text: string
  readonly rect: { x: number; y: number; w: number; h: number }
}

export async function inspectRpc(socketPath: string, method: string, params: JsonObject = {}): Promise<JsonObject> {
  try {
    return await sendInspectRpc(socketPath, method, params)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new AgentError(msg, "Open desktop first: bun run agent drive screen open owner")
  }
}

function parseNodes(raw: JsonObject): InspectNode[] {
  const list = isJsonArray(raw.nodes) ? raw.nodes : []
  const out: InspectNode[] = []
  for (const item of list) {
    if (!isJsonObject(item) || !isJsonObject(item.rect)) continue
    out.push({
      kind: asString(item.kind),
      text: asString(item.text),
      rect: {
        x: asNumber(item.rect.x),
        y: asNumber(item.rect.y),
        w: asNumber(item.rect.w),
        h: asNumber(item.rect.h),
      },
    })
  }
  return out
}

export function socketForActor(ctx: CopyContext, actor: string): string {
  return `/tmp/bwf-agent-${ctx.copy}-${actor}.sock`
}

async function waitForSocket(socketPath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      try {
        await inspectRpc(socketPath, "hello")
        return
      } catch {
        // booting
      }
    }
    await Bun.sleep(150)
  }
  throw new AgentError(`Desktop inspect socket did not come up: ${socketPath}`, "Check desktop.log in copy stateDir")
}

export async function openDesktopForActor(
  ctx: CopyContext,
  actor: string,
  situationRaw?: string,
): Promise<{ socket: string; pid: number; actor: string; situation: ReturnType<typeof parseSituation> }> {
  const appBin = path.join(REPO_ROOT, "packages/desktop/app")
  if (!existsSync(appBin)) {
    throw new AgentError("Desktop binary missing: packages/desktop/app", "Run: bun run agent run rebuild desktop")
  }
  const situation = parseSituation(actor, situationRaw)
  const socket = socketForActor(ctx, actor)
  const pidFile = path.join(ctx.stateDir, `desktop-${actor}.pid`)
  if (existsSync(socket)) {
    try {
      await inspectRpc(socket, "quit", { confirm: true })
      await Bun.sleep(150)
    } catch {
      // stale socket
    }
    rmSync(socket, { force: true })
  }
  if (existsSync(pidFile)) {
    const oldPid = Number(readFileSync(pidFile, "utf8").trim())
    if (oldPid > 0) {
      try {
        process.kill(oldPid, "SIGTERM")
      } catch {
        // already dead
      }
    }
    rmSync(pidFile, { force: true })
  }
  const appState = path.join(ctx.stateDir, "desktop", actor)
  ensureDir(appState)
  const logFile = path.join(ctx.stateDir, `desktop-${actor}.log`)

  const proc = Bun.spawn([appBin, "--no-window", "--one-pixel", "--inspect-socket", socket], {
    cwd: path.join(REPO_ROOT, "packages/desktop"),
    detached: true,
    stdin: "ignore",
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
    env: {
      ...process.env,
      BWF_DEV: "1",
      BWF_AUTH_URL: ctx.authUrl,
      BWF_GATEWAY_URL: ctx.gatewayUrl,
      XDG_STATE_HOME: appState,
      SSL_CERT_FILE: ctx.tlsCert,
      CURL_CA_BUNDLE: ctx.tlsCert,
      BWF_LOCALE: situation.lang,
    },
  })
  proc.unref()
  writeFileSync(pidFile, String(proc.pid))
  await waitForSocket(socket)

  await inspectRpc(socket, "window.set", {
    theme: situation.theme,
    w: situation.size.w,
    h: situation.size.h,
  }).catch(() => undefined)

  if (situation.offline) {
    await inspectRpc(socket, "sync.action", { action: "offline" }).catch(() => undefined)
  }

  // Auto sign-in for named actors when at sign-in or Welcome back gate; wait for Live sync.
  if (actor !== "signed_out" && existsSync(ctx.castPath)) {
    const world = loadCast(ctx)
    const member = world.actors[actor]
    if (member?.email) {
      const nodes = parseNodes(await inspectRpc(socket, "tree", { all: false }))
      const emailField = nodes.find((n) => n.kind === "Field" && n.text === "Email")
      const nameField = nodes.find((n) => n.kind === "Field" && n.text === "Your name")
      const sendBtn = nodes.find((n) => n.kind === "Button" && n.text.includes("Email me a code"))
      const pickerBtn = nodes.find((n) => n.kind === "Button" && n.text.includes(member.email))
      const clickNode = async (n: InspectNode) => {
        const x = n.rect.x + Math.min(n.rect.w / 2, 60)
        const y = n.rect.y + n.rect.h / 2
        await inspectRpc(socket, "input", {
          events: [
            { kind: "move", x, y },
            { kind: "down", x, y },
            { kind: "up", x, y },
          ],
        })
        await Bun.sleep(60)
      }
      const typeStr = async (s: string) => {
        await inspectRpc(socket, "input", { events: Array.from(s, (ch) => ({ kind: "text", text: ch })) })
        await Bun.sleep(60)
      }
      if (pickerBtn || (emailField && sendBtn)) {
        const authLogPath = path.join(ctx.stateDir, "auth.log")
        const logOffset = existsSync(authLogPath) ? readFileSync(authLogPath, "utf8").length : 0
        if (pickerBtn) {
          await clickNode(pickerBtn)
        } else if (emailField && sendBtn) {
          if (nameField) {
            await clickNode(nameField)
            await typeStr(member.name)
          }
          await clickNode(emailField)
          await typeStr(member.email)
          await clickNode(sendBtn)
        }

        let code = ""
        const deadline = Date.now() + 8000
        while (Date.now() < deadline && !code) {
          const fresh = existsSync(authLogPath) ? readFileSync(authLogPath, "utf8").slice(logOffset) : ""
          const mails = [...fresh.matchAll(/(\/[^\s]+\.txt)/gu)]
          const lastMail = mails.at(-1)?.[1]
          if (lastMail && existsSync(lastMail)) {
            code = readFileSync(lastMail, "utf8").match(/\b([0-9]{6})\b/)?.[1] ?? ""
          }
          if (!code) await Bun.sleep(100)
        }
        if (code) {
          await Bun.sleep(300)
          await typeStr(code)
        }
      }

      // Wait until past gate AND Live synced (unless offline)
      if (!situation.offline) {
        const syncDeadline = Date.now() + 10_000
        while (Date.now() < syncDeadline) {
          const st = await inspectRpc(socket, "sync.status")
          if (!asBoolean(st.at_gate, true) && asString(st.link) === "Live") break
          await Bun.sleep(150)
        }
      }
    }
  }

  return { socket, pid: proc.pid, actor, situation }
}

/** Auto-discover actions from MCP catalog + live scan of services/api and services/chat route files. */
export function discoverActionsFromSource(): Array<{ domain: string; name: string; source: string }> {
  const actions: Array<{ domain: string; name: string; source: string }> = []
  const seen = new Set<string>()
  const add = (domain: string, name: string, source: string) => {
    const key = `${domain}:${name}`
    if (seen.has(key)) return
    seen.add(key)
    actions.push({ domain, name, source })
  }

  const catalogPath = path.join(REPO_ROOT, "packages/core/src/mcp/catalog.ts")
  if (existsSync(catalogPath)) {
    const src = readFileSync(catalogPath, "utf8")
    let curDomain = "mcp"
    for (const line of src.split("\n")) {
      const dm = line.match(/domain:\s*"([a-z_-]+)"/)
      if (dm?.[1]) curDomain = dm[1]
      const nm = line.match(/name:\s*"([a-z0-9_]+)"/)
      if (nm?.[1] && nm[1] !== "discover_tools" && nm[1] !== "call_tool") {
        add(curDomain, nm[1], "packages/core/src/mcp/catalog.ts")
      }
    }
  }

  const routeFiles: Array<{ domain: string; rel: string }> = [
    { domain: "issues", rel: "services/chat/src/issue-routes.ts" },
    { domain: "media", rel: "services/chat/src/media-routes.ts" },
    { domain: "projects", rel: "services/chat/src/project-routes.ts" },
    { domain: "outbound", rel: "services/chat/src/outbound-routes.ts" },
    { domain: "handoff", rel: "services/chat/src/handoff-routes.ts" },
    { domain: "gateway", rel: "services/api/src/gateway.ts" },
  ]
  const routeRe = /method\s*===\s*"(GET|POST|PUT|PATCH|DELETE)"[^/\n]*"(\/[a-zA-Z0-9_/:.-]+)"/g
  for (const rf of routeFiles) {
    const full = path.join(REPO_ROOT, rf.rel)
    if (!existsSync(full)) continue
    const src = readFileSync(full, "utf8")
    for (const m of src.matchAll(routeRe)) {
      if (m[1] && m[2]) add(rf.domain, `${m[1]} ${m[2]}`, rf.rel)
    }
  }
  return actions
}

export function appendTraceEvent(ctx: CopyContext, event: JsonObject): void {
  ensureDir(ctx.stateDir)
  const clean: Record<string, string | number | boolean | null | undefined> = { ts: new Date().toISOString() }
  for (const [k, v] of Object.entries(event)) {
    if (typeof v === "string") clean[k] = scrubPii(v)
    else if (typeof v === "number" || typeof v === "boolean" || v === null) clean[k] = v
  }
  appendFileSync(path.join(ctx.stateDir, "trace.jsonl"), `${JSON.stringify(clean)}\n`)
}

export async function handleDriveCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "drive: control desktop screen, discover/run actions, search, explain, diff, stuck",
        "  screen <open|tree|click|type|key|snap|record|close> ...   drive desktop via inspect socket",
        "  matrix [--actors a,b] [--themes dark,light] [--sizes s]   multi-view screenshots",
        "  actions [domain]                                          auto-discover actions from source",
        "  act <actor> <METHOD> <path> [json]                        run HTTP action under actor token",
        "  search <actor> <query>                                    full-text search in Acme Labs",
        "  sql <actor|--pg> <SELECT ...>                             query desktop SQLite or Postgres (read-only)",
        "  explain <actor> <permission|issue> [id]                   line-by-line status/access trace",
        "  diff <before.png> <after.png> <out.png>                   side-by-side image compare",
        "  stuck [list|retry <id>]                                   inspect or retry failed jobs",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "drive")

  if (sub === "screen") {
    const action = args[1]
    const actor = args[2] ?? "owner"
    const sockIdx = args.indexOf("--socket")
    const sockArg = sockIdx >= 0 ? args[sockIdx + 1] : undefined
    const socket = sockArg ?? socketForActor(ctx, actor)

    if (!action || action === "--help") {
      console.log(
        "drive screen: open <actor> [--situation s] | tree <actor> [--all] | click <actor> <x,y> | type <actor> <text> | key <actor> <k> | snap <actor> <out.png> | close <actor>",
      )
      return
    }
    if (action === "open") {
      const sitIdx = args.indexOf("--situation")
      const sit = sitIdx >= 0 ? args[sitIdx + 1] : undefined
      const res = await openDesktopForActor(ctx, actor, sit)
      appendTraceEvent(ctx, { kind: "screen.open", actor, socket: res.socket })
      emitOutput(res, opts.json, [`opened actor=${actor} pid=${res.pid} socket=${res.socket}`])
      return
    }
    if (action === "tree") {
      const all = args.includes("--all")
      const nodes = parseNodes(await inspectRpc(socket, "tree", { all }))
      const interactive = nodes.filter(
        (n) => n.text && (all || n.kind === "Button" || n.kind === "Field" || n.kind === "Text"),
      )
      emitOutput(
        { total: nodes.length, shown: interactive.length, nodes: interactive.slice(0, all ? 200 : 30) },
        opts.json,
        [
          `nodes=${nodes.length} shown=${Math.min(interactive.length, all ? 200 : 30)} (pass --all for full)`,
          ...interactive
            .slice(0, all ? 200 : 30)
            .map((n) => `  [${n.kind}] "${n.text}" @ ${Math.round(n.rect.x)},${Math.round(n.rect.y)}`),
        ],
      )
      return
    }
    if (action === "click") {
      const target = args.slice(3).join(" ")
      if (!target) throw new AgentError("Usage: drive screen click <actor> <text|x,y>", "Pass element name or x,y")
      let x: number
      let y: number
      if (/^\d+(?:\.\d+)?,\d+(?:\.\d+)?$/.test(target)) {
        const parts = target.split(",").map(Number)
        x = parts[0] ?? 0
        y = parts[1] ?? 0
      } else {
        const nodes = parseNodes(await inspectRpc(socket, "tree", { all: false }))
        const match =
          nodes.find((n) => n.text === target && (n.kind === "Button" || n.kind === "Field")) ??
          nodes.find((n) => n.text.includes(target))
        if (!match) throw new AgentError(`Element "${target}" not found`, "Run: bun run agent drive screen tree")
        x = match.rect.x + Math.min(match.rect.w / 2, 60)
        y = match.rect.y + match.rect.h / 2
      }
      await inspectRpc(socket, "input", {
        events: [
          { kind: "move", x, y },
          { kind: "down", x, y },
          { kind: "up", x, y },
        ],
      })
      appendTraceEvent(ctx, { kind: "screen.click", actor, target, x, y })
      emitOutput({ ok: true, target, x, y }, opts.json, [`clicked "${target}" @ ${Math.round(x)},${Math.round(y)}`])
      return
    }
    if (action === "record") {
      const outMp4 = path.resolve(args[3] ?? path.join(ctx.stateDir, `rec-${actor}.mp4`))
      const stepsFile = args[4]
      const stepsText = stepsFile && existsSync(stepsFile) ? readFileSync(stepsFile, "utf8") : "wait 1.0\n"
      const proc = Bun.spawn(["bun", path.join(REPO_ROOT, "script/film.ts"), "--socket", socket, "--out", outMp4], {
        cwd: REPO_ROOT,
        stdin: new Blob([stepsText]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const code = await proc.exited
      if (code !== 0) {
        throw new AgentError(`record failed: ${await new Response(proc.stderr).text()}`, "Check desktop state")
      }
      emitOutput({ ok: true, path: outMp4 }, opts.json, [`recorded ${outMp4}`])
      return
    }
    if (action === "type") {
      const text = args.slice(3).join(" ")
      await inspectRpc(socket, "input", { events: Array.from(text, (ch) => ({ kind: "text", text: ch })) })
      emitOutput({ ok: true, chars: text.length }, opts.json, [`typed ${text.length} chars`])
      return
    }
    if (action === "key") {
      const key = args[3] ?? "enter"
      await inspectRpc(socket, "input", { events: [{ kind: "key", key }] })
      emitOutput({ ok: true, key }, opts.json, [`key ${key}`])
      return
    }
    if (action === "snap") {
      const out = path.resolve(args[3] ?? path.join(ctx.stateDir, `snap-${actor}.png`))
      await inspectRpc(socket, "snap", { path: out })
      emitOutput({ ok: true, path: out, bytes: statSync(out).size }, opts.json, [`snap ${out}`])
      return
    }
    if (action === "close") {
      await inspectRpc(socket, "quit", { confirm: true }).catch(() => undefined)
      rmSync(socket, { force: true })
      emitOutput({ ok: true, actor }, opts.json, [`closed ${actor}`])
      return
    }
    throw new AgentError(`Unknown screen action "${action}"`, "Run: bun run agent drive screen --help")
  }

  if (sub === "matrix") {
    const aIdx = args.indexOf("--actors")
    const tIdx = args.indexOf("--themes")
    const sIdx = args.indexOf("--sizes")
    const lIdx = args.indexOf("--langs")
    const actors = ((aIdx >= 0 ? args[aIdx + 1] : undefined) ?? "owner,signed_out").split(",")
    const themes = ((tIdx >= 0 ? args[tIdx + 1] : undefined) ?? "dark,light").split(",")
    const sizes = ((sIdx >= 0 ? args[sIdx + 1] : undefined) ?? "default").split(",")
    const langs = ((lIdx >= 0 ? args[lIdx + 1] : undefined) ?? "en").split(",")
    const outDir = path.join(ctx.stateDir, "matrix")
    ensureDir(outDir)
    const shots: Array<{ actor: string; theme: string; size: string; lang: string; path: string }> = []
    for (const actor of actors) {
      for (const theme of themes) {
        for (const size of sizes) {
          for (const lang of langs) {
            const opened = await openDesktopForActor(ctx, actor, `theme=${theme},size=${size},lang=${lang}`)
            const out = path.join(outDir, `${actor}-${theme}-${size}-${lang}.png`)
            await inspectRpc(opened.socket, "snap", { path: out })
            await inspectRpc(opened.socket, "quit", { confirm: true }).catch(() => undefined)
            shots.push({ actor, theme, size, lang, path: out })
          }
        }
      }
    }
    emitOutput(
      shots,
      opts.json,
      shots.map((s) => `${s.actor.padEnd(11)} ${s.theme.padEnd(6)} ${s.size.padEnd(8)} ${s.lang.padEnd(4)} ${s.path}`),
    )
    return
  }

  if (sub === "actions") {
    const all = discoverActionsFromSource()
    const domain = args[1]
    if (!domain) {
      const counts = new Map<string, number>()
      for (const a of all) counts.set(a.domain, (counts.get(a.domain) ?? 0) + 1)
      const summary = [...counts.entries()].map(([d, n]) => ({ domain: d, count: n }))
      emitOutput(summary, opts.json, [
        "domains (pass a domain to list actions):",
        ...summary.map((s) => `  ${s.domain.padEnd(12)} ${s.count} actions`),
      ])
      return
    }
    const filtered = all.filter((a) => a.domain === domain)
    emitOutput(
      filtered,
      opts.json,
      filtered.map((a) => `  ${a.name.padEnd(42)} (${a.source})`),
    )
    return
  }

  if (sub === "act") {
    const actor = args[1]
    const method = args[2]
    const reqPath = args[3]
    const rawBody = args[4]
    if (!actor || !method || !reqPath) {
      throw new AgentError(
        "Usage: drive act <actor> <METHOD> <path> [json]",
        "Example: drive act owner GET /api/tenants",
      )
    }
    const world = loadCast(ctx)
    const m = getActor(world, actor)
    const expanded = reqPath
      .replace(":acme", world.acmeTenantId)
      .replace(":beta", world.betaTenantId)
      .replace(":general", world.generalChannelId)
      .replace(":project", world.projectId)
      .replace(":issue", world.issueId)
    const traceId = `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const body = rawBody ? parseJson(rawBody) : undefined
    const res = await apiCall(ctx, m.token, method.toUpperCase(), expanded, body, traceId)
    appendTraceEvent(ctx, {
      traceId,
      kind: "http.act",
      actor,
      method: method.toUpperCase(),
      path: expanded,
      status: res.status,
      ok: res.ok,
    })
    emitOutput(
      { traceId, actor, method: method.toUpperCase(), path: expanded, status: res.status, ok: res.ok, body: res.json },
      opts.json,
      [`trace=${traceId} ${res.status} ${method.toUpperCase()} ${expanded}`, res.text.slice(0, 300)],
    )
    return
  }

  if (sub === "search") {
    const actor = args[1] ?? "owner"
    const q = args.slice(2).join(" ")
    if (!q) throw new AgentError("Missing search words", "Usage: drive search <actor> <words>")
    const world = loadCast(ctx)
    const m = getActor(world, actor)
    const res = await apiCall(ctx, m.token, "GET", `/t/${world.acmeTenantId}/social/search?q=${encodeURIComponent(q)}`)
    emitOutput({ status: res.status, results: res.json }, opts.json, [`status=${res.status} ${res.text.slice(0, 300)}`])
    return
  }

  if (sub === "sql") {
    if (args[1] === "--pg") {
      const query = args.slice(2).join(" ").trim()
      if (!query)
        throw new AgentError("Missing Postgres SQL", 'Usage: drive sql --pg "SELECT tablename FROM pg_tables LIMIT 5"')
      if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(query) || query.includes(";")) {
        throw new AgentError(
          "drive sql --pg allows single read-only SELECT/WITH/EXPLAIN queries only",
          "Remove DDL/DML or semicolons",
        )
      }
      const sql = new Bun.SQL(`postgres://bwf:local@127.0.0.1:${ctx.ports.pg}/postgres`)
      try {
        const rows: unknown = await sql.unsafe(query)
        emitOutput({ ok: true, rows }, opts.json)
      } finally {
        await sql.close().catch(() => undefined)
      }
      return
    }
    const actor = args[1] ?? "owner"
    const sql = args.slice(2).join(" ")
    if (!sql) throw new AgentError("Missing SQL query", 'Usage: drive sql <actor|--pg> "SELECT ..."')
    const res = await inspectRpc(socketForActor(ctx, actor), "sync.sql", { sql })
    emitOutput(res, opts.json)
    return
  }

  if (sub === "explain") {
    const actor = args[1] ?? ""
    const kind = args[2]
    const targetId = args[3]
    const world = loadCast(ctx)
    const m = getActor(world, actor)
    if (kind === "permission") {
      // Read-only live server RBAC explanation (reads real /api/tenants membership + /channels)
      const tenantsRes = await apiCall(ctx, m.token, "GET", "/api/tenants")
      let serverRole = "none"
      if (tenantsRes.ok && isJsonArray(tenantsRes.json)) {
        for (const t of tenantsRes.json) {
          if (isJsonObject(t) && asString(t.id) === world.acmeTenantId) {
            serverRole = asString(t.role, "unknown")
          }
        }
      }
      const readRes = await apiCall(ctx, m.token, "GET", `/api/tenants/${world.acmeTenantId}/channels`)
      const canWrite = serverRole === "owner" || serverRole === "admin" || serverRole === "member"
      const canManageChannels = serverRole === "owner" || serverRole === "admin"
      const steps = [
        `1. actor=${actor} userId=${m.userId || "none"}`,
        `2. live GET /api/tenants -> HTTP ${tenantsRes.status}, Acme Labs serverRole=${serverRole}`,
        `3. live GET channels -> HTTP ${readRes.status} (${readRes.ok ? "allowed" : "denied"})`,
        `4. effective RBAC: channel.write=${canWrite && readRes.ok}, channel.manage=${canManageChannels && readRes.ok}`,
      ]
      emitOutput({ actor, serverRole, readOnly: true, steps }, opts.json, steps)
      return
    }
    const id = targetId || world.issueId
    const res = await apiCall(ctx, m.token, "GET", `/t/${world.acmeTenantId}/social/issues/${id}`)
    const raw = isJsonObject(res.json) ? res.json : {}
    const issue = isJsonObject(raw.issue) ? raw.issue : raw
    const lines = [
      `1. issue=${id} fetched_by=${actor} status=${res.status}`,
      `2. title=${asString(issue.title, "-")} state=${asString(issue.status, "-")} version=${asNumber(issue.version, 0)}`,
      `3. project=${asString(issue.projectID, "-")} priority=${asNumber(issue.priority, 0)}`,
    ]
    emitOutput({ id, status: res.status, issue, lines }, opts.json, lines)
    return
  }

  if (sub === "diff") {
    const before = args[1]
    const after = args[2]
    const out = args[3]
    if (!before || !after || !out) {
      throw new AgentError("Usage: drive diff <before.png> <after.png> <out.png>", "Provide two PNGs and output path")
    }
    const proc = Bun.spawnSync(
      ["ffmpeg", "-loglevel", "error", "-y", "-i", before, "-i", after, "-filter_complex", "hstack=inputs=2", out],
      { stdout: "pipe", stderr: "pipe" },
    )
    if (proc.exitCode !== 0) {
      throw new AgentError(`ffmpeg diff failed: ${proc.stderr.toString()}`, "Check input PNG paths and dimensions")
    }
    const aBytes = readFileSync(before)
    const bBytes = readFileSync(after)
    const identical = aBytes.equals(bBytes)
    emitOutput({ out, identical, beforeBytes: aBytes.length, afterBytes: bBytes.length }, opts.json, [
      `diff=${out} identical=${identical}`,
    ])
    return
  }

  if (sub === "stuck") {
    const action = args[1] ?? "list"
    if (action === "retry") {
      const id = args[2]
      if (!id) throw new AgentError("Missing job id", "Run: bun run agent drive stuck list")
      const res = await fetch(`${ctx.mockUrl}/_mock/stuck`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      })
      const data = parseJsonObject(await res.text())
      emitOutput(data, opts.json, [`retried ${id}: ${JSON.stringify(data)}`])
      return
    }
    const res = await fetch(`${ctx.mockUrl}/_mock/stuck`)
    const data = parseJsonObject(await res.text())
    const jobs = isJsonArray(data.jobs) ? data.jobs : []
    const lines: string[] = []
    for (const item of jobs) {
      if (!isJsonObject(item)) continue
      lines.push(
        `${asString(item.id)}  ${asString(item.kind)}  status=${asString(item.status)}  attempts=${asNumber(item.attempts)}  err=${asString(item.error, "-")}`,
      )
    }
    emitOutput(data, opts.json, lines.length === 0 ? ["no stuck jobs"] : lines)
    return
  }

  throw new AgentError(`Unknown drive subcommand "${sub}"`, "Run: bun run agent drive")
}
