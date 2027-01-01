import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { seedCast } from "./cast.ts"
import {
  AGENT_ROOT,
  AgentError,
  assertToolAllowed,
  emitOutput,
  ensureDir,
  getCopyContext,
  REPO_ROOT,
} from "./config.ts"
import type { CopyContext, CopyPorts } from "./config.ts"
import { asNumber, asString, isJsonObject, parseJsonObject } from "./json.ts"

interface RunManifest {
  readonly copy: string
  readonly env: string
  readonly startedAt: string
  readonly daemonPid: number
  readonly mockPid: number
  readonly ports: CopyPorts
  readonly authUrl: string
  readonly gatewayUrl: string
  readonly mockUrl: string
}

interface CopyStatus {
  readonly copy: string
  readonly running: boolean
  readonly daemonPid?: number
  readonly mockPid?: number
  readonly auth?: string
  readonly gateway?: string
  readonly mock?: string
  readonly seeded?: boolean
  readonly offline?: boolean
  readonly next?: string
}

function readManifest(filePath: string, fallbackPorts: CopyPorts): RunManifest {
  const raw = parseJsonObject(readFileSync(filePath, "utf8"))
  const p = isJsonObject(raw.ports) ? raw.ports : {}
  return {
    copy: asString(raw.copy),
    env: asString(raw.env),
    startedAt: asString(raw.startedAt),
    daemonPid: asNumber(raw.daemonPid),
    mockPid: asNumber(raw.mockPid),
    ports: {
      slot: asNumber(p.slot, fallbackPorts.slot),
      pg: asNumber(p.pg, fallbackPorts.pg),
      auth: asNumber(p.auth, fallbackPorts.auth),
      users: asNumber(p.users, fallbackPorts.users),
      chat: asNumber(p.chat, fallbackPorts.chat),
      ai: asNumber(p.ai, fallbackPorts.ai),
      runner: asNumber(p.runner, fallbackPorts.runner),
      gateway: asNumber(p.gateway, fallbackPorts.gateway),
      mock: asNumber(p.mock, fallbackPorts.mock),
      voiceSignal: asNumber(p.voiceSignal, fallbackPorts.voiceSignal),
      voiceAudio: asNumber(p.voiceAudio, fallbackPorts.voiceAudio),
      voiceAdmin: asNumber(p.voiceAdmin, fallbackPorts.voiceAdmin),
    },
    authUrl: asString(raw.authUrl),
    gatewayUrl: asString(raw.gatewayUrl),
    mockUrl: asString(raw.mockUrl),
  }
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function checkHttp(url: string, timeoutMs = 2000): Promise<boolean> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.status > 0
  } catch {
    return false
  }
}

async function waitForUrls(
  targets: ReadonlyArray<{ name: string; url: string; logFile: string }>,
  daemonPid: number,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const pending = new Map(targets.map((t) => [t.name, t]))
  while (pending.size > 0 && Date.now() < deadline) {
    if (!isPidAlive(daemonPid)) {
      const first = [...pending.values()][0]
      const logFile = first ? first.logFile : ""
      const stackLog = logFile ? path.join(path.dirname(logFile), "stack.log") : ""
      const logToRead = stackLog && existsSync(stackLog) && readFileSync(stackLog, "utf8").trim() ? stackLog : logFile
      const tail =
        logToRead && existsSync(logToRead) ? readFileSync(logToRead, "utf8").split("\n").slice(-12).join("\n") : ""
      throw new AgentError(
        `Stack daemon exited early while waiting for ${first?.name ?? "service"}\n${tail}`,
        `Inspect ${logToRead}`,
      )
    }
    await Promise.all(
      [...pending.entries()].map(async ([name, target]) => {
        if (await checkHttp(target.url, 1500)) pending.delete(name)
      }),
    )
    if (pending.size > 0) await Bun.sleep(250)
  }
  if (pending.size > 0) {
    const missing = [...pending.values()].map((t) => t.name).join(", ")
    const first = [...pending.values()][0]
    const logFile = first ? first.logFile : ""
    const tail = logFile && existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").slice(-10).join("\n") : ""
    throw new AgentError(`Timed out waiting for: ${missing}\n${tail}`, `Check logs in ${path.dirname(logFile)}`)
  }
}

