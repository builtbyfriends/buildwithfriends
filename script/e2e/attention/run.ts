#!/usr/bin/env bun
import { assert, assertEqual, assertIncludes, createRunContext } from "./lib/harness.ts"
import type { TestCase } from "./lib/harness.ts"
import { ALL_FEATURES, ALL_MILESTONES, ALL_TIERS, isFeatureID, isMilestoneID, isTierNumber } from "./lib/types.ts"
import type { FeatureID, MilestoneID, SuiteSummary, TestResult, TierNumber } from "./lib/types.ts"
import { startLoopbackProviders } from "./providers/index.ts"
import { ALL_SUITES } from "./suites/index.ts"

const REGISTERED_SUITES: readonly TestCase[] = ALL_SUITES

type CliOptions = {
  tiers: TierNumber[]
  all: boolean
  milestones: MilestoneID[]
  features: FeatureID[]
  list: boolean
  json: boolean
  selfCheck: boolean
  help: boolean
}

type SelfCheckStep = {
  provider: "triage" | "stt"
  name: string
  passed: boolean
  detail: string
}

function usageText(): string {
  return [
    "Usage: bun script/e2e/attention/run.ts [options]",
    "",
    "Options:",
    "  --tier <1|2|3|4>             Run tests in the specified tier (repeatable)",
    "  --all                        Run all registered tiers (1-4)",
    "  --milestone <M1..M5>         Filter tests by milestone (repeatable)",
    "  --feature <BWF-3302..3314>   Filter tests by feature ID (repeatable)",
    "  --list                       List registered tests and coverage counts",
    "  --json                       Emit machine-readable JSON output",
    "  --self-check                 Boot loopback providers and verify live TCP/HTTP wire contracts",
    "  --help, -h                   Show this help message",
  ].join("\n")
}

function parseCliArgs(argv: readonly string[]): { ok: true; options: CliOptions } | { ok: false; error: string } {
  const options: CliOptions = {
    tiers: [],
    all: false,
    milestones: [],
    features: [],
    list: false,
    json: false,
    selfCheck: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      options.help = true
      continue
    }
    if (arg === "--all") {
      options.all = true
      continue
    }
    if (arg === "--list") {
      options.list = true
      continue
    }
    if (arg === "--json") {
      options.json = true
      continue
    }
    if (arg === "--self-check") {
      options.selfCheck = true
      continue
    }
    if (arg === "--tier") {
      const raw = argv[i + 1]
      i += 1
      if (!raw) return { ok: false, error: "Missing value for --tier (expected 1, 2, 3, or 4)" }
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || !isTierNumber(parsed)) {
        return { ok: false, error: `Invalid --tier value "${raw}" (expected 1, 2, 3, or 4)` }
      }
      options.tiers.push(parsed)
      continue
    }
    if (arg === "--milestone") {
      const raw = argv[i + 1]
      i += 1
      if (!raw) return { ok: false, error: `Missing value for --milestone (expected ${ALL_MILESTONES.join("|")})` }
      if (!isMilestoneID(raw)) {
        return { ok: false, error: `Invalid --milestone value "${raw}" (expected ${ALL_MILESTONES.join("|")})` }
      }
      options.milestones.push(raw)
      continue
    }
    if (arg === "--feature") {
      const raw = argv[i + 1]
      i += 1
      if (!raw) return { ok: false, error: "Missing value for --feature (expected BWF-3302..BWF-3314)" }
      if (!isFeatureID(raw)) {
        return {
          ok: false,
          error: `Invalid --feature value "${raw}" (expected ${ALL_FEATURES[0]}..${ALL_FEATURES.at(-1)})`,
        }
      }
      options.features.push(raw)
      continue
    }
    return { ok: false, error: `Unknown flag: ${arg}` }
  }

  return { ok: true, options }
}

