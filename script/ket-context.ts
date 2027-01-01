import { readdirSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

interface ChatTurn {
  readonly id: string
  readonly parentTurnId: string | null
  readonly role: "user" | "assistant" | "tool"
  readonly text: string
  readonly toolName?: string
  readonly ts: string
}

interface EntityAttribution {
  readonly file: string
  readonly entity: string
  readonly startLine: number
  readonly endLine: number
  readonly turnId: string
}

interface ChatBundleInput {
  readonly sessionId: string
  readonly agent: string
  readonly intent: string
  readonly turns: ReadonlyArray<ChatTurn>
  readonly entityMap: ReadonlyArray<EntityAttribution>
}

interface RawTurn {
  readonly role: "user" | "assistant" | "tool"
  readonly text: string
  readonly toolName?: string
  readonly ts: string
}

const MAX_TURNS = 80
const MAX_TURN_TEXT_CHARS = 4000
const MAX_ENTITY_ENTRIES = 200

const LOCAL_SECRET_RULES: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
    replacement: "<REDACTED:PEM>",
  },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/gu, replacement: "<REDACTED:AWS>" },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, replacement: "<REDACTED:GITHUB>" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, replacement: "<REDACTED:GITHUB>" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/gu, replacement: "<REDACTED:SLACK>" },
  { pattern: /\b(?:sk|rk)_(?:live|test|proj|ant)[-_A-Za-z0-9]{16,}\b/gu, replacement: "<REDACTED:APIKEY>" },
  { pattern: /\bsk-[A-Za-z0-9_-]{24,}\b/gu, replacement: "<REDACTED:APIKEY>" },
  { pattern: /(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu, replacement: "$1<REDACTED:BEARER>" },
  { pattern: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/giu, replacement: "$1<REDACTED:PASSWORD>$2" },
  {
    pattern: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=)[^\s"'`]{8,}/gu,
    replacement: "$1<REDACTED:ENV>",
  },
]

function scrubSecrets(text: string): string {
  return LOCAL_SECRET_RULES.reduce((acc, rule) => acc.replaceAll(rule.pattern, rule.replacement), text)
}

function flagValue(argv: ReadonlyArray<string>, name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index === -1 || index + 1 >= argv.length) return undefined
  return argv[index + 1]
}

function runGit(root: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) return ""
  return new TextDecoder().decode(proc.stdout)
}

