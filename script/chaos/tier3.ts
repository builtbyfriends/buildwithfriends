import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Option, Schema } from "../../services/api/node_modules/effect/dist/index.js"
import { hashTree } from "./inspect.ts"
import type { InspectNode } from "./inspect.ts"
import { SeededRng, adversarialMessage } from "./prng.ts"
import type { DesktopSessionHandle } from "./tier2.ts"
import type { ChaosFinding, ReplayEvent, Tier3Stats } from "./types.ts"

export interface Tier3Options {
  readonly session: DesktopSessionHandle
  readonly seed: number
  readonly stepsPerPersona: number
  readonly outDir: string
  readonly preferredProvider?: "gemini" | "anthropic" | "openai" | "heuristic"
  readonly llmEndpoint?: string
  readonly onFinding: (finding: ChaosFinding) => void
  readonly onEvent: (event: Omit<ReplayEvent, "seq" | "ts">) => void
}

interface GremlinPersona {
  readonly name: string
  readonly goal: string
  readonly style: "double-clicker" | "edge-case" | "rage-refresher" | "shortcut-maniac" | "layout-breaker"
}

interface GremlinDecision {
  readonly action: "click" | "double_click" | "type" | "key" | "scroll" | "resize"
  readonly targetId?: string
  readonly text?: string
  readonly key?: string
  readonly dy?: number
  readonly anomaly?: string
}

const PERSONAS: ReadonlyArray<GremlinPersona> = [
  {
    name: "impatient-double-clicker",
    goal: "Rapidly double-click buttons and interrupt dialogs with Escape/Cmd+K to trigger duplicate actions or stuck overlays.",
    style: "double-clicker",
  },
  {
    name: "edge-case-hunter",
    goal: "Find text fields and controls, inject boundary/Unicode/empty inputs, submit unexpectedly, and hunt for error states or layout breaks.",
    style: "edge-case",
  },
  {
    name: "flaky-network-refresher",
    goal: "Switch views rapidly, scroll hard, and resize windows during network faults to surface stuck spinners, blank panes, or desyncs.",
    style: "rage-refresher",
  },
  {
    name: "keyboard-shortcut-maniac",
    goal: "Rapidly fire command palette, sidebar toggle, settings, tab, and escape shortcuts to expose focus traps or modal deadlocks.",
    style: "shortcut-maniac",
  },
  {
    name: "layout-breaker",
    goal: "Combine tiny/narrow resizes with long adversarial text input and scrolling to break responsive layout constraints.",
    style: "layout-breaker",
  },
]

type ResolvedProvider =
  | { readonly kind: "gemini"; readonly key: string; readonly endpoint?: string }
  | { readonly kind: "anthropic"; readonly key: string; readonly endpoint?: string }
  | { readonly kind: "openai"; readonly key: string; readonly endpoint?: string }
  | { readonly kind: "heuristic" }

function resolveProvider(
  preferred?: "gemini" | "anthropic" | "openai" | "heuristic",
  endpoint?: string,
): ResolvedProvider {
  if (preferred === "heuristic") return { kind: "heuristic" }
  if (endpoint) {
    const kind = preferred ?? "openai"
    const key =
      (kind === "gemini"
        ? process.env.GEMINI_API_KEY
        : kind === "anthropic"
          ? process.env.ANTHROPIC_API_KEY
          : process.env.OPENAI_API_KEY) ?? "loopback-test-key"
    return { kind, key, endpoint }
  }
  const gemini = process.env.GEMINI_API_KEY
  const anthropic = process.env.ANTHROPIC_API_KEY
  const openai = process.env.OPENAI_API_KEY

  if (preferred === "gemini" && gemini) return { kind: "gemini", key: gemini }
  if (preferred === "anthropic" && anthropic) return { kind: "anthropic", key: anthropic }
  if (preferred === "openai" && openai) return { kind: "openai", key: openai }
  if (gemini) return { kind: "gemini", key: gemini }
  if (anthropic) return { kind: "anthropic", key: anthropic }
  if (openai) return { kind: "openai", key: openai }
  return { kind: "heuristic" }
}

