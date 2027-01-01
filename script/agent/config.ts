import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { asBoolean, asNumber, asString, isJsonObject, parseJsonObject } from "./json.ts"

export const REPO_ROOT = path.resolve(import.meta.dir, "../..")
export const AGENT_ROOT = path.join(REPO_ROOT, ".cloudflare/agent")
export const RECORDINGS_DIR = path.join(AGENT_ROOT, "recordings")

export type AgentEnvName = "local" | "test" | "live"
export type AgentToolName = "run" | "cast" | "mock" | "clock" | "reset" | "drive" | "log" | "prove" | "explore"

export interface EnvPolicy {
  readonly offline: boolean
  readonly allowLiveKeys: boolean
  readonly gatewayHost: string
  readonly tools: Record<AgentToolName, boolean>
}

export interface AgentConfig {
  readonly version: number
  readonly defaultEnv: AgentEnvName
  readonly environments: Record<AgentEnvName, EnvPolicy>
}

export interface CopyPorts {
  readonly slot: number
  readonly pg: number
  readonly auth: number
  readonly users: number
  readonly chat: number
  readonly ai: number
  readonly runner: number
  readonly gateway: number
  readonly mock: number
  readonly voiceSignal: number
  readonly voiceAudio: number
  readonly voiceAdmin: number
}

export interface CopyContext {
  readonly copy: string
  readonly env: AgentEnvName
  readonly policy: EnvPolicy
  readonly stateDir: string
  readonly ports: CopyPorts
  readonly authUrl: string
  readonly gatewayUrl: string
  readonly mockUrl: string
  readonly tlsCert: string
  readonly manifestPath: string
  readonly castPath: string
}

const LIVE_KEY_PATTERNS = [
  /^sk_live_/,
  /^pk_live_/,
  /^rk_live_/,
  /^sk-proj-/,
  /^sk-ant-/,
  /^ghp_/,
  /^github_pat_/,
  /^gho_/,
  /^ghs_/,
  /^xoxb-/,
  /^lin_api_/,
  /^AIza/,
  /^bwf_agent_/,
  /^bwf_sec_/,
]

function parseEnvPolicy(raw: ReturnType<typeof parseJsonObject>): EnvPolicy {
  const toolsObj = isJsonObject(raw.tools) ? raw.tools : {}
  return {
    offline: asBoolean(raw.offline, true),
    allowLiveKeys: asBoolean(raw.allowLiveKeys, false),
    gatewayHost: asString(raw.gatewayHost, "localhost"),
    tools: {
      run: asBoolean(toolsObj.run, false),
      cast: asBoolean(toolsObj.cast, false),
      mock: asBoolean(toolsObj.mock, false),
      clock: asBoolean(toolsObj.clock, false),
      reset: asBoolean(toolsObj.reset, false),
      drive: asBoolean(toolsObj.drive, false),
      log: asBoolean(toolsObj.log, false),
      prove: asBoolean(toolsObj.prove, false),
      explore: asBoolean(toolsObj.explore, false),
    },
  }
}

export function loadAgentConfig(): AgentConfig {
  const raw = parseJsonObject(readFileSync(path.join(REPO_ROOT, "agent.config.json"), "utf8"))
  const envs = isJsonObject(raw.environments) ? raw.environments : {}
  const defaultRaw = asString(raw.defaultEnv, "local")
  const defaultEnv: AgentEnvName = defaultRaw === "test" || defaultRaw === "live" ? defaultRaw : "local"
  return {
    version: asNumber(raw.version, 1),
    defaultEnv,
    environments: {
      local: parseEnvPolicy(isJsonObject(envs.local) ? envs.local : {}),
      test: parseEnvPolicy(isJsonObject(envs.test) ? envs.test : {}),
      live: parseEnvPolicy(isJsonObject(envs.live) ? envs.live : {}),
    },
  }
}

export function resolveEnvName(flag?: string): AgentEnvName {
  const raw = flag || process.env.BWF_AGENT_ENV || loadAgentConfig().defaultEnv
  if (raw === "local" || raw === "test" || raw === "live") return raw
  throw new AgentError(`Unknown env "${raw}"`, "Use --env local | test | live")
}

export function assertToolAllowed(env: AgentEnvName, tool: AgentToolName): EnvPolicy {
  const policy = loadAgentConfig().environments[env]
  if (!policy.tools[tool]) {
    throw new AgentError(
      `Tool "${tool}" is disabled in env "${env}" (agent.config.json)`,
      "Switch to --env local or --env test",
    )
  }
  return policy
}

export function assertNotLiveKey(key: string, label: string, policy: EnvPolicy): void {
  if (policy.allowLiveKeys) return
  if (LIVE_KEY_PATTERNS.some((re) => re.test(key.trim()))) {
    throw new AgentError(
      `Refused live key for ${label} in non-live env`,
      "Pass a test/sandbox key or keep mock mode in fake",
    )
  }
}

export function slotForCopy(copy: string): number {
  if (copy === "default") return 0
  ensureDir(AGENT_ROOT)
  const slotsPath = path.join(AGENT_ROOT, ".slots.json")
  const raw = existsSync(slotsPath) ? parseJsonObject(readFileSync(slotsPath, "utf8")) : {}
  const map: Record<string, number> = {}
  const used = new Set<number>([0])
  for (const [k, v] of Object.entries(raw)) {
    const n = asNumber(v, -1)
    if (n > 0) {
      map[k] = n
      used.add(n)
    }
  }
  const existing = map[copy]
  if (existing !== undefined) return existing
  let hash = 0
  for (let i = 0; i < copy.length; i++) hash = (hash * 31 + copy.charCodeAt(i)) >>> 0
  let candidate = (hash % 39) + 1
  for (let step = 0; step < 39 && used.has(candidate); step++) {
    candidate = (candidate % 39) + 1
  }
  map[copy] = candidate
  writeFileSync(slotsPath, JSON.stringify(map, null, 2))
  return candidate
}

export function getCopyContext(copy = "default", envFlag?: string): CopyContext {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(copy)) {
    throw new AgentError(`Invalid copy name "${copy}"`, "Use 1-32 chars: [a-zA-Z0-9_-]")
  }
  const env = resolveEnvName(envFlag)
  const policy = loadAgentConfig().environments[env]
  const slot = slotForCopy(copy)
  const off = slot * 100
  const ports: CopyPorts = {
    slot,
    pg: 54329 + off,
    auth: 5173 + off,
    users: 5181 + off,
    chat: 5182 + off,
    ai: 5183 + off,
    runner: 5184 + off,
    gateway: 8787 + off,
    mock: 5190 + off,
    voiceSignal: 7880 + off,
    voiceAudio: 50000 + off,
    voiceAdmin: 50080 + off,
  }
  const stateDir = path.join(AGENT_ROOT, copy)
  return {
    copy,
    env,
    policy,
    stateDir,
    ports,
    authUrl: `http://localhost:${ports.auth}`,
    gatewayUrl: `https://localhost:${ports.gateway}`,
    mockUrl: `http://127.0.0.1:${ports.mock}`,
    tlsCert: path.join(stateDir, "tls.crt"),
    manifestPath: path.join(stateDir, "manifest.json"),
    castPath: path.join(stateDir, "cast.json"),
  }
}

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

export class AgentError extends Error {
  readonly next: string
  constructor(message: string, next: string) {
    super(message)
    this.next = next
  }
}

export function emitOutput(data: object, asJson: boolean, textLines?: ReadonlyArray<string>): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (textLines) {
    for (const line of textLines) console.log(line)
    return
  }
  console.log(JSON.stringify(data, null, 2))
}