export async function startCopy(
  ctx: CopyContext,
  opts: { seed?: boolean; voice?: boolean } = {},
): Promise<{ alreadyRunning: boolean; manifest: RunManifest; seeded: boolean }> {
  assertToolAllowed(ctx.env, "run")
  ensureDir(ctx.stateDir)

  if (
    !existsSync(path.join(REPO_ROOT, "node_modules")) ||
    !existsSync(path.join(REPO_ROOT, "packages/db/node_modules"))
  ) {
    const inst = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    })
    if (inst.exitCode !== 0) {
      throw new AgentError(
        `bun install failed:\n${inst.stderr.toString().slice(0, 400)}`,
        "Fix lockfile or network and retry",
      )
    }
  }

  if (existsSync(ctx.manifestPath)) {
    const existing = readManifest(ctx.manifestPath, ctx.ports)
    const alive = isPidAlive(existing.daemonPid) && isPidAlive(existing.mockPid)
    if (alive && (await checkHttp(ctx.gatewayUrl)) && (await checkHttp(`${ctx.mockUrl}/_mock/health`))) {
      let seeded = existsSync(ctx.castPath)
      if (opts.seed !== false && !seeded) {
        await seedCast(ctx)
        seeded = true
      }
      return { alreadyRunning: true, manifest: existing, seeded }
    }
    await stopCopy(ctx)
  }

  const mockLog = path.join(ctx.stateDir, "mock.log")
  const mockProc = Bun.spawn(["bun", path.join(REPO_ROOT, "script/agent/mock-server.ts")], {
    cwd: REPO_ROOT,
    detached: true,
    stdin: "ignore",
    stdout: Bun.file(mockLog),
    stderr: Bun.file(mockLog),
    env: {
      ...process.env,
      BWF_MOCK_PORT: String(ctx.ports.mock),
      BWF_STATE_DIR: ctx.stateDir,
      BWF_GATEWAY_URL: ctx.gatewayUrl,
    },
  })
  mockProc.unref()

  const stackLog = path.join(ctx.stateDir, "stack.log")
  const daemonProc = Bun.spawn(["bash", path.join(REPO_ROOT, "script/dev-backend.sh")], {
    cwd: REPO_ROOT,
    detached: true,
    stdin: "ignore",
    stdout: Bun.file(stackLog),
    stderr: Bun.file(stackLog),
    env: {
      ...process.env,
      BWF_STATE_DIR: ctx.stateDir,
      BWF_PG_PORT: String(ctx.ports.pg),
      BWF_AUTH_PORT: String(ctx.ports.auth),
      BWF_USERS_PORT: String(ctx.ports.users),
      BWF_CHAT_PORT: String(ctx.ports.chat),
      BWF_AI_PORT: String(ctx.ports.ai),
      BWF_RUNNER_PORT: String(ctx.ports.runner),
      BWF_GATEWAY_PORT: String(ctx.ports.gateway),
      BWF_VOICE_SIGNAL_PORT: String(ctx.ports.voiceSignal),
      BWF_VOICE_AUDIO_PORT: String(ctx.ports.voiceAudio),
      BWF_VOICE_ADMIN_PORT: String(ctx.ports.voiceAdmin),
      BWF_ENABLE_VOICE: opts.voice ? "1" : "0",
      BWF_OFFLINE: "1",
      BWF_BYPASS_LOCK: "1",
      TRIAGE_API_BASE_URL: ctx.mockUrl,
      TRIAGE_API_KEY: "agent-mock-triage-key",
      TRIAGE_MODEL: "mock-triage",
      STT_API_BASE_URL: ctx.mockUrl,
      STT_API_KEY: "agent-mock-stt-key",
      STT_MODEL: "mock-stt",
      LINEAR_API_URL: `${ctx.mockUrl}/graphql`,
      BRAID_URL: `${ctx.mockUrl}/braid`,
      BRAID_KEY: "agent-mock-braid-key",
      GITHUB_APP_WEBHOOK_SECRET: "agent-mock-webhook-secret",
      SECRET_MASTER_KEY: "agent-local-dev-master-key-000000000000",
    },
  })
  daemonProc.unref()

  const manifest: RunManifest = {
    copy: ctx.copy,
    env: ctx.env,
    startedAt: new Date().toISOString(),
    daemonPid: daemonProc.pid,
    mockPid: mockProc.pid,
    ports: ctx.ports,
    authUrl: ctx.authUrl,
    gatewayUrl: ctx.gatewayUrl,
    mockUrl: ctx.mockUrl,
  }
  // Write manifest immediately so failures during boot still clean up via stopCopy.
  writeFileSync(ctx.manifestPath, JSON.stringify(manifest, null, 2))

  try {
    await waitForUrls(
      [
        { name: "mock", url: `${ctx.mockUrl}/_mock/health`, logFile: mockLog },
        { name: "auth", url: `${ctx.authUrl}/.well-known/jwks.json`, logFile: path.join(ctx.stateDir, "auth.log") },
        { name: "users", url: `http://localhost:${ctx.ports.users}/`, logFile: path.join(ctx.stateDir, "users.log") },
        { name: "chat", url: `http://localhost:${ctx.ports.chat}/`, logFile: path.join(ctx.stateDir, "chat.log") },
        { name: "ai", url: `http://localhost:${ctx.ports.ai}/`, logFile: path.join(ctx.stateDir, "ai.log") },
        { name: "api", url: `${ctx.gatewayUrl}/`, logFile: path.join(ctx.stateDir, "api.log") },
      ],
      daemonProc.pid,
    )
  } catch (err) {
    await stopCopy(ctx).catch(() => undefined)
    throw err
  }

  let seeded = false
  if (opts.seed !== false) {
    await seedCast(ctx)
    seeded = true
  }
  return { alreadyRunning: false, manifest, seeded }
}