/**
 * Tier 3: Multimodal Adversarial LLM "Gremlin" Personas (UXAgent/UXCascade style).
 * Runs concurrently during the Tier 1 + proxy fault storm, capturing live `snap()` PNG screenshots
 * and sending both UI tree + PNG bytes to the LLM (or falling back to a deterministic persona planner).
 */
export async function runTier3(options: Tier3Options): Promise<Tier3Stats> {
  const provider = resolveProvider(options.preferredProvider, options.llmEndpoint)
  const rng = new SeededRng(options.seed ^ 0x33e30003)
  const shotsDir = path.join(options.outDir, "tier3-shots")
  await mkdir(shotsDir, { recursive: true })

  let stepsExecuted = 0
  let screenshotsAttached = 0
  let anomaliesReported = 0
  const personasRun: Array<string> = []
  const screenshotPaths: Array<string> = []

  for (const persona of PERSONAS) {
    if (!options.session.isAlive()) break
    personasRun.push(persona.name)
    const history: Array<string> = []
    let lastHash = ""
    let stuckCount = 0

    for (let step = 0; step < options.stepsPerPersona; step += 1) {
      if (!options.session.isAlive()) break
      const ok = await options.session.withLock(async () => {
        let nodes: ReadonlyArray<InspectNode>
        try {
          nodes = (await options.session.client.tree()).nodes
        } catch {
          return false
        }

        const treeHash = hashTree(nodes)
        if (treeHash === lastHash) stuckCount += 1
        if (treeHash !== lastHash) {
          lastHash = treeHash
          stuckCount = 0
        }

        const shotPath = path.join(shotsDir, `${persona.name}-step-${step}.png`)
        let screenshotBase64: string | undefined
        try {
          await options.session.client.snap(shotPath)
          const bytes = new Uint8Array(await Bun.file(shotPath).arrayBuffer())
          if (bytes.byteLength > 8) {
            screenshotBase64 = Buffer.from(bytes).toString("base64")
            screenshotsAttached += 1
            screenshotPaths.push(shotPath)
          }
        } catch {
          // Non-fatal snap failure
        }

        const interactive = nodes.filter((n) => n.rect.w > 4 && n.rect.h > 4 && n.alpha > 0.1).slice(0, 35)

        const decision =
          provider.kind === "heuristic"
            ? heuristicDecision(persona, interactive, rng, stuckCount)
            : ((await askLlmDecision(provider, persona, interactive, history, screenshotBase64)) ??
              heuristicDecision(persona, interactive, rng, stuckCount))

        if (decision.anomaly && decision.anomaly.trim().length > 0) {
          anomaliesReported += 1
          options.onFinding({
            id: `gremlin-${Date.now()}-${anomaliesReported}`,
            tier: 3,
            severity: "medium",
            category: "gremlin-anomaly",
            message: `[${persona.name}] ${decision.anomaly.trim()}`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { persona: persona.name, step, treeHash, shotPath },
          })
        }

        await executeDecision(options.session, decision)
        stepsExecuted += 1
        const summary = `${decision.action}(${decision.targetId ?? decision.key ?? decision.text?.slice(0, 16) ?? ""})`
        history.push(summary)
        if (history.length > 6) history.shift()

        options.onEvent({
          tier: 3,
          actor: `gremlin:${persona.name}`,
          action: decision.action,
          payload: {
            targetId: decision.targetId,
            key: decision.key,
            text: decision.text,
            dy: decision.dy,
            screenshotAttached: Boolean(screenshotBase64),
          },
          outcome: decision.anomaly ? `ANOMALY:${decision.anomaly.slice(0, 80)}` : "ok",
        })
        return true
      })
      if (!ok) break
      await Bun.sleep(90)
    }
  }

  return {
    provider: provider.kind,
    personasRun,
    stepsExecuted,
    screenshotsAttached,
    screenshotPaths,
    anomaliesReported,
  }
}

