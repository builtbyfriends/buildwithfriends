#!/usr/bin/env bun
import { appendFile, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { User } from "../../packages/schema/src/user.ts"
import { runBreakers } from "./breakers.ts"
import { connectDevBackend } from "./dev-backend.ts"
import type { DevBackendHandle } from "./dev-backend.ts"
import { spawnFixChatsForReport } from "./dispatch.ts"
import { startChaosProxy } from "./proxy.ts"
import { runReplay, shrinkReplay } from "./replay.ts"
import { startChaosStack } from "./stack.ts"
import type { ChaosActor, ChaosStackHandle } from "./stack.ts"
import { runTier1 } from "./tier1.ts"
import {
  launchDesktopSession,
  runTier2,
  signInDesktop,
  waitForCanaryInDesktop,
  waitForDesktopConnected,
} from "./tier2.ts"
import type { DesktopSessionHandle } from "./tier2.ts"
import { runTier3 } from "./tier3.ts"
import type {
  ChaosConfig,
  ChaosFinding,
  ChaosMode,
  ChaosReport,
  ChaosTier,
  ReplayEvent,
  ReplayStats,
  ShrinkStats,
  Tier1Stats,
  Tier2Stats,
  Tier3Stats,
} from "./types.ts"

const USAGE = `BWF Exhaustive 3-Tier Chaos QA Suite — slams backend + signed-in native desktop clients with seeded adversarial chaos.

Usage:
  bun run chaos [options]
  bun script/chaos/run.ts [options]

Options:
  --seed <int>                  Deterministic PRNG seed (default: random)
  --tiers <1,2,3>               Comma-separated tiers to run (default: 1,2,3)
  --mode <integrated|dev-backend|live>
                                integrated = in-process real gateway+DOs (default)
                                dev-backend = auto-auth against running script/dev-backend.sh (Postgres+Workers+Voice)
                                live = external gateway with explicit --gateway-url/--token/--tenant-id
  --bots <n>                    Number of Tier 1 protocol chaos bots (default: 8)
  --desktops <n>                Number of concurrent Tier 2 offscreen desktop apps (default: 1)
  --duration <sec>              Duration in seconds for Tier 1 & Tier 2 soak (default: 20)
  --fault-rate <0..1>           Proxy fault injection probability (default: 0.15)
  --convergence-interval <sec>  Seconds between convergence/metamorphic/idempotency checks (default: 6)
  --gateway-url <url>           Target gateway URL (required in --mode live)
  --auth-url <url>              Target auth URL (optional in --mode live)
  --token <jwt>                 Bearer token (required in --mode live)
  --tenant-id <id>              Target tenant ID (required in --mode live)
  --desktop-bin <path>          Path to native desktop binary (default: packages/desktop/app)
  --out <dir>                   Output directory for report.json, replay.jsonl, frames, and mp4
  --film                        Encode dark-mode MP4 video of primary Tier 2 desktop chaos
  --gremlin-steps <n>           Steps per Tier 3 adversarial persona (default: 6)
  --llm <provider>              gemini | anthropic | openai | heuristic (default: auto-detect)
  --llm-endpoint <url>          Custom/loopback LLM endpoint for Tier 3 multimodal calls
  --replay <replay.jsonl>       Deterministically re-drive recorded actions from a prior replay.jsonl
  -h, --help                    Show this help`

function parseTiers(raw: string): ReadonlyArray<ChaosTier> {
  const parts = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n): n is ChaosTier => n === 1 || n === 2 || n === 3)
  if (parts.length === 0) return [1, 2, 3]
  return [...new Set(parts)].sort((a, b) => a - b)
}

function parseMode(raw?: string): ChaosMode {
  if (raw === "live" || raw === "dev-backend") return raw
  return "integrated"
}