export async function stopCopy(ctx: CopyContext): Promise<{ stopped: boolean }> {
  await fetch(`${ctx.mockUrl}/_mock/clock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "reset" }),
    signal: AbortSignal.timeout(1000),
  }).catch(() => undefined)

  if (!existsSync(ctx.manifestPath)) return { stopped: false }
  const manifest = readManifest(ctx.manifestPath, ctx.ports)

  const killGroup = (pid: number) => {
    if (!pid) return
    try {
      process.kill(-pid, "SIGTERM")
    } catch {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        // already dead
      }
    }
  }
  killGroup(manifest.daemonPid)
  killGroup(manifest.mockPid)

  // Clean up any desktop processes and sockets belonging to this copy
  if (existsSync(ctx.stateDir)) {
    for (const file of readdirSync(ctx.stateDir)) {
      if (!file.startsWith("desktop-") || !file.endsWith(".pid")) continue
      const full = path.join(ctx.stateDir, file)
      const dpid = Number(readFileSync(full, "utf8").trim())
      if (dpid > 0) killGroup(dpid)
      rmSync(full, { force: true })
    }
  }
  const sockPrefix = `bwf-agent-${ctx.copy}-`
  try {
    for (const f of readdirSync("/tmp")) {
      if (f.startsWith(sockPrefix) && f.endsWith(".sock")) rmSync(path.join("/tmp", f), { force: true })
    }
  } catch {
    // ignore /tmp scan errors
  }

  // Wait briefly for stack-daemon EXIT trap before cleaning pgDir fallback
  await Bun.sleep(200)
  const pgDataFile = path.join(ctx.stateDir, "pg.data")
  if (existsSync(pgDataFile)) {
    const pgDir = readFileSync(pgDataFile, "utf8").trim()
    if (pgDir.startsWith("/tmp/bwf-pg.") && existsSync(pgDir)) rmSync(pgDir, { recursive: true, force: true })
    rmSync(pgDataFile, { force: true })
  }
  rmSync(ctx.manifestPath, { force: true })
  return { stopped: true }
}

export async function statusCopy(ctx: CopyContext): Promise<CopyStatus> {
  if (!existsSync(ctx.manifestPath)) {
    return { copy: ctx.copy, running: false, next: `bun run agent run start --copy ${ctx.copy}` }
  }
  const m = readManifest(ctx.manifestPath, ctx.ports)
  const [authOk, apiOk, mockOk] = await Promise.all([
    checkHttp(`${ctx.authUrl}/.well-known/jwks.json`),
    checkHttp(ctx.gatewayUrl),
    checkHttp(`${ctx.mockUrl}/_mock/health`),
  ])
  return {
    copy: ctx.copy,
    running: authOk && apiOk && mockOk,
    daemonPid: m.daemonPid,
    mockPid: m.mockPid,
    auth: authOk ? ctx.authUrl : "down",
    gateway: apiOk ? ctx.gatewayUrl : "down",
    mock: mockOk ? ctx.mockUrl : "down",
    seeded: existsSync(ctx.castPath),
    offline: ctx.policy.offline,
  }
}

export async function handleRunCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "run: start, inspect, rebuild, stop isolated local copies",
        "  start [--no-seed] [--voice]   start copy offline + seed cast",
        "  status                        check copy health and ports",
        "  rebuild [desktop|backend]     rebuild target and wait until ready",
        "  stop [--all]                  stop copy (or all copies) and reset clock",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "run")

  if (sub === "start") {
    const noSeed = args.includes("--no-seed")
    const voice = args.includes("--voice")
    const res = await startCopy(ctx, { seed: !noSeed, voice })
    emitOutput(res, opts.json, [
      `${res.alreadyRunning ? "already running" : "started"} copy=${ctx.copy} gateway=${ctx.gatewayUrl} auth=${ctx.authUrl} mock=${ctx.mockUrl} seeded=${res.seeded} offline=true`,
    ])
    return
  }

  if (sub === "status") {
    const st = await statusCopy(ctx)
    emitOutput(st, opts.json, [
      `copy=${ctx.copy} running=${st.running} gateway=${st.gateway ?? "-"} mock=${st.mock ?? "-"} seeded=${st.seeded ?? false}`,
    ])
    return
  }

  if (sub === "rebuild") {
    const target = args[1] ?? "desktop"
    if (target === "desktop" || target === "all") {
      const t0 = performance.now()
      const proc = Bun.spawnSync(["blood", "build", "desktop.main", "--dev", "-o", "app"], {
        cwd: path.join(REPO_ROOT, "packages/desktop"),
        stdout: "pipe",
        stderr: "pipe",
      })
      if (proc.exitCode !== 0) {
        throw new AgentError(
          `desktop build failed:\n${proc.stderr.toString().slice(0, 600)}`,
          "Fix Blood compile error in packages/desktop and re-run rebuild",
        )
      }
      const ms = Math.round(performance.now() - t0)
      if (target === "desktop") {
        emitOutput({ target: "desktop", ok: true, ms }, opts.json, [`rebuilt desktop (${ms}ms)`])
        return
      }
    }
    if (target === "backend" || target === "all") {
      await stopCopy(ctx)
      const res = await startCopy(ctx, { seed: true })
      emitOutput({ target, ok: true, manifest: res.manifest }, opts.json, [`rebuilt backend copy=${ctx.copy}`])
      return
    }
    throw new AgentError(`Unknown rebuild target "${target}"`, "Use desktop, backend, or all")
  }

  if (sub === "stop") {
    if (args.includes("--all") && existsSync(AGENT_ROOT)) {
      const stopped: string[] = []
      for (const entry of readdirSync(AGENT_ROOT)) {
        if (
          entry === "recordings" ||
          entry === "fixtures" ||
          entry.startsWith(".") ||
          !/^[a-zA-Z0-9_-]{1,32}$/.test(entry)
        ) {
          continue
        }
        const c = getCopyContext(entry, opts.env)
        if ((await stopCopy(c)).stopped) stopped.push(entry)
      }
      emitOutput({ stopped }, opts.json, [`stopped: ${stopped.join(", ") || "none"}`])
      return
    }
    const res = await stopCopy(ctx)
    emitOutput({ copy: ctx.copy, ...res }, opts.json, [
      res.stopped ? `stopped copy=${ctx.copy}` : `copy=${ctx.copy} not running`,
    ])
    return
  }

  throw new AgentError(`Unknown run subcommand "${sub}"`, "Run: bun run agent run")
}
