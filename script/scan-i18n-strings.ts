import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

interface CallRule {
  textArgs: number[]
  structArg?: { index: number; fields: string[] }
}

const RULES: Record<string, CallRule> = {
  words: { textArgs: [2] },
  paragraph: { textArgs: [2] },
  button: { textArgs: [4] },
  icon_button: { textArgs: [4] },
  select_button: { textArgs: [4] },
  switch: { textArgs: [4] },
  menu_item: { textArgs: [3] },
  dialog_title: { textArgs: [2] },
  settings_list: { textArgs: [3] },
  switch_row: { textArgs: [3, 4] },
  settings_nav_row: { textArgs: [3] },
  button_pair: { textArgs: [2, 4] },
  notice: { textArgs: [3] },
  setting: { textArgs: [], structArg: { index: 3, fields: ["title", "text"] } },
  setting_link: { textArgs: [], structArg: { index: 3, fields: ["title", "text"] } },
  confirm: { textArgs: [], structArg: { index: 3, fields: ["title", "text", "yes", "no"] } },
  confirm_frame: { textArgs: [], structArg: { index: 3, fields: ["title", "text", "yes", "no"] } },
}

const SCAN_DIRS = [
  "packages/desktop/src",
  "packages/seven/controls",
  "packages/seven/talk",
  "packages/seven/threads",
  "packages/seven/issues",
  "packages/seven/panes",
  "packages/seven/phone",
  "packages/seven/bots",
  "packages/seven/markdown",
]

const OPT_OUT_MARKER = "i18n-scan: ok"
const FN_NAMES =
  "words|paragraph|button|icon_button|select_button|switch|menu_item|dialog_title|settings_list|switch_row|settings_nav_row|button_pair|notice|setting|setting_link|confirm|confirm_frame"
const DESKTOP_CALL_RE = new RegExp(`(?:^|[^\\w.])seven\\.(${FN_NAMES})\\s*\\(`, "g")
const SEVEN_CALL_RE = new RegExp(`(?:^|[^\\w.])(?:seven\\.)?(${FN_NAMES})\\s*\\(`, "g")

interface Finding {
  file: string
  line: number
  snippet: string
}

function collectFiles(): string[] {
  const files: string[] = []
  for (const dir of SCAN_DIRS) {
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith(".blood")) continue
      if (entry.endsWith("_tests.blood")) continue
      files.push(join(dir, entry))
    }
  }
  return files
}

function isUiStringLiteral(raw: string): boolean {
  const stripped = raw.replaceAll(/\$\{[^}]*\}/g, "").trim()
  if (!/[a-zA-Z]{2,}/.test(stripped)) return false
  if (/^https?:\/\//i.test(stripped)) return false
  if (/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(stripped)) return false
  if (/^[⌘⇧⌥⌃]+[A-Za-z0-9]?$/.test(stripped)) return false
  return true
}

function readStringLiteral(source: string, start: number): { value: string; end: number } | undefined {
  if (source[start] !== '"') return undefined
  let i = start + 1
  let out = ""
  let braceDepth = 0
  while (i < source.length) {
    const ch = source.charAt(i)
    if (ch === "\\" && i + 1 < source.length) {
      out += ch + source.charAt(i + 1)
      i += 2
      continue
    }
    if (ch === "$" && source[i + 1] === "{") {
      braceDepth += 1
      out += "${"
      i += 2
      continue
    }
    if (braceDepth > 0) {
      if (ch === "{") braceDepth += 1
      else if (ch === "}") braceDepth -= 1
      out += ch
      i += 1
      continue
    }
    if (ch === '"') {
      return { value: out, end: i + 1 }
    }
    out += ch
    i += 1
  }
  return undefined
}

function splitCallArgs(
  source: string,
  openParenIdx: number,
): { args: Array<{ text: string; offset: number }>; end: number } | undefined {
  const args: Array<{ text: string; offset: number }> = []
  let i = openParenIdx + 1
  let argStart = i
  let parenDepth = 1
  let braceDepth = 0
  let bracketDepth = 0

  while (i < source.length && parenDepth > 0) {
    const ch = source.charAt(i)
    if (ch === '"') {
      const lit = readStringLiteral(source, i)
      if (!lit) return undefined
      i = lit.end
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2)
      i = close === -1 ? source.length : close + 2
      continue
    }
    if (ch === "(") parenDepth += 1
    else if (ch === ")") {
      parenDepth -= 1
      if (parenDepth === 0) {
        args.push({ text: source.slice(argStart, i), offset: argStart })
        return { args, end: i + 1 }
      }
    } else if (ch === "{") braceDepth += 1
    else if (ch === "}") braceDepth -= 1
    else if (ch === "[") bracketDepth += 1
    else if (ch === "]") bracketDepth -= 1
    else if (ch === "," && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      args.push({ text: source.slice(argStart, i), offset: argStart })
      argStart = i + 1
    }
    i += 1
  }

  return undefined
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) {
    if (source[i] === "\n") line += 1
  }
  return line
}

