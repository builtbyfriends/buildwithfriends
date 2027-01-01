#!/usr/bin/env bun
import { existsSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { isActionReplayEvent, loadReplayEvents } from "./replay.ts"
import type { ChaosReport } from "./types.ts"

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const OUT_ROOT = "/tmp/bwf-chaos-verify-suite"

interface CheckResult {
  readonly name: string
  readonly passed: boolean
  readonly detail: string
}

function isValidPngBase64(b64: string): boolean {
  const bytes = Buffer.from(b64, "base64")
  if (bytes.byteLength <= PNG_MAGIC.byteLength) return false
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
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

async function readChaosReport(filePath: string): Promise<ChaosReport> {
  const raw: unknown = await Bun.file(filePath).json()
  if (!isChaosReport(raw)) throw new Error(`Invalid ChaosReport JSON at ${filePath}`)
  return raw
}

function extractImageDataUrl(rawBody: unknown): string {
  if (
    typeof rawBody !== "object" ||
    rawBody === null ||
    !("messages" in rawBody) ||
    !isUnknownArray(rawBody.messages)
  ) {
    return ""
  }
  const firstMsg = rawBody.messages[0]
  if (
    typeof firstMsg !== "object" ||
    firstMsg === null ||
    !("content" in firstMsg) ||
    !isUnknownArray(firstMsg.content)
  ) {
    return ""
  }
  for (const part of firstMsg.content) {
    if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "image_url" &&
      "image_url" in part &&
      typeof part.image_url === "object" &&
      part.image_url !== null &&
      "url" in part.image_url &&
      typeof part.image_url.url === "string"
    ) {
      return part.image_url.url
    }
  }
  return ""
}

async function runCmd(cmd: ReadonlyArray<string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function main(): Promise<void> {
  await rm(OUT_ROOT, { recursive: true, force: true })
  await mkdir(OUT_ROOT, { recursive: true })

  const results: Array<CheckResult> = []
  const record = (name: string, passed: boolean, detail: string) => {
    results.push({ name, passed, detail })
    console.log(`[${passed ? "PASS" : "FAIL"}] ${name} — ${detail}`)
  }

  // 1. Static checks (oxlint + ast-grep + shared bootstrap)
  const oxlint = await runCmd([
    "bunx",
    "oxlint",
    "script/chaos",
    "script/lib/local-do.ts",
    "script/e2e/attention/lib/bootstrap.ts",
  ])
  const astGrep = await runCmd([
    "bunx",
    "ast-grep",
    "scan",
    "-c",
    "script/ast-grep/sgconfig.yml",
    "script/chaos",
    "script/lib/local-do.ts",
  ])
  record(
    "Static lint & ast-grep (chaos + shared local-do + bootstrap)",
    oxlint.code === 0 && astGrep.code === 0,
    `oxlint=${oxlint.code} ast-grep=${astGrep.code}`,
  )

  // 2. Start loopback multimodal LLM server to verify PNG attachment + anomaly reporting
  let llmRequests = 0
  let validPngRequests = 0
  const mockLlm = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      llmRequests += 1
      const url = extractImageDataUrl(await req.json())
      const b64 = url.startsWith("data:image/png;base64,") ? url.slice("data:image/png;base64,".length) : ""
      if (b64 && isValidPngBase64(b64)) validPngRequests += 1

      const decision =
        llmRequests === 1
          ? { action: "key", key: "escape", anomaly: "LOOPBACK_TEST_ANOMALY" }
          : { action: "scroll", dy: 180 }

      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const mockLlmUrl = `http://127.0.0.1:${mockLlm.port ?? 0}/v1/chat/completions`

  const mainOut = path.join(OUT_ROOT, "main")
  const runMain = await runCmd([
    "bun",
    "script/chaos/run.ts",
    "--seed",
    "909090",
    "--tiers",
    "1,2,3",
    "--bots",
    "6",
    "--desktops",
    "1",
    "--duration",
    "12",
    "--fault-rate",
    "0.15",
    "--film",
    "--gremlin-steps",
    "2",
    "--llm",
    "openai",
    "--llm-endpoint",
    mockLlmUrl,
    "--out",
    mainOut,
  ])
  await mockLlm.stop(true)

  const reportPath = path.join(mainOut, "report.json")
  if (!existsSync(reportPath)) {
    record("Main 3-tier run produced report.json", false, `exit=${runMain.code} stderr=${runMain.stderr.slice(-300)}`)
    process.exit(1)
  }

  const report = await readChaosReport(reportPath)
  const replayEvents = await loadReplayEvents(report.replayLogPath)

  // Signed-in desktop + live WebSocket connected (no "Reconnecting...")
  record(
    "Gap #1a — Desktop signed into live Chaos Arena & WS connected",
    Boolean(report.tier2?.signedIn) && Boolean(report.tier2?.desktopConnected),
    `signedIn=${String(report.tier2?.signedIn)} wsConnected=${String(report.tier2?.desktopConnected)}`,
  )

  // Live pre-storm AND post-storm canary rendered in native desktop UI
  record(
    "Gap #1b — Pre-storm & post-storm live canaries rendered in desktop",
    Boolean(report.tier2?.canaryRendered) && Boolean(report.tier2?.postStormCanaryRendered),
    `pre=${String(report.tier2?.canaryRendered)} postStorm=${String(report.tier2?.postStormCanaryRendered)}`,
  )

  const filmExists = Boolean(report.tier2?.filmPath && existsSync(report.tier2.filmPath))
  record("Gap #1c — Dark-mode MP4 capture exists", filmExists, `film=${report.tier2?.filmPath ?? "missing"}`)

  // Tier 3 concurrent with Tier 1 + proxy faults
  const t1Events = replayEvents.filter((e) => e.tier === 1 && e.actor !== "proxy" && e.actor !== "oracle")
  const t3Events = replayEvents.filter((e) => e.tier === 3)
  const proxyFaults = replayEvents.filter((e) => e.actor === "proxy" && e.action === "fault.inject")

  const t1Min = t1Events[0]?.ts ?? 0
  const t1Max = t1Events.at(-1)?.ts ?? 0
  const t3Min = t3Events[0]?.ts ?? 0
  const t3Max = t3Events.at(-1)?.ts ?? 0
  const overlapsTier1 = t1Events.length > 0 && t3Events.length > 0 && t3Min < t1Max && t3Max > t1Min
  const faultsDuringT3 = proxyFaults.filter((f) => f.ts >= t3Min && f.ts <= t3Max).length

  record(
    "Gap #2 — Tier 3 ran concurrently during Tier 1 + proxy fault storm",
    overlapsTier1 && faultsDuringT3 > 0,
    `T1=[${t1Min}..${t1Max}ms] T3=[${t3Min}..${t3Max}ms] faultsDuringT3=${faultsDuringT3}`,
  )

  // Multimodal PNG screenshots + anomaly recording
  const hasLoopbackAnomaly = report.findings.some(
    (f) => f.category === "gremlin-anomaly" && f.message.includes("LOOPBACK_TEST_ANOMALY"),
  )
  const shotsExist = (report.tier3?.screenshotPaths ?? []).filter((p) => existsSync(p)).length
  record(
    "Gap #3 — Tier 3 attached valid PNGs to LLM & recorded anomaly",
    validPngRequests > 0 && (report.tier3?.screenshotsAttached ?? 0) > 0 && shotsExist > 0 && hasLoopbackAnomaly,
    `llmReqs=${llmRequests} validPngReqs=${validPngRequests} shotsOnDisk=${shotsExist} anomalyCaptured=${hasLoopbackAnomaly}`,
  )

  // Deterministic --replay round-trip
  const replayOut = path.join(OUT_ROOT, "replayed")
  const runReplayed = await runCmd(["bun", "script/chaos/run.ts", "--replay", report.replayLogPath, "--out", replayOut])
  const replayReportPath = path.join(replayOut, "report.json")
  const replayReport = existsSync(replayReportPath) ? await readChaosReport(replayReportPath) : null
  const expectedOrdered = replayEvents.filter(isActionReplayEvent).map((e) => `T${e.tier}:${e.actor}:${e.action}`)
  const actualOrdered = replayReport?.replay?.orderedActions ?? []
  const exactMatch =
    expectedOrdered.length > 0 &&
    actualOrdered.length === expectedOrdered.length &&
    actualOrdered.every((act, i) => act === expectedOrdered[i])

  record(
    "Gap #4 — Faithful --replay re-drove exact HTTP+WS+UI action sequence",
    runReplayed.code === 0 &&
      exactMatch &&
      (replayReport?.replay?.replayedHttp ?? 0) > 0 &&
      (replayReport?.replay?.replayedWs ?? 0) > 0 &&
      (replayReport?.replay?.replayedUi ?? 0) > 0,
    `expected=${expectedOrdered.length} replayed=${actualOrdered.length} http=${replayReport?.replay?.replayedHttp ?? 0} ws=${replayReport?.replay?.replayedWs ?? 0} ui=${replayReport?.replay?.replayedUi ?? 0}`,
  )

  // Delta-debugging --shrink reduces trace to minimal reproducer
  const shrinkOut = path.join(OUT_ROOT, "shrunk")
  const runShrunk = await runCmd(["bun", "script/chaos/run.ts", "--shrink", report.replayLogPath, "--out", shrinkOut])
  const shrinkReportPath = path.join(shrinkOut, "report.json")
  const shrinkReport = existsSync(shrinkReportPath) ? await readChaosReport(shrinkReportPath) : null
  const shrunk = shrinkReport?.shrink
  const shrinkWorked = Boolean(
    runShrunk.code === 0 &&
    shrunk &&
    shrunk.minimalEvents > 0 &&
    shrunk.minimalEvents < shrunk.originalEvents &&
    existsSync(shrunk.minimalReplayPath),
  )
  record(
    "Gap #4b — Delta-debugging --shrink minimized replay trace",
    shrinkWorked,
    shrunk
      ? `${shrunk.originalEvents} -> ${shrunk.minimalEvents} events (${shrunk.iterations} iters)`
      : `exit=${runShrunk.code}`,
  )

  const failed = results.filter((r) => !r.passed)
  console.log(`\nVerification summary: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) process.exit(1)
}

await main()