function selectTests(suites: readonly TestCase[], options: CliOptions): TestCase[] {
  return suites.filter((tc) => {
    if (!options.all && options.tiers.length > 0 && !options.tiers.includes(tc.tier)) {
      return false
    }
    if (options.milestones.length > 0 && !options.milestones.includes(tc.milestone)) {
      return false
    }
    if (options.features.length > 0 && !tc.features.some((f) => options.features.includes(f))) {
      return false
    }
    return true
  })
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function parseTriageChoiceJson(raw: unknown): { urgency: number; hide: boolean; reason: string } {
  if (typeof raw !== "object" || raw === null || !("choices" in raw) || !isUnknownArray(raw.choices)) {
    throw new Error("Triage response missing choices array")
  }
  const first = raw.choices[0]
  if (
    typeof first !== "object" ||
    first === null ||
    !("message" in first) ||
    typeof first.message !== "object" ||
    first.message === null ||
    !("content" in first.message) ||
    typeof first.message.content !== "string"
  ) {
    throw new Error("Triage response missing choices[0].message.content")
  }
  const parsed: unknown = JSON.parse(first.message.content)
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("urgency" in parsed) ||
    typeof parsed.urgency !== "number" ||
    !("hide" in parsed) ||
    typeof parsed.hide !== "boolean"
  ) {
    throw new Error("Triage choice content missing urgency or hide")
  }
  const reason = "reason" in parsed && typeof parsed.reason === "string" ? parsed.reason : ""
  return { urgency: parsed.urgency, hide: parsed.hide, reason }
}

function parseSttText(raw: unknown): string {
  if (typeof raw === "object" && raw !== null && "text" in raw && typeof raw.text === "string") {
    return raw.text
  }
  throw new Error("STT response missing text")
}