function clampText(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_TURN_TEXT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_TURN_TEXT_CHARS)}\n... [truncated]`
}

function stripUserRequestTags(text: string): string {
  return text.replaceAll(/<\/?USER_REQUEST>/gu, "").trim()
}

function extractSymbolName(header: string): string | undefined {
  const cleaned = header.trim()
  if (cleaned.length === 0) return undefined
  const patterns = [
    /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/u,
    /\b(?:pub\s+|priv\s+)?fn\s+([A-Za-z_][A-Za-z0-9_.:]*)/u,
    /\b(?:export\s+)?(?:class|interface|type|enum|struct|trait|impl)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u,
    /\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/u,
    /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/u,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(cleaned)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function findEnclosingSymbol(fileLines: ReadonlyArray<string>, startLine: number): string | undefined {
  const maxIndex = Math.min(fileLines.length - 1, Math.max(0, startLine - 1))
  const minIndex = Math.max(0, maxIndex - 120)
  for (let i = maxIndex; i >= minIndex; i -= 1) {
    const line = fileLines[i]
    if (!line) continue
    const symbol = extractSymbolName(line)
    if (symbol) return symbol
  }
  return undefined
}

async function extractEntityMap(
  root: string,
  base: string,
  head: string,
  turns: ReadonlyArray<ChatTurn>,
): Promise<ReadonlyArray<EntityAttribution>> {
  const diffRange = base.length > 0 ? `${base}..${head}` : `${head}^..${head}`
  const diff = runGit(root, ["diff", "-U0", "--no-color", diffRange])
  if (diff.trim().length === 0) return []

  const fileLineCache = new Map<string, ReadonlyArray<string>>()
  const readLines = async (relFile: string): Promise<ReadonlyArray<string>> => {
    const cached = fileLineCache.get(relFile)
    if (cached) return cached
    const file = Bun.file(path.join(root, relFile))
    const lines = (await file.exists()) ? (await file.text()).split("\n") : []
    fileLineCache.set(relFile, lines)
    return lines
  }

  /** The last message that names the file, or that was followed by a tool that does. */
  const pickTurnId = (relFile: string): string => {
    for (const name of [relFile, path.basename(relFile)]) {
      const at = turns.findLastIndex((turn) => turn.text.includes(name))
      if (at === -1) continue
      return (turns.slice(0, at + 1).findLast((turn) => turn.role !== "tool") ?? turns[at])?.id ?? "t1"
    }
    return turns.at(-1)?.id ?? "t1"
  }

  const entries: Array<EntityAttribution> = []
  const seen = new Set<string>()
  let currentFile = ""

  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length).trim()
      continue
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = ""
      continue
    }
    if (!currentFile || !line.startsWith("@@ ")) continue
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$/u.exec(line)
    if (!match?.[1]) continue

    const rawStart = Number.parseInt(match[1], 10)
    const rawCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1
    const startLine = Math.max(1, rawStart)
    const endLine = rawCount === 0 ? startLine : startLine + rawCount - 1
    const header = match[3] ?? ""
    const lines = await readLines(currentFile)
    const entity = extractSymbolName(header) ?? findEnclosingSymbol(lines, startLine) ?? path.basename(currentFile)
    const turnId = pickTurnId(currentFile)
    const dedupeKey = `${currentFile}:${entity}:${startLine}:${endLine}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    entries.push({ file: currentFile, entity, startLine, endLine, turnId })
    if (entries.length >= MAX_ENTITY_ENTRIES) break
  }

  return entries
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function parseJsonObject(line: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed
    }
    return undefined
  } catch {
    return undefined
  }
}

function parseAntigravityTranscript(raw: string): ReadonlyArray<RawTurn> {
  const turns: Array<RawTurn> = []
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parsed = parseJsonObject(trimmed)
    if (!parsed) continue
    const createdAt = "created_at" in parsed && typeof parsed.created_at === "string" ? parsed.created_at : undefined
    const ts = createdAt && createdAt.length > 0 ? createdAt : new Date().toISOString()
    const type = "type" in parsed && typeof parsed.type === "string" ? parsed.type : undefined
    const content = "content" in parsed && typeof parsed.content === "string" ? parsed.content : undefined

    if (type === "USER_INPUT" && content !== undefined) {
      const text = clampText(stripUserRequestTags(content))
      if (text.length > 0) turns.push({ role: "user", text, ts })
      continue
    }

    if (type === "PLANNER_RESPONSE") {
      const resp = "response" in parsed && typeof parsed.response === "string" ? parsed.response : undefined
      const thinking = "thinking" in parsed && typeof parsed.thinking === "string" ? parsed.thinking : undefined
      const response =
        resp && resp.trim().length > 0
          ? resp
          : content && content.trim().length > 0
            ? content
            : thinking && thinking.trim().length > 0
              ? thinking
              : ""
      const text = clampText(response)
      if (text.length > 0) turns.push({ role: "assistant", text, ts })
      continue
    }

    if (type === "GENERIC" && content !== undefined) {
      const text = clampText(content)
      if (text.length > 0 && text !== "OK") {
        turns.push({ role: "tool", toolName: "tool", text, ts })
      }
    }
  }
  return turns
}

/** Tools add these to what a person writes. */
const ADDED_BY_TOOLS = /<(system-reminder|local-command-[a-z]+|command-[a-z]+|task-notification)>[\s\S]*?<\/\1>/gu