async function sendCanaryMessage(
  proxyUrl: string,
  tenantID: string,
  channelID: string,
  token: string,
  body: string,
): Promise<void> {
  const wsBase = proxyUrl.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:")
  const ws = new WebSocket(
    `${wsBase}/t/${encodeURIComponent(tenantID)}/social/ws?auth_token=${encodeURIComponent(token)}`,
  )
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 4_000)
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "chat.send", channelID, body, clientMessageID: `canary_${Date.now()}` }))
      setTimeout(() => {
        clearTimeout(timer)
        ws.close(1000, "canary-sent")
        resolve()
      }, 200)
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function isChaosReport(value: unknown): value is ChaosReport {
  return (
    typeof value === "object" &&
    value !== null &&
    "runId" in value &&
    typeof value.runId === "string" &&
    "replayLogPath" in value &&
    typeof value.replayLogPath === "string" &&
    "findings" in value &&
    Array.isArray(value.findings)
  )
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      seed: { type: "string" },
      tiers: { type: "string", default: "1,2,3" },
      mode: { type: "string", default: "integrated" },
      bots: { type: "string", default: "8" },
      desktops: { type: "string", default: "1" },
      duration: { type: "string", default: "20" },
      "fault-rate": { type: "string", default: "0.15" },
      "convergence-interval": { type: "string", default: "6" },
      "gateway-url": { type: "string" },
      "auth-url": { type: "string" },
      token: { type: "string" },
      "tenant-id": { type: "string" },
      "desktop-bin": { type: "string" },
      out: { type: "string" },
      film: { type: "boolean", default: false },
      "gremlin-steps": { type: "string", default: "6" },
      llm: { type: "string" },
      "llm-endpoint": { type: "string" },
      replay: { type: "string" },
      shrink: { type: "string" },
      "spawn-fixes": { type: "boolean", default: false },
      "dispatch-from": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }

  if (values["dispatch-from"]) {
    const rawExisting: unknown = await Bun.file(path.resolve(values["dispatch-from"])).json()
    if (!isChaosReport(rawExisting)) {
      throw new Error(`Invalid ChaosReport JSON at ${values["dispatch-from"]}`)
    }
    const chats = await spawnFixChatsForReport(rawExisting)
    console.log(`Spawned ${chats.length} fix conversation(s):`)
    for (const c of chats) {
      console.log(`- [${c.conversationId}] ${c.title} (${c.findingCount} finding(s))`)
    }
    process.exit(0)
  }

  const runId = `chaos_${Date.now().toString(36)}`
  const seed = values.seed ? Number(values.seed) >>> 0 : (Date.now() ^ (process.pid << 16)) >>> 0
  const mode = parseMode(values.mode)
  const outDir = path.resolve(values.out ?? path.join(tmpdir(), "bwf-chaos", runId))
  await mkdir(outDir, { recursive: true })

  const config: ChaosConfig = {
    seed,
    tiers: parseTiers(values.tiers ?? "1,2,3"),
    mode,
    bots: Math.max(1, Number(values.bots ?? "8")),
    desktops: Math.max(1, Math.min(4, Number(values.desktops ?? "1"))),
    durationSec: Math.max(2, Number(values.duration ?? "20")),
    faultRate: Math.min(0.95, Math.max(0, Number(values["fault-rate"] ?? "0.15"))),
    convergenceIntervalSec: Math.max(3, Number(values["convergence-interval"] ?? "6")),
    gatewayUrl: values["gateway-url"],
    authUrl: values["auth-url"],
    token: values.token,
    tenantID: values["tenant-id"],
    desktopBin: values["desktop-bin"],
    outDir,
    film: Boolean(values.film),
    gremlinSteps: Math.max(1, Number(values["gremlin-steps"] ?? "6")),
    llmProvider: parseLlmProvider(values.llm),
    llmEndpoint: values["llm-endpoint"],
    replayPath: values.replay ? path.resolve(values.replay) : undefined,
    shrinkPath: values.shrink ? path.resolve(values.shrink) : undefined,
  }

  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const replayLogPath = path.join(outDir, "replay.jsonl")
  const findings: Array<ChaosFinding> = []
  let eventSeq = 0

  const logEvent = (event: Omit<ReplayEvent, "seq" | "ts">) => {
    eventSeq += 1
    const full: ReplayEvent = { seq: eventSeq, ts: Date.now() - startedMs, ...event }
    void appendFile(replayLogPath, `${JSON.stringify(full)}\n`)
  }

  const addFinding = (finding: ChaosFinding) => {
    findings.push(finding)
    console.error(
      `[FINDING][T${finding.tier}][${finding.severity.toUpperCase()}][${finding.category}] ${finding.message}`,
    )
  }

  console.log(
    `[chaos] run=${runId} seed=${config.seed} mode=${config.mode} tiers=${config.tiers.join(",")} bots=${config.bots} desktops=${config.desktops} duration=${config.durationSec}s faultRate=${config.faultRate}${config.replayPath ? ` replay=${config.replayPath}` : ""}`,
  )
  console.log(`[chaos] output=${outDir}`)

  let stack: ChaosStackHandle | undefined
  let devBackend: DevBackendHandle | undefined
  let upstreamUrl = config.gatewayUrl ?? ""
  let authUrl = config.authUrl
  let caCertPath: string | undefined
  let tenantID = config.tenantID ?? ""
  let tenantName = "Chaos Arena"
  let channelIDs: ReadonlyArray<string> = []
  let projectIDs: ReadonlyArray<string> = []
  let owner: ChaosActor | undefined
  let viewer: ChaosActor | undefined
  let outsider: ChaosActor | undefined
  let desktopActor: ChaosActor | undefined
  let tier1Bots: ReadonlyArray<ChaosActor> = []

  if (config.mode === "integrated") {
    stack = await startChaosStack(config.bots, path.join(outDir, "stack-db"))
    upstreamUrl = stack.gatewayUrl
    authUrl = stack.authUrl
    tenantID = stack.tenantID
    tenantName = stack.tenantName
    channelIDs = stack.channelIDs
    projectIDs = stack.projectIDs
    owner = stack.owner
    viewer = stack.viewer
    outsider = stack.outsider
    desktopActor = stack.desktopActor
    tier1Bots = stack.bots
    console.log(
      `[chaos] integrated backend ready at ${upstreamUrl} auth=${authUrl} tenant=${tenantID} channels=${channelIDs.length}`,
    )
  }

  if (config.mode === "dev-backend") {
    devBackend = await connectDevBackend(config.bots)
    upstreamUrl = devBackend.gatewayUrl
    authUrl = devBackend.authUrl
    caCertPath = devBackend.caCertPath
    tenantID = devBackend.tenantID
    tenantName = devBackend.tenantName
    channelIDs = devBackend.channelIDs
    projectIDs = devBackend.projectIDs
    owner = devBackend.owner
    viewer = devBackend.viewer
    outsider = devBackend.outsider
    desktopActor = devBackend.desktopActor
    tier1Bots = devBackend.bots
    console.log(
      `[chaos] connected to dev-backend at ${upstreamUrl} auth=${authUrl} tenant=${tenantID} channels=${channelIDs.length}`,
    )
  }

  if (config.mode === "live") {
    if (!upstreamUrl || !config.token || !tenantID) {
      throw new Error("--mode live requires --gateway-url, --token, and --tenant-id")
    }
    const chRes = await fetch(
      `${upstreamUrl.replace(/\/+$/u, "")}/api/tenants/${encodeURIComponent(tenantID)}/channels`,
      {
        headers: { authorization: `Bearer ${config.token}` },
      },
    )
    if (!chRes.ok) throw new Error(`Failed to fetch channels from live gateway (${chRes.status})`)
    const rawList: unknown = await chRes.json()
    const list: Array<string> = []
    if (isUnknownArray(rawList)) {
      for (const item of rawList) {
        if (typeof item === "object" && item !== null && "id" in item && typeof item.id === "string") {
          list.push(item.id)
        }
      }
    }
    channelIDs = list
    tier1Bots = Array.from({ length: config.bots }, (_, i) => ({
      userID: User.ID.make(`usr_live${i}`),
      email: `live${i}@chaos.example`,
      name: `LiveBot ${i}`,
      token: config.token ?? "",
    }))
  }

  // Start proxy over HTTPS (localhost) so native Blood desktop live WebSockets connect cleanly
  const proxy = await startChaosProxy({
    upstreamUrl,
    seed: config.seed,
    faultRate: 0,
    tlsDir: path.join(outDir, "proxy-tls"),
    onFault(fault, target) {
      logEvent({ tier: 1, actor: "proxy", action: "fault.inject", fault, payload: { target } })
    },
  })
  const desktopCaCert = proxy.caCertPath ?? caCertPath
  console.log(`[chaos] fault proxy listening at ${proxy.url} -> ${upstreamUrl}`)

  const needsDesktop = config.tiers.includes(2) || config.tiers.includes(3) || Boolean(config.replayPath)
  const desktopSessions: Array<DesktopSessionHandle> = []
  const socketPaths: Array<string> = []

  let tier1Stats: Tier1Stats | undefined
  let tier2Stats: Tier2Stats | undefined
  let tier3Stats: Tier3Stats | undefined
  let replayStats: ReplayStats | undefined
  let shrinkStats: ShrinkStats | undefined

  const actorsByLabel = new Map<string, ChaosActor>()
  if (owner) actorsByLabel.set("owner", owner)
  if (viewer) actorsByLabel.set("viewer", viewer)
  if (outsider) actorsByLabel.set("outsider", outsider)
  if (desktopActor) actorsByLabel.set("desktop", desktopActor)
  tier1Bots.forEach((bot, idx) => actorsByLabel.set(`bot_${idx}`, bot))

  const devLogOffsets = devBackend ? await devBackend.snapshotLogOffsets() : undefined

  try {
    if (needsDesktop) {
      const count = config.replayPath ? 1 : config.tiers.includes(2) ? config.desktops : 1
      for (let i = 0; i < count; i += 1) {
        const sockPath = `/tmp/bwf-chaos-${process.pid}-${i}.sock`
        socketPaths.push(sockPath)
        const session = await launchDesktopSession({
          label: `desktop-${i}`,
          gatewayUrl: proxy.url,
          authUrl,
          caCertPath: desktopCaCert,
          desktopBin: config.desktopBin,
          stateDir: path.join(outDir, `desktop-state-${i}`),
          socketPath: sockPath,
        })
        desktopSessions.push(session)
        console.log(`[chaos] native ${session.label} connected on ${sockPath} (pid=${session.pid})`)
      }
    }

    // Sign in every desktop session into the live Chaos Arena space before slamming
    let allSignedIn = false
    if (desktopSessions.length > 0 && desktopActor && authUrl) {
      let okCount = 0
      for (const session of desktopSessions) {
        const authOffset = devBackend ? await devBackend.authLogLength() : 0
        const ok = await signInDesktop(session, {
          email: desktopActor.email,
          name: desktopActor.name,
          expectedSpaceName: tenantName,
          getCode: async () => (devBackend ? devBackend.readLatestAuthCode(authOffset) : "123456"),
        })
        if (ok) okCount += 1
        console.log(`[chaos] ${session.label} sign-in: ${ok ? "SIGNED IN to " + tenantName : "FAILED"}`)
      }
      allSignedIn = okCount === desktopSessions.length
    }

    // Check live desktop WebSocket connectivity + pre-storm canary
    const primaryDesktop = desktopSessions[0]
    const generalChannelID = channelIDs[0]
    const desktopConnected =
      primaryDesktop && allSignedIn ? await waitForDesktopConnected(primaryDesktop, 8_000) : false
    if (primaryDesktop && allSignedIn) {
      console.log(`[chaos] desktop-0 live WebSocket: ${desktopConnected ? "CONNECTED" : "RECONNECTING"}`)
    }

    const canaryText = `CHAOS_CANARY_${config.seed}`
    let canaryRendered = false
    if (!config.replayPath && !config.shrinkPath && primaryDesktop && allSignedIn && generalChannelID && tier1Bots[0]) {
      await sendCanaryMessage(proxy.url, tenantID, generalChannelID, tier1Bots[0].token, canaryText)
      canaryRendered = await waitForCanaryInDesktop(primaryDesktop, canaryText, 12_000)
      console.log(`[chaos] live canary sync (${canaryText}): ${canaryRendered ? "RENDERED IN DESKTOP" : "NOT SEEN"}`)
      if (!canaryRendered) {
        addFinding({
          id: `canary-miss-${Date.now()}`,
          tier: 2,
          severity: "high",
          category: "client-sync-miss",
          message: `Signed-in desktop did not render Tier 1 canary message "${canaryText}" within timeout`,
          timestampMs: Date.now(),
          seed: config.seed,
          detail: { canaryText, channelID: generalChannelID },
        })
      }
    }

    // Deterministic --replay mode
    if (config.replayPath) {
      const fallbackActor = tier1Bots[0] ?? owner ?? desktopActor
      if (!fallbackActor) throw new Error("--replay requires at least one actor")
      proxy.setFaultRate(0)
      replayStats = await runReplay({
        sourcePath: config.replayPath,
        proxy,
        tenantID,
        defaultChannelID: channelIDs[0] ?? "",
        actorsByLabel,
        fallbackActor,
        desktopSession: primaryDesktop,
        onEvent: logEvent,
      })
    }

    // Delta-debugging --shrink mode
    const shrinkPath = config.shrinkPath
    if (shrinkPath) {
      const fallbackActor = tier1Bots[0] ?? owner ?? desktopActor
      if (!fallbackActor) throw new Error("--shrink requires at least one actor")
      proxy.setFaultRate(0)
      shrinkStats = await shrinkReplay({
        sourcePath: shrinkPath,
        outDir,
        reproduces: async (subset) => {
          let saw5xx = false
          await runReplay({
            sourcePath: shrinkPath,
            events: subset,
            proxy,
            tenantID,
            defaultChannelID: channelIDs[0] ?? "",
            actorsByLabel,
            fallbackActor,
            onReal5xx: () => {
              saw5xx = true
            },
          })
          // If the source trace had no real 5xx, shrink by preserving at least one `ws:chat.send` event
          return saw5xx || subset.some((e) => e.action === "ws:chat.send")
        },
      })
      console.log(
        `[chaos] shrunk ${shrinkStats.originalEvents} -> ${shrinkStats.minimalEvents} events (${shrinkStats.iterations} iters) -> ${shrinkStats.minimalReplayPath}`,
      )
    }

    // Live chaos mode: enable proxy faults and run Tier 1 + Tier 2 + Tier 3 CONCURRENTLY
    if (!config.replayPath && !config.shrinkPath) {
      proxy.setFaultRate(config.faultRate)
      const parallelTasks: Array<Promise<void>> = []

      if (config.tiers.includes(1)) {
        parallelTasks.push(
          runTier1({
            proxy,
            directGatewayUrl: upstreamUrl,
            tenantID,
            initialChannelIDs: channelIDs,
            initialProjectIDs: projectIDs,
            owner,
            viewer,
            outsider,
            bots: tier1Bots,
            seed: config.seed,
            durationSec: config.durationSec,
            faultRate: config.faultRate,
            convergenceIntervalSec: config.convergenceIntervalSec,
            onFinding: addFinding,
            onEvent: logEvent,
          }).then((stats) => {
            tier1Stats = stats
          }),
        )
      }

      if (config.tiers.includes(2) && desktopSessions.length > 0) {
        parallelTasks.push(
          runTier2({
            sessions: desktopSessions,
            signedIn: allSignedIn,
            desktopConnected,
            canaryRendered,
            canaryText,
            seed: config.seed,
            durationSec: config.durationSec,
            outDir,
            film: config.film,
            onFinding: addFinding,
            onEvent: logEvent,
          }).then((stats) => {
            tier2Stats = stats
          }),
        )
      }

      const gremlinSession = desktopSessions.length > 1 ? desktopSessions.at(-1) : primaryDesktop
      if (config.tiers.includes(3) && gremlinSession && gremlinSession.isAlive()) {
        parallelTasks.push(
          runTier3({
            session: gremlinSession,
            seed: config.seed,
            stepsPerPersona: config.gremlinSteps,
            outDir,
            preferredProvider: config.llmProvider,
            llmEndpoint: config.llmEndpoint,
            onFinding: addFinding,
            onEvent: logEvent,
          }).then((stats) => {
            tier3Stats = stats
          }),
        )
      }

      await Promise.all(parallelTasks)

      // Targeted Adversarial Race & Payload-Bomb Breaker Wave
      if (config.tiers.includes(1) && owner && generalChannelID) {
        const voiceChannelID = channelIDs.at(-1) ?? generalChannelID
        const breakerRes = await runBreakers({
          proxy,
          directGatewayUrl: upstreamUrl,
          tenantID,
          generalChannelID,
          voiceChannelID,
          owner,
          bots: tier1Bots,
          outsider,
          desktopSession: primaryDesktop,
          seed: config.seed,
          onFinding: addFinding,
          onEvent: logEvent,
        })
        console.log(
          `[chaos] breakers complete: wsRevoke=${breakerRes.wsRevocationTested} inviteRace=${breakerRes.inviteRaceTested} delRace=${breakerRes.deletedMessageRaceTested} voiceGhost=${breakerRes.voiceGhostTested} bombs=${breakerRes.payloadBombTested} desktopBombMs=${breakerRes.desktopMaxBombStepMs}ms`,
        )
      }

      // Post-storm desktop recovery/convergence canary: turn off faults and prove desktop renders new live message
      const postStormText = `CHAOS_POST_STORM_${config.seed}`
      if (primaryDesktop && primaryDesktop.isAlive() && allSignedIn && generalChannelID && tier1Bots[0] && tier2Stats) {
        proxy.setFaultRate(0)
        await sendCanaryMessage(proxy.url, tenantID, generalChannelID, tier1Bots[0].token, postStormText)
        const postOk = await waitForCanaryInDesktop(primaryDesktop, postStormText, 12_000)
        console.log(`[chaos] post-storm desktop recovery (${postStormText}): ${postOk ? "RECOVERED" : "STUCK"}`)
        tier2Stats = {
          ...tier2Stats,
          postStormCanaryRendered: postOk,
          postStormCanaryText: postStormText,
        }
        if (!postOk) {
          addFinding({
            id: `post-storm-miss-${Date.now()}`,
            tier: 2,
            severity: "high",
            category: "client-sync-miss",
            message: `Desktop failed to recover and render post-storm canary "${postStormText}" after fault storm`,
            timestampMs: Date.now(),
            seed: config.seed,
            detail: { postStormText, channelID: generalChannelID },
          })
        }
      }

      // Scrape dev-backend worker/voice logs for panics, blood traps, or uncaught exceptions
      if (devBackend && devLogOffsets) {
        const logErrors = await devBackend.scanLogErrors(devLogOffsets)
        for (const hit of logErrors.slice(0, 10)) {
          addFinding({
            id: `log-${Date.now()}-${hit.service}`,
            tier: 1,
            severity: "high",
            category: "backend-log-error",
            message: `[${hit.service}.log] ${hit.line}`,
            timestampMs: Date.now(),
            seed: config.seed,
            detail: hit,
          })
        }
      }
    }
  } finally {
    await Promise.all(desktopSessions.map((s) => s.stop()))
    await Promise.all(socketPaths.map((p) => rm(p, { force: true })))
    proxy.stop()
    if (stack) await stack.stop()
  }

  const finishedMs = Date.now()
  const report: ChaosReport = {
    runId,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    config,
    proxy: proxy.stats,
    tier1: tier1Stats,
    tier2: tier2Stats,
    tier3: tier3Stats,
    replay: replayStats,
    shrink: shrinkStats,
    findings,
    replayLogPath,
    passed: findings.length === 0,
  }

  const reportPath = path.join(outDir, "report.json")
  await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`)

  printSummary(report, reportPath)
  if (values["spawn-fixes"] && report.findings.length > 0) {
    const chats = await spawnFixChatsForReport(report)
    console.log(`\nSpawned ${chats.length} fix conversation(s):`)
    for (const c of chats) {
      console.log(`- [${c.conversationId}] ${c.title} (${c.findingCount} finding(s))`)
    }
  }
  process.exit(report.passed ? 0 : 1)
}

function parseLlmProvider(raw?: string): ChaosConfig["llmProvider"] {
  if (raw === "gemini" || raw === "anthropic" || raw === "openai" || raw === "heuristic") return raw
  return undefined
}

function printSummary(report: ChaosReport, reportPath: string): void {
  console.log("\n=== BWF Exhaustive Chaos QA Summary ===")
  console.log(`Status:   ${report.passed ? "PASS (0 findings)" : `FAIL (${report.findings.length} finding(s))`}`)
  console.log(`Seed:     ${report.config.seed} (replay: bun run chaos --replay ${report.replayLogPath})`)
  console.log(`Duration: ${(report.durationMs / 1000).toFixed(2)}s`)
  console.log(
    `Proxy:    http=${report.proxy.httpRequests} (faults=${report.proxy.httpFaultsInjected}) ws=${report.proxy.wsConnections} (in=${report.proxy.wsFramesIn} out=${report.proxy.wsFramesOut} drop=${report.proxy.wsFramesDropped} delay=${report.proxy.wsFramesDelayed} corrupt=${report.proxy.wsFramesCorrupted} close=${report.proxy.wsForcedCloses})`,
  )
  if (report.tier1) {
    const t1 = report.tier1
    console.log(
      `Tier 1:   bots=${t1.bots} surfaces=${t1.surfacesHit.length} http=${t1.httpSent} (2xx=${t1.http2xx} 4xx=${t1.http4xx} 5xx=${t1.http5xx} real5xx=${t1.httpReal5xx}) rbac=${t1.rbacProbes} (breaches=${t1.rbacBreaches}) wsCmd=${t1.wsCommandsSent} wsEvt=${t1.wsEventsReceived} hubEvt=${t1.userHubEventsReceived} reconnects=${t1.wsReconnects}`,
    )
    console.log(
      `Oracles:  convergence=${t1.convergencePassed}/${t1.convergenceChecks} metamorphic=${t1.metamorphicPassed}/${t1.metamorphicChecks} idempotency=${t1.idempotencyPassed}/${t1.idempotencyChecks} rss=${t1.rssDeltaMb >= 0 ? "+" : ""}${t1.rssDeltaMb}MB`,
    )
  }
  if (report.tier2) {
    const t2 = report.tier2
    console.log(
      `Tier 2:   desktops=${t2.desktopsLaunched} signedIn=${t2.signedIn} wsConnected=${t2.desktopConnected} canary=${t2.canaryRendered} postStorm=${t2.postStormCanaryRendered} actions=${t2.actionsExecuted} tarpitEscapes=${t2.tarpitEscapes} audits=${t2.auditChecks} (total=${t2.auditFindingsTotal} unique=${t2.uniqueAuditFindings}) maxStep=${t2.maxFrameDeltaMs}ms maxRss=${t2.maxDesktopRssMb}MB crashes=${t2.crashes}${t2.filmPath ? ` film=${t2.filmPath}` : ""}`,
    )
  }
  if (report.tier3) {
    const t3 = report.tier3
    console.log(
      `Tier 3:   provider=${t3.provider} personas=${t3.personasRun.join(",")} steps=${t3.stepsExecuted} screenshots=${t3.screenshotsAttached} anomalies=${t3.anomaliesReported}`,
    )
  }
  if (report.replay) {
    console.log(
      `Replay:   source=${report.replay.sourcePath} replayedEvents=${report.replay.replayedEvents} (http=${report.replay.replayedHttp} ws=${report.replay.replayedWs} ui=${report.replay.replayedUi})`,
    )
  }
  if (report.shrink) {
    console.log(
      `Shrink:   ${report.shrink.originalEvents} -> ${report.shrink.minimalEvents} events (${report.shrink.iterations} iters) -> ${report.shrink.minimalReplayPath}`,
    )
  }
  console.log(`Findings: ${report.findings.length} total`)
  console.log(`Report:   ${reportPath}`)
  console.log(`Replay:   ${report.replayLogPath}`)
}

await main()
