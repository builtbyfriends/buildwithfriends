import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { DEFAULT_AIMD_BOUNDS, evaluateBayesianCulprit, nextAimdWindow } from "../src/aimd-bisect.js"
import { scrubText } from "../src/chat-provenance.js"
import { spotlightUntrusted } from "../src/merge-cascade.js"

propTest(
  "nextAimdWindow stays within [floor, ceiling] and moves monotonically with pass/fail",
  { profile: "pr" },
  property(gen.int(1, 20), gen.bool(), gen.int(1, 5), gen.int(0, 10), (current, passed, floor, span) => {
    const bounds = { floor, ceiling: floor + span }
    const next = nextAimdWindow(current, passed, bounds)
    expect(next).toBeGreaterThanOrEqual(bounds.floor)
    expect(next).toBeLessThanOrEqual(bounds.ceiling)
    if (passed && current >= bounds.floor && current < bounds.ceiling) {
      expect(next).toBe(current + 1)
    }
    if (!passed && current >= bounds.floor) {
      expect(next).toBeLessThanOrEqual(current)
    }
  }),
)

propTest(
  "nextAimdWindow respects DEFAULT_AIMD_BOUNDS across arbitrary pass/fail sequences",
  { profile: "pr" },
  property(gen.array(gen.bool(), { minLength: 1, maxLength: 32 }), (outcomes) => {
    let win = DEFAULT_AIMD_BOUNDS.floor
    for (const passed of outcomes) {
      win = nextAimdWindow(win, passed)
      expect(win).toBeGreaterThanOrEqual(DEFAULT_AIMD_BOUNDS.floor)
      expect(win).toBeLessThanOrEqual(DEFAULT_AIMD_BOUNDS.ceiling)
    }
  }),
)

propTest(
  "evaluateBayesianCulprit returns normalized posteriors and valid split index",
  { profile: "pr" },
  property(
    gen.int(1, 8),
    gen.array(gen.record({ prefixEndIndex: gen.int(0, 7), passed: gen.bool() }), { minLength: 0, maxLength: 12 }),
    (count, rawObs) => {
      const bundleIds = Array.from({ length: count }, (_, i) => `bnd_${i}`)
      const observations = rawObs.map((o) => ({
        prefixEndIndex: o.prefixEndIndex % count,
        passed: o.passed,
      }))
      const res = evaluateBayesianCulprit({ bundleIds, observations })
      expect(res.posteriors.length).toBe(count)
      const total = res.posteriors.reduce((sum, p) => sum + p.probability, 0)
      expect(Math.abs(total - 1)).toBeLessThanOrEqual(count * 1e-6)
      for (const p of res.posteriors) {
        expect(p.probability).toBeGreaterThanOrEqual(0)
        expect(p.probability).toBeLessThanOrEqual(1 + 1e-9)
      }
      expect(res.nextSplitIndex).toBeGreaterThanOrEqual(0)
      expect(res.nextSplitIndex).toBeLessThan(count)
      const maxProb = Math.max(...res.posteriors.map((p) => p.probability))
      expect(Math.abs(res.topProbability - maxProb)).toBeLessThan(1e-9)
    },
  ),
)

propTest(
  "spotlightUntrusted prefixes every line with '^ ' and preserves exact line count",
  { profile: "pr" },
  property(gen.string({ minLength: 0, maxLength: 64, charset: "unicode" }), (text) => {
    const marked = spotlightUntrusted(text)
    const inLines = text.split("\n")
    const outLines = marked.split("\n")
    expect(outLines.length).toBe(inLines.length)
    for (let i = 0; i < outLines.length; i++) {
      expect(outLines[i].startsWith("^ ")).toBe(true)
      expect(outLines[i].slice(2)).toBe(inLines[i])
    }
  }),
)

propTest(
  "scrubText redacts injected secret tokens from arbitrary surrounding text",
  { profile: "pr" },
  property(
    gen.string({ minLength: 0, maxLength: 24 }),
    gen.string({ minLength: 0, maxLength: 24 }),
    gen.oneOf(
      gen.constant("ghp_1234567890abcdefghijklmnop1234567890"),
      gen.constant("sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456"),
      gen.constant("sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"),
    ),
    async (prefix, suffix, secret) => {
      const { text, redactions } = await scrubText(`${prefix} ${secret} ${suffix}`, "salt-1")
      expect(text.includes(secret)).toBe(false)
      expect(redactions).toBeGreaterThanOrEqual(1)
    },
  ),
)