/** What was said, apart from what a tool was asked and what it printed. */
function readClaudeContent(content: unknown): { readonly said: string; readonly tool: string; readonly name: string } {
  if (typeof content === "string") return { said: content.replaceAll(ADDED_BY_TOOLS, ""), tool: "", name: "" }
  if (!isUnknownArray(content)) return { said: "", tool: "", name: "" }
  const said: Array<string> = []
  const tool: Array<string> = []
  let name = ""
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    const blockType = "type" in block && typeof block.type === "string" ? block.type : undefined
    const blockText = "text" in block && typeof block.text === "string" ? block.text : undefined
    const blockName = "name" in block && typeof block.name === "string" ? block.name : undefined
    if (blockType === "text" && blockText !== undefined) {
      said.push(blockText.replaceAll(ADDED_BY_TOOLS, ""))
    } else if (blockType === "tool_use" && blockName !== undefined) {
      name = blockName
      const inputVal: unknown = "input" in block ? block.input : undefined
      tool.push(`[tool:${blockName}] ${JSON.stringify(inputVal ?? {})}`)
    } else if (blockType === "tool_result") {
      const resContent: unknown = "content" in block ? block.content : undefined
      tool.push(typeof resContent === "string" ? resContent : JSON.stringify(resContent ?? ""))
    }
  }
  return { said: said.join("\n"), tool: tool.join("\n"), name }
}

function parseClaudeTranscript(raw: string): ReadonlyArray<RawTurn> {
  const turns: Array<RawTurn> = []
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parsed = parseJsonObject(trimmed)
    if (!parsed) continue
    const role = "type" in parsed && typeof parsed.type === "string" ? parsed.type : undefined
    if (role !== "user" && role !== "assistant") continue
    if (
      ("isMeta" in parsed && Boolean(parsed.isMeta)) ||
      ("isSidechain" in parsed && Boolean(parsed.isSidechain)) ||
      ("isCompactSummary" in parsed && Boolean(parsed.isCompactSummary))
    ) {
      continue
    }
    const rawMessage: unknown = "message" in parsed ? parsed.message : undefined
    if (!rawMessage || typeof rawMessage !== "object") continue
    const rawTs = "timestamp" in parsed && typeof parsed.timestamp === "string" ? parsed.timestamp : undefined
    const ts = rawTs && rawTs.length > 0 ? rawTs : new Date().toISOString()
    const rawContent: unknown = "content" in rawMessage ? rawMessage.content : undefined
    const { said, tool, name } = readClaudeContent(rawContent)
    const text = clampText(said)
    if (text.length > 0) turns.push({ role, text, ts })
    const output = clampText(tool)
    if (output.length > 0) turns.push({ role: "tool", text: output, toolName: name || "tool", ts })
  }
  return turns
}

function listRecentFiles(dir: string, matcher: (entryPath: string) => boolean, limit: number): ReadonlyArray<string> {
  try {
    const entries = readdirSync(dir)
      .map((name) => path.join(dir, name))
      .filter(matcher)
      .map((entryPath) => {
        try {
          return { entryPath, mtimeMs: statSync(entryPath).mtimeMs }
        } catch {
          return undefined
        }
      })
      .filter((item): item is { readonly entryPath: string; readonly mtimeMs: number } => item !== undefined)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit)
    return entries.map((item) => item.entryPath)
  } catch {
    return []
  }
}