async function executeDecision(session: DesktopSessionHandle, decision: GremlinDecision): Promise<void> {
  try {
    if (decision.action === "click" && decision.targetId) {
      await session.client.action(decision.targetId, "click")
    }
    if (decision.action === "double_click" && decision.targetId) {
      await session.client.action(decision.targetId, "click")
      await session.client.action(decision.targetId, "click")
    }
    if (decision.action === "type") {
      if (decision.targetId) await session.client.action(decision.targetId, "focus")
      await session.client.input([
        { kind: "text", text: decision.text ?? "gremlin" },
        { kind: "key", key: "enter" },
      ])
    }
    if (decision.action === "key") {
      await session.client.input([{ kind: "key", key: decision.key ?? "escape" }])
    }
    if (decision.action === "scroll") {
      await session.client.input([{ kind: "wheel", x: 640, y: 400, dy: decision.dy ?? 360 }])
    }
    if (decision.action === "resize") {
      await session.client.setWindow({ w: 900, h: 620 })
    }
    try {
      await session.client.clock(34)
    } catch {
      // Wall clock mode
    }
  } catch {
    // Non-fatal UI action error
  }
}

function heuristicDecision(
  persona: GremlinPersona,
  nodes: ReadonlyArray<InspectNode>,
  rng: SeededRng,
  stuckCount: number,
): GremlinDecision {
  if (stuckCount >= 3) return { action: "key", key: "escape" }

  const buttons = nodes.filter(
    (n) => (n.kind === "Button" || n.does.includes("click")) && !n.text.toLowerCase().includes("log out"),
  )
  const fields = nodes.filter((n) => n.kind === "Field" || n.does.includes("focus"))

  if (persona.style === "double-clicker") {
    if (buttons.length > 0 && rng.chance(0.7)) return { action: "double_click", targetId: rng.pick(buttons).id }
    return { action: "key", key: rng.pick(["escape", "cmd+k", "tab"]) }
  }

  if (persona.style === "edge-case") {
    if (fields.length > 0 && rng.chance(0.65)) {
      return {
        action: "type",
        targetId: rng.pick(fields).id,
        text: adversarialMessage(rng, "gremlin").slice(0, 80),
      }
    }
    if (buttons.length > 0) return { action: "click", targetId: rng.pick(buttons).id }
    return { action: "key", key: "enter" }
  }

  if (persona.style === "shortcut-maniac") {
    return { action: "key", key: rng.pick(["cmd+k", "cmd+b", "cmd+,", "escape", "tab", "shift+tab", "cmd+1", "cmd+2"]) }
  }

  if (persona.style === "layout-breaker") {
    if (rng.chance(0.45)) return { action: "resize" }
    if (fields.length > 0 && rng.chance(0.6)) {
      return { action: "type", targetId: rng.pick(fields).id, text: adversarialMessage(rng, "layout").slice(0, 140) }
    }
    return { action: "scroll", dy: rng.pick([-900, 900]) }
  }

  const roll = rng.next()
  if (roll < 0.35) return { action: "scroll", dy: rng.pick([-600, 600, 1200]) }
  if (roll < 0.55) return { action: "resize" }
  if (buttons.length > 0) return { action: "click", targetId: rng.pick(buttons).id }
  return { action: "key", key: "cmd+k" }
}

const GremlinDecisionSchema = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.Literals(["click", "double_click", "type", "key", "scroll", "resize"]),
    targetId: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    key: Schema.optional(Schema.String),
    dy: Schema.optional(Schema.Number),
    anomaly: Schema.optional(Schema.String),
  }),
)

const decodeGremlinDecision = Schema.decodeUnknownOption(GremlinDecisionSchema)

