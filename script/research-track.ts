#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"

type ResearchRun = {
  id: string
  at: string
  skill: string
  size: number
  topic: string
  lenses: number[]
  wall_s: number
  unique_approaches: number
  redundant_agents: number
  gems: number
  useful?: number
  notes?: string
}

const BUCKETS = [4, 8, 12, 20] as const

const LENSES: { id: number; group: "practical" | "academic"; name: string }[] = [
  { id: 1, group: "practical", name: "Production engineering blogs" },
  { id: 2, group: "practical", name: "Open-source implementations" },
  { id: 3, group: "practical", name: "Practitioner war stories" },
  { id: 4, group: "practical", name: "Reverse-engineering and teardowns" },
  { id: 5, group: "practical", name: "Adjacent industries" },
  { id: 6, group: "practical", name: "Classic and historical systems" },
  { id: 7, group: "practical", name: "Cloud, edge, and durable execution" },
  { id: 8, group: "practical", name: "Local-first and client-side" },
  { id: 9, group: "practical", name: "Postmortems and failure modes" },
  { id: 10, group: "practical", name: "Minimalist and brute-force" },
  { id: 11, group: "academic", name: "Foundational papers and textbooks" },
  { id: 12, group: "academic", name: "Recent frontier papers" },
  { id: 13, group: "academic", name: "Programming language theory and formal methods" },
  { id: 14, group: "academic", name: "Systems and distributed-systems literature" },
  { id: 15, group: "academic", name: "Human-computer interaction and collaboration research" },
  { id: 16, group: "academic", name: "Multi-agent and control theory" },
  { id: 17, group: "academic", name: "Security and capability systems" },
  { id: 18, group: "academic", name: "Algorithms and theoretical bounds" },
  { id: 19, group: "academic", name: "Game theory, queuing, and operations research" },
  { id: 20, group: "academic", name: "Paradigm inversion" },
]

const LOG_PATH = process.env.BWF_RESEARCH_LOG ?? join(homedir(), ".bwf", "research-runs.jsonl")
const [cmd, ...rest] = process.argv.slice(2)

if (cmd === "pick") runPick(rest)
else if (cmd === "log") runLog(rest)
else if (cmd === "report") runReport()
else {
  console.log(`Usage:
  bun script/research-track.ts pick [--size 4|8|12|20]
  bun script/research-track.ts log --id <id> --skill <name> --size <n> --topic <text> --unique <n> --redundant <n> --gems <n> --wall-s <sec> [--lenses 1,2,...] [--useful 1-5] [--notes <text>]
  bun script/research-track.ts report`)
  process.exit(cmd === "-h" || cmd === "--help" ? 0 : 1)
}

function parseResearchRun(value: unknown): ResearchRun | undefined {
  if (typeof value !== "object" || value === null) return undefined
  if (
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("at" in value) ||
    typeof value.at !== "string" ||
    !("skill" in value) ||
    typeof value.skill !== "string" ||
    !("size" in value) ||
    typeof value.size !== "number" ||
    !("topic" in value) ||
    typeof value.topic !== "string" ||
    !("lenses" in value) ||
    !Array.isArray(value.lenses) ||
    !("wall_s" in value) ||
    typeof value.wall_s !== "number" ||
    !("unique_approaches" in value) ||
    typeof value.unique_approaches !== "number" ||
    !("redundant_agents" in value) ||
    typeof value.redundant_agents !== "number" ||
    !("gems" in value) ||
    typeof value.gems !== "number"
  ) {
    return undefined
  }
  const lenses = value.lenses.filter((item): item is number => typeof item === "number")
  return {
    id: value.id,
    at: value.at,
    skill: value.skill,
    size: value.size,
    topic: value.topic,
    lenses,
    wall_s: value.wall_s,
    unique_approaches: value.unique_approaches,
    redundant_agents: value.redundant_agents,
    gems: value.gems,
    ...("useful" in value && typeof value.useful === "number" ? { useful: value.useful } : null),
    ...("notes" in value && typeof value.notes === "string" ? { notes: value.notes } : null),
  }
}

function readRuns(): ResearchRun[] {
  if (!existsSync(LOG_PATH)) return []
  return readFileSync(LOG_PATH, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = parseResearchRun(JSON.parse(line))
        return parsed ? [parsed] : []
      } catch {
        return []
      }
    })
}

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const a = out[i]
    const b = out[j]
    if (a !== undefined && b !== undefined) {
      out[i] = b
      out[j] = a
    }
  }
  return out
}

function pickBalancedSize(runs: ResearchRun[]): number {
  const counts = new Map<number, number>(BUCKETS.map((b) => [b, 0]))
  for (const r of runs) {
    if (counts.has(r.size)) counts.set(r.size, (counts.get(r.size) ?? 0) + 1)
  }
  const minCount = Math.min(...counts.values())
  const candidates = BUCKETS.filter((b) => counts.get(b) === minCount)
  return candidates[Math.floor(Math.random() * candidates.length)] ?? BUCKETS[0]
}