function isOptedOut(lines: string[], lineNum: number): boolean {
  const cur = lines[lineNum - 1] ?? ""
  if (cur.includes(OPT_OUT_MARKER)) return true
  const prev = lines[lineNum - 2] ?? ""
  return prev.includes(OPT_OUT_MARKER)
}

function isCommentedOffset(source: string, offset: number): boolean {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1
  const before = source.slice(lineStart, offset)
  return before.includes("//")
}

function findDirectStringLiteral(expr: string): string | undefined {
  const trimmed = expr.trim()
  if (!trimmed.startsWith('"')) return undefined
  const lit = readStringLiteral(trimmed, 0)
  if (!lit) return undefined
  const rest = trimmed.slice(lit.end).trim()
  if (rest.length > 0 && rest !== ".clone()") return undefined
  return lit.value
}

function scanStructFields(
  argText: string,
  argOffset: number,
  fields: string[],
): Array<{ value: string; offset: number }> {
  const hits: Array<{ value: string; offset: number }> = []
  for (const field of fields) {
    const re = new RegExp(`(?:^|[^\\w.])${field}\\s*:\\s*"`, "g")
    for (const match of argText.matchAll(re)) {
      const quoteRel = (match.index ?? 0) + match[0].length - 1
      const lit = readStringLiteral(argText, quoteRel)
      if (lit && isUiStringLiteral(lit.value)) {
        hits.push({ value: lit.value, offset: argOffset + quoteRel })
      }
    }
  }
  return hits
}

function scanFile(file: string, source: string): Finding[] {
  const lines = source.split("\n")
  const findings: Finding[] = []
  const seen = new Set<string>()
  const callRe = file.startsWith("packages/seven/") ? SEVEN_CALL_RE : DESKTOP_CALL_RE

  for (const match of source.matchAll(callRe)) {
    const fnName = match[1]
    if (!fnName) continue
    const rule = RULES[fnName]
    if (!rule) continue

    const matchStart = match.index ?? 0
    const openParenIdx = matchStart + match[0].length - 1
    if (isCommentedOffset(source, openParenIdx)) continue

    // Skip function declarations like `pub fn words(` or `fn button(`.
    const prefixStart = Math.max(0, matchStart - 12)
    const prefix = source.slice(prefixStart, matchStart + 1)
    if (/\bfn\s+$/.test(prefix)) continue

    const parsed = splitCallArgs(source, openParenIdx)
    if (!parsed) continue

    for (const argIdx of rule.textArgs) {
      const arg = parsed.args[argIdx]
      if (!arg) continue
      const literal = findDirectStringLiteral(arg.text)
      if (literal === undefined || !isUiStringLiteral(literal)) continue
      const lineNum = lineNumberAt(source, arg.offset)
      if (isOptedOut(lines, lineNum)) continue
      const key = `${file}:${lineNum}:${literal}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ file, line: lineNum, snippet: (lines[lineNum - 1] ?? "").trim() })
    }

    if (rule.structArg) {
      const arg = parsed.args[rule.structArg.index]
      if (arg) {
        for (const hit of scanStructFields(arg.text, arg.offset, rule.structArg.fields)) {
          const lineNum = lineNumberAt(source, hit.offset)
          if (isOptedOut(lines, lineNum)) continue
          const key = `${file}:${lineNum}:${hit.value}`
          if (seen.has(key)) continue
          seen.add(key)
          findings.push({ file, line: lineNum, snippet: (lines[lineNum - 1] ?? "").trim() })
        }
      }
    }
  }

  return findings
}

const files = collectFiles()
const allFindings: Finding[] = []

for (const file of files) {
  const source = await Bun.file(file).text()
  allFindings.push(...scanFile(file, source))
}

for (const finding of allFindings) {
  console.log(`${finding.file}:${finding.line}: ${finding.snippet}`)
}

const affectedFiles = new Set(allFindings.map((f) => f.file)).size
console.log(
  `\nScanned ${files.length} files: ${allFindings.length} hardcoded UI string(s) in ${affectedFiles} file(s).`,
)
if (process.argv.includes("--fail") && allFindings.length > 0) {
  process.exit(1)
}