async function askLlmDecision(
  provider: Exclude<ResolvedProvider, { readonly kind: "heuristic" }>,
  persona: GremlinPersona,
  nodes: ReadonlyArray<InspectNode>,
  history: ReadonlyArray<string>,
  screenshotBase64?: string,
): Promise<GremlinDecision | null> {
  const compactTree = nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    text: n.text.slice(0, 40),
    value: n.value.slice(0, 24),
    does: n.does,
  }))
  const prompt = [
    `You are an adversarial QA gremlin persona: "${persona.name}".`,
    `Goal: ${persona.goal}`,
    `Recent actions: ${history.join(" -> ") || "none"}`,
    `Visible UI nodes: ${JSON.stringify(compactTree)}`,
    `Respond ONLY with a single JSON object matching: {"action":"click"|"double_click"|"type"|"key"|"scroll"|"resize","targetId"?:string,"text"?:string,"key"?:string,"dy"?:number,"anomaly"?:string}.`,
    `Inspect both the screenshot and UI tree. Set "anomaly" ONLY if you observe a real visual glitch, stuck error, or broken state.`,
  ].join("\n")

  try {
    const rawText = await callProvider(provider, prompt, screenshotBase64)
    if (!rawText) return null
    const match = rawText.match(/\{[\s\S]*\}/u)
    if (!match) return null
    const decoded = decodeGremlinDecision(match[0])
    return Option.isSome(decoded) ? decoded.value : null
  } catch {
    return null
  }
}

const GeminiResponseSchema = Schema.Struct({
  candidates: Schema.optional(
    Schema.Array(
      Schema.Struct({
        content: Schema.optional(
          Schema.Struct({
            parts: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
          }),
        ),
      }),
    ),
  ),
})
const AnthropicResponseSchema = Schema.Struct({
  content: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
})
const OpenAIResponseSchema = Schema.Struct({
  choices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.String) })),
      }),
    ),
  ),
})

const decodeGeminiResponse = Schema.decodeUnknownOption(GeminiResponseSchema)
const decodeAnthropicResponse = Schema.decodeUnknownOption(AnthropicResponseSchema)
const decodeOpenAIResponse = Schema.decodeUnknownOption(OpenAIResponseSchema)

async function callProvider(
  provider: Exclude<ResolvedProvider, { readonly kind: "heuristic" }>,
  prompt: string,
  screenshotBase64?: string,
): Promise<string | null> {
  const signal = AbortSignal.timeout(10_000)

  if (provider.kind === "gemini") {
    const url =
      provider.endpoint ??
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(provider.key)}`
    const parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }> = [{ text: prompt }]
    if (screenshotBase64) {
      parts.push({ inline_data: { mime_type: "image/png", data: screenshotBase64 } })
    }
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.7 },
      }),
      signal,
    })
    if (!res.ok) return null
    const decoded = decodeGeminiResponse(await res.json())
    return Option.isSome(decoded) ? (decoded.value.candidates?.[0]?.content?.parts?.[0]?.text ?? null) : null
  }

  if (provider.kind === "anthropic") {
    const url = provider.endpoint ?? "https://api.anthropic.com/v1/messages"
    const content: Array<
      { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
    > = [{ type: "text", text: prompt }]
    if (screenshotBase64) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
      })
    }
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": provider.key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-3-5-haiku-latest",
        max_tokens: 256,
        messages: [{ role: "user", content }],
      }),
      signal,
    })
    if (!res.ok) return null
    const decoded = decodeAnthropicResponse(await res.json())
    return Option.isSome(decoded) ? (decoded.value.content?.[0]?.text ?? null) : null
  }

  const url = provider.endpoint ?? "https://api.openai.com/v1/chat/completions"
  const userContent: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
    { type: "text", text: prompt },
  ]
  if (screenshotBase64) {
    userContent.push({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${screenshotBase64}` },
    })
  }
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${provider.key}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: userContent }],
    }),
    signal,
  })
  if (!res.ok) return null
  const decoded = decodeOpenAIResponse(await res.json())
  return Option.isSome(decoded) ? (decoded.value.choices?.[0]?.message?.content ?? null) : null
}