function pickStratifiedLenses(size: number) {
  if (size >= LENSES.length) return LENSES
  const practical = shuffle(LENSES.filter((l) => l.group === "practical"))
  const academic = shuffle(LENSES.filter((l) => l.group === "academic"))
  const pCount = Math.ceil(size / 2)
  const aCount = size - pCount
  return [...practical.slice(0, pCount), ...academic.slice(0, aCount)].sort((a, b) => a.id - b.id)
}

function runPick(args: string[]) {
  const parsed = parseArgs({
    args,
    options: { size: { type: "string" } },
    strict: true,
  })
  const runs = readRuns()
  const explicit = parsed.values.size ? Number(parsed.values.size) : undefined
  const size =
    explicit && Number.isFinite(explicit) && explicit >= 1 ? Math.min(20, Math.floor(explicit)) : pickBalancedSize(runs)
  const lenses = pickStratifiedLenses(size)
  const id = `res_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  console.log(
    JSON.stringify(
      {
        id,
        started_at: new Date().toISOString(),
        size,
        mode: explicit ? "explicit" : "balanced_random",
        prior_runs: runs.length,
        lenses,
      },
      null,
      2,
    ),
  )
}

function runLog(args: string[]) {
  const parsed = parseArgs({
    args,
    options: {
      id: { type: "string" },
      skill: { type: "string", default: "wide-research" },
      size: { type: "string" },
      topic: { type: "string" },
      lenses: { type: "string", default: "" },
      unique: { type: "string" },
      redundant: { type: "string", default: "0" },
      gems: { type: "string", default: "0" },
      "wall-s": { type: "string", default: "0" },
      useful: { type: "string" },
      notes: { type: "string" },
    },
    strict: true,
  })
  const v = parsed.values
  if (!v.id || !v.size || !v.topic || !v.unique) {
    console.error("Missing required flags: --id, --size, --topic, --unique")
    process.exit(1)
  }
  const entry: ResearchRun = {
    id: v.id,
    at: new Date().toISOString(),
    skill: v.skill,
    size: Number(v.size),
    topic: v.topic,
    lenses: v.lenses
      ? v.lenses
          .split(",")
          .map((s) => Number(s.trim()))
          .filter(Number.isFinite)
      : [],
    wall_s: Number(v["wall-s"]),
    unique_approaches: Number(v.unique),
    redundant_agents: Number(v.redundant),
    gems: Number(v.gems),
    ...(v.useful ? { useful: Number(v.useful) } : null),
    ...(v.notes ? { notes: v.notes } : null),
  }
  mkdirSync(dirname(LOG_PATH), { recursive: true })
  appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n")
  console.log(
    `Logged ${entry.id} (size=${entry.size}, unique=${entry.unique_approaches}, gems=${entry.gems}) -> ${LOG_PATH}`,
  )
}

function runReport() {
  const runs = readRuns()
  if (runs.length === 0) {
    console.log(`No research runs logged yet (${LOG_PATH}).`)
    return
  }
  const bySize = new Map<number, ResearchRun[]>()
  for (const r of runs) {
    const list = bySize.get(r.size) ?? []
    list.push(r)
    bySize.set(r.size, list)
  }
  console.log(`Research Swarm Report (${runs.length} runs in ${LOG_PATH})\n`)
  console.log("Size | Runs | Avg Wall(s) | Avg Unique | Unique/Agent | Redundant% | Avg Gems | Avg Useful")
  console.log("-----+------+-------------+------------+--------------+------------+----------+-----------")
  for (const [size, list] of [...bySize.entries()].sort((a, b) => a[0] - b[0])) {
    const n = list.length
    const avgWall = list.reduce((s, r) => s + r.wall_s, 0) / n
    const avgUnique = list.reduce((s, r) => s + r.unique_approaches, 0) / n
    const uniquePerAgent = avgUnique / size
    const redundantPct = (list.reduce((s, r) => s + r.redundant_agents / size, 0) / n) * 100
    const avgGems = list.reduce((s, r) => s + r.gems, 0) / n
    const rated = list.filter((r) => r.useful !== undefined)
    const avgUseful = rated.length ? (rated.reduce((s, r) => s + (r.useful ?? 0), 0) / rated.length).toFixed(1) : "-"
    console.log(
      `${String(size).padStart(4)} | ${String(n).padStart(4)} | ${avgWall.toFixed(0).padStart(11)} | ${avgUnique.toFixed(1).padStart(10)} | ${uniquePerAgent.toFixed(2).padStart(12)} | ${(redundantPct.toFixed(0) + "%").padStart(10)} | ${avgGems.toFixed(1).padStart(8)} | ${String(avgUseful).padStart(10)}`,
    )
  }
}