async function runSelfCheck(asJson: boolean): Promise<number> {
  const providers = startLoopbackProviders()
  const steps: SelfCheckStep[] = []

  async function check(provider: SelfCheckStep["provider"], name: string, fn: () => Promise<string>): Promise<void> {
    try {
      const detail = await fn()
      steps.push({ provider, name, passed: true, detail })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      steps.push({ provider, name, passed: false, detail })
    }
  }

  try {
    const env = providers.env()

    await check("triage", "classifies urgent, noise, standing rules, BYO key & fault injection", async () => {
      const unauth = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: env.TRIAGE_MODEL, messages: [{ role: "user", content: "hello" }] }),
      })
      assertEqual(unauth.status, 401)

      const urgentRes = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TRIAGE_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: env.TRIAGE_MODEL,
          messages: [{ role: "user", content: "URGENT: production outage on edge gateway" }],
        }),
      })
      assertEqual(urgentRes.status, 200)
      const urgentParsed = parseTriageChoiceJson(await urgentRes.json())
      assertEqual(urgentParsed.urgency, 4)
      assertEqual(urgentParsed.hide, false)

      const noiseRes = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TRIAGE_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: env.TRIAGE_MODEL,
          messages: [{ role: "user", content: "Bob joined the channel #general" }],
        }),
      })
      const noiseParsed = parseTriageChoiceJson(await noiseRes.json())
      assertEqual(noiseParsed.hide, true)
      assertEqual(noiseParsed.urgency, 1)

      const sysPromptRes = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TRIAGE_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: env.TRIAGE_MODEL,
          messages: [
            {
              role: "system",
              content:
                "Classify inbox items. Hide receipts, promos, and automated notifications. Mark urgent outages as 4.",
            },
            { role: "user", content: "Can we sync on the Q3 roadmap tomorrow afternoon?" },
          ],
        }),
      })
      assertEqual(sysPromptRes.status, 200)
      const sysPromptParsed = parseTriageChoiceJson(await sysPromptRes.json())
      assertEqual(sysPromptParsed.hide, false)
      assertEqual(sysPromptParsed.urgency, 2)

      const ruleRes = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer sk-byo-user-key-999", "content-type": "application/json" },
        body: JSON.stringify({
          model: env.TRIAGE_MODEL,
          messages: [
            { role: "system", content: "Classify inbox items and honor standing preferences." },
            {
              role: "user",
              content: "Standing preference: never hide messages from billing@stripe.com\n\nReceipt for your invoice",
            },
          ],
        }),
      })
      const ruleParsed = parseTriageChoiceJson(await ruleRes.json())
      assertEqual(ruleParsed.hide, false)
      assertIncludes(ruleParsed.reason.toLowerCase(), "standing preference")
      const lastReq = providers.triage.requests.at(-1)
      assertEqual(lastReq.bearerToken, "sk-byo-user-key-999")

      providers.triage.setFaultMode("malformed_json")
      const malformedRes = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TRIAGE_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: env.TRIAGE_MODEL, messages: [{ role: "user", content: "test" }] }),
      })
      const malformedText = await malformedRes.text()
      let parseFailed = false
      try {
        JSON.parse(malformedText)
      } catch {
        parseFailed = true
      }
      assert(parseFailed, "Expected malformed_json fault mode to return unparseable JSON")

      providers.triage.setFaultMode("http_500")
      const err500Res = await fetch(`${env.TRIAGE_API_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TRIAGE_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: env.TRIAGE_MODEL, messages: [{ role: "user", content: "test" }] }),
      })
      assertEqual(err500Res.status, 500)
      providers.triage.setFaultMode("ok")

      return `urgent=4 noise=hidden ruleOverride=visible byoKey=captured faults(malformed_json+500)=ok`
    })

    await check("stt", "transcribes multipart + raw PCM, enforces auth/empty-400 & 503 fault", async () => {
      const unauth = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: "Bearer bad-key" },
        body: new Uint8Array([1, 2, 3, 4]),
      })
      assertEqual(unauth.status, 401)

      const emptyRes = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.STT_API_KEY}`, "content-type": "application/octet-stream" },
        body: new Uint8Array(0),
      })
      assertEqual(emptyRes.status, 400)

      const form = new FormData()
      form.append(
        "file",
        new Blob([new TextEncoder().encode("synthetic-opus-frames")], { type: "audio/ogg" }),
        "clip.ogg",
      )
      form.append("prompt", "concise")
      const mpRes = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.STT_API_KEY}` },
        body: form,
      })
      assertEqual(mpRes.status, 200)
      const mpText = parseSttText(await mpRes.json())
      assertEqual(mpText, "LGTM, ship it.")

      const pcmRes = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.STT_API_KEY}`, "content-type": "application/octet-stream" },
        body: new TextEncoder().encode("BWF_PCM_TEXT:Ship after CI passes"),
      })
      assertEqual(pcmRes.status, 200)
      const pcmText = parseSttText(await pcmRes.json())
      assertEqual(pcmText, "Ship after CI passes")

      const badMultipartRes = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.STT_API_KEY}`,
          "content-type": "multipart/form-data; boundary=---broken",
        },
        body: "not-a-valid-multipart-body",
      })
      assertEqual(badMultipartRes.status, 400)

      providers.stt.setFaultMode("http_503")
      const faultRes = await fetch(`${env.STT_API_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.STT_API_KEY}`, "content-type": "application/octet-stream" },
        body: new Uint8Array([1, 2, 3]),
      })
      assertEqual(faultRes.status, 503)
      providers.stt.setFaultMode("ok")

      return `multipart="${mpText}" pcm="${pcmText}" empty=400 badMultipart=400 fault503=ok`
    })
  } finally {
    providers.stopAll()
  }

  const failed = steps.filter((s) => !s.passed)
  const exitCode = failed.length === 0 ? 0 : 1
  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ selfCheck: true, passed: failed.length === 0, total: steps.length, failed: failed.length, steps }, null, 2)}\n`,
    )
    return exitCode
  }
  process.stdout.write(`Attention E2E Self-Check (${steps.length - failed.length}/${steps.length} passed)\n`)
  for (const step of steps) {
    const icon = step.passed ? "PASS" : "FAIL"
    process.stdout.write(`  [${icon}] (${step.provider}) ${step.name} — ${step.detail}\n`)
  }
  return exitCode
}