async function discoverTranscript(
  root: string,
  explicitPath?: string,
): Promise<{ readonly agent: string; readonly turns: ReadonlyArray<RawTurn> } | undefined> {
  if (explicitPath) {
    const file = Bun.file(explicitPath)
    if (await file.exists()) {
      const raw = await file.text()
      const agy = parseAntigravityTranscript(raw)
      if (agy.length > 0) return { agent: "antigravity", turns: agy }
      const claude = parseClaudeTranscript(raw)
      if (claude.length > 0) return { agent: "claude-code", turns: claude }
    }
  }

  const home = os.homedir()
  const rootName = path.basename(root)

  // 1. Antigravity transcripts: ~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl
  // Prefer an exact worktree path match; fall back only to a distinctive worktree directory name.
  const agyBrainDir = path.join(home, ".gemini", "antigravity", "brain")
  const brainDirs = listRecentFiles(
    agyBrainDir,
    (p) => {
      try {
        return statSync(p).isDirectory()
      } catch {
        return false
      }
    },
    15,
  )
  let fallbackAgy: ReadonlyArray<RawTurn> | undefined
  for (const dir of brainDirs) {
    const transcriptPath = path.join(dir, ".system_generated", "logs", "transcript.jsonl")
    const file = Bun.file(transcriptPath)
    if (!(await file.exists())) continue
    const raw = await file.text()
    if (raw.includes(root)) {
      const turns = parseAntigravityTranscript(raw)
      if (turns.length > 0) return { agent: "antigravity", turns }
      continue
    }
    if (fallbackAgy) continue
    if (rootName.length < 6 || !raw.includes(rootName)) continue
    const turns = parseAntigravityTranscript(raw)
    if (turns.length > 0) fallbackAgy = turns
  }
  if (fallbackAgy) return { agent: "antigravity", turns: fallbackAgy }

  // 2. Claude Code transcripts: ~/.claude/projects/<encoded-root>/*.jsonl
  const encodedRoot = root.replaceAll(/[/.]/gu, "-")
  const claudeProjectDir = path.join(home, ".claude", "projects", encodedRoot)
  const claudeLogs = listRecentFiles(claudeProjectDir, (p) => p.endsWith(".jsonl"), 5)
  for (const logPath of claudeLogs) {
    const raw = await Bun.file(logPath).text()
    const turns = parseClaudeTranscript(raw)
    if (turns.length > 0) return { agent: "claude-code", turns }
  }

  return undefined
}

function buildGitFallbackTurns(root: string, base: string, head: string, intent: string): ReadonlyArray<RawTurn> {
  const range = base.length > 0 ? `${base}..${head}` : `${head}~1..${head}`
  const log = runGit(root, ["log", "--reverse", "--format=%H%x1f%aI%x1f%an%x1f%B%x1e", range])
  const turns: Array<RawTurn> = []
  for (const record of log.split("\u001e")) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const parts = trimmed.split("\u001f")
    const sha = parts[0]?.trim() ?? ""
    const ts = parts[1]?.trim() || new Date().toISOString()
    const author = parts[2]?.trim() ?? "unknown"
    const body = parts[3]?.trim() ?? intent
    const stat = sha.length > 0 ? runGit(root, ["show", "--stat", "--format=", sha]).trim() : ""
    const text = clampText(stat.length > 0 ? `${body}\n\nFiles:\n${stat}` : body)
    turns.push({ role: "user", text: `[${author}] ${text}`, ts })
  }
  if (turns.length === 0) {
    turns.push({ role: "user", text: intent, ts: new Date().toISOString() })
  }
  return turns
}

function finalizeTurns(rawTurns: ReadonlyArray<RawTurn>): ReadonlyArray<ChatTurn> {
  const sliced = rawTurns.length > MAX_TURNS ? rawTurns.slice(rawTurns.length - MAX_TURNS) : rawTurns
  return sliced.map((turn, index) => ({
    id: `t${index + 1}`,
    parentTurnId: index === 0 ? null : `t${index}`,
    role: turn.role,
    text: scrubSecrets(turn.text),
    ...(turn.toolName ? { toolName: scrubSecrets(turn.toolName) } : null),
    ts: turn.ts,
  }))
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const root = flagValue(argv, "--root") ?? process.cwd()
  const base = flagValue(argv, "--base") ?? ""
  const head = flagValue(argv, "--head") ?? "HEAD"
  const sessionId = scrubSecrets(flagValue(argv, "--session-id") ?? `bwf-${head.slice(0, 12)}`)
  const intent = scrubSecrets(flagValue(argv, "--intent") ?? "")
  const explicitTranscript = flagValue(argv, "--transcript") ?? process.env.BWF_TRANSCRIPT_PATH

  const discovered = await discoverTranscript(root, explicitTranscript)
  const agent = discovered?.agent ?? "bwf-cli"
  const rawTurns = discovered?.turns ?? buildGitFallbackTurns(root, base, head, intent)
  const turns = finalizeTurns(rawTurns)
  const entityMap = await extractEntityMap(root, base, head, turns)

  const bundle: ChatBundleInput = {
    sessionId,
    agent,
    intent,
    turns,
    entityMap,
  }
  process.stdout.write(`${JSON.stringify(bundle)}\n`)
}

await main()