function runList(suites: readonly TestCase[], options: CliOptions): number {
  const selected = selectTests(suites, options)
  const byTier: Record<TierNumber, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
  const byFeature: Record<string, number> = Object.fromEntries(ALL_FEATURES.map((f) => [f, 0]))

  for (const tc of selected) {
    byTier[tc.tier] += 1
    for (const feature of tc.features) {
      byFeature[feature] = (byFeature[feature] ?? 0) + 1
    }
  }

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          total: selected.length,
          byTier,
          byFeature,
          tests: selected.map((tc) => ({
            id: tc.id,
            tier: tc.tier,
            milestone: tc.milestone,
            features: tc.features,
            title: tc.title,
          })),
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }

  process.stdout.write(`Registered Attention E2E Tests: ${selected.length}\n`)
  process.stdout.write(`  By Tier: ${ALL_TIERS.map((t) => `T${t}=${byTier[t]}`).join(" ")}\n`)
  for (const tc of selected) {
    process.stdout.write(`  [T${tc.tier}] [${tc.milestone}] [${tc.features.join(",")}] ${tc.id} — ${tc.title}\n`)
  }
  return 0
}

async function runSuites(suites: readonly TestCase[], options: CliOptions): Promise<number> {
  const selected = selectTests(suites, options)
  if (selected.length === 0) {
    process.stderr.write("Error: No tests matched the requested filters.\n")
    return 2
  }
  const startedAt = Date.now()
  const results: TestResult[] = []

  const run = await createRunContext({}, { quiet: options.json })
  try {
    for (const tc of selected) {
      const t0 = Date.now()
      run.ctx.providers.resetAll()
      try {
        await tc.run(run.ctx)
        results.push({
          id: tc.id,
          tier: tc.tier,
          milestone: tc.milestone,
          features: tc.features,
          title: tc.title,
          status: "passed",
          durationMs: Date.now() - t0,
        })
        if (!options.json) {
          process.stdout.write(`  [PASS] ${tc.id} (${Date.now() - t0}ms) ${tc.title}\n`)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        results.push({
          id: tc.id,
          tier: tc.tier,
          milestone: tc.milestone,
          features: tc.features,
          title: tc.title,
          status: "failed",
          durationMs: Date.now() - t0,
          error: message,
        })
        if (!options.json) {
          process.stdout.write(`  [FAIL] ${tc.id} (${Date.now() - t0}ms) ${tc.title}\n    ${message}\n`)
        }
      } finally {
        await run.runTestCleanups()
      }
    }
  } finally {
    await run.teardown()
  }

  const summary: SuiteSummary = {
    total: results.length,
    passed: results.filter((r) => r.status === "passed").length,
    failed: results.filter((r) => r.status === "failed").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    durationMs: Date.now() - startedAt,
    results,
  }

  const exitCode = summary.failed === 0 ? 0 : 1
  if (options.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    return exitCode
  }
  process.stdout.write(
    `Summary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed (${summary.durationMs}ms)\n`,
  )
  return exitCode
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2))
  if (!parsed.ok) {
    process.stderr.write(`Error: ${parsed.error}\n\n${usageText()}\n`)
    process.exit(2)
  }

  if (parsed.options.help) {
    process.stdout.write(`${usageText()}\n`)
    process.exit(0)
  }

  if (parsed.options.selfCheck) {
    process.exit(await runSelfCheck(parsed.options.json))
  }

  if (parsed.options.list) {
    process.exit(runList(REGISTERED_SUITES, parsed.options))
  }

  const hasSelector =
    parsed.options.all ||
    parsed.options.tiers.length > 0 ||
    parsed.options.milestones.length > 0 ||
    parsed.options.features.length > 0
  if (!hasSelector) {
    process.stderr.write(
      `Error: Specify --self-check, --list, --all, --tier, --milestone, or --feature.\n\n${usageText()}\n`,
    )
    process.exit(2)
  }

  process.exit(await runSuites(REGISTERED_SUITES, parsed.options))
}

await main()
