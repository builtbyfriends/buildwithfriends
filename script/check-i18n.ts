import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

interface LocaleEntry {
  id: string
  tag: string
  label: string
  rtl?: boolean
}

const ROOT = "packages/i18n"
const LOCALES_PATH = join(ROOT, "locales.json")
const GLOSSARY_PATH = join(ROOT, "glossary.json")
const LOCALES_DIR = join(ROOT, "locales")
const STAMPS_DIR = join(ROOT, "stamps")
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]+)\}\}/g
const SHORT_CHROME_MAX_LEN = 30
const SHORT_CHROME_MIN_SLACK = 7
const LENGTH_EXPANSION_LIMIT = 1.45

interface GlossaryFile {
  doNotTranslate?: string[]
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

async function loadGlossary(): Promise<string[]> {
  if (!existsSync(GLOSSARY_PATH)) return []
  const raw: unknown = await Bun.file(GLOSSARY_PATH).json()
  if (typeof raw !== "object" || raw === null) return []
  const file = raw as GlossaryFile
  if (!Array.isArray(file.doNotTranslate)) return []
  return file.doNotTranslate.filter((term): term is string => typeof term === "string" && term.length > 0)
}

function containsTerm(text: string, term: string): boolean {
  const re = new RegExp(`(?<![a-zA-Z0-9])${escapeRegExp(term)}(?![a-zA-Z0-9])`)
  return re.test(text)
}

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>()
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1])
  }
  return Array.from(names).sort()
}

async function loadLocaleDict(localeId: string): Promise<Record<string, string>> {
  const dir = join(LOCALES_DIR, localeId)
  if (!existsSync(dir)) return {}

  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()

  const merged: Record<string, string> = {}
  const sources = new Map<string, string>()

  for (const file of files) {
    const filePath = join(dir, file)
    const raw: unknown = await Bun.file(filePath).json()
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`${filePath} must be a flat JSON object of string values`)
    }
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== "string") {
        throw new Error(`${filePath}: key "${key}" must map to a string`)
      }
      const existing = sources.get(key)
      if (existing) {
        throw new Error(`Duplicate i18n key "${key}" in locale "${localeId}": defined in both ${existing} and ${file}`)
      }
      sources.set(key, file)
      merged[key] = value
    }
  }

  return merged
}

async function loadStamps(localeId: string): Promise<Record<string, string>> {
  const stampPath = join(STAMPS_DIR, `${localeId}.json`)
  if (!existsSync(stampPath)) return {}
  const raw: unknown = await Bun.file(stampPath).json()
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

async function writeStamps(localeId: string, enDict: Record<string, string>, localeDict: Record<string, string>) {
  mkdirSync(STAMPS_DIR, { recursive: true })
  const next: Record<string, string> = {}
  for (const key of Object.keys(localeDict).sort()) {
    const value = enDict[key]
    if (value !== undefined) next[key] = value
  }
  const stampPath = join(STAMPS_DIR, `${localeId}.json`)
  await Bun.write(stampPath, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`Stamped ${Object.keys(next).length} keys -> ${stampPath}`)
}

const args = process.argv.slice(2)
const stamp = args.includes("--stamp")
const strict = args.includes("--strict")
const requested = args.filter((arg) => !arg.startsWith("--"))

function isLocaleEntry(value: unknown): value is LocaleEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "tag" in value &&
    typeof value.tag === "string" &&
    "label" in value &&
    typeof value.label === "string"
  )
}

const rawLocales: unknown = await Bun.file(LOCALES_PATH).json()
const locales: LocaleEntry[] = Array.isArray(rawLocales) ? rawLocales.filter(isLocaleEntry) : []
const glossaryTerms = await loadGlossary()
const validIds = new Set(locales.map((l) => l.id))
const enDict = await loadLocaleDict("en")
const enKeys = Object.keys(enDict).sort()

function resolveTargetLocales(): string[] {
  if (requested.length > 0) {
    for (const id of requested) {
      if (id === "en") throw new Error("Cannot check source locale 'en' against itself")
      if (!validIds.has(id)) throw new Error(`Unknown locale '${id}' (not in ${LOCALES_PATH})`)
    }
    return requested
  }
  if (!existsSync(LOCALES_DIR)) return []
  return readdirSync(LOCALES_DIR)
    .filter((id) => id !== "en" && validIds.has(id))
    .sort()
}

const targetLocales = resolveTargetLocales()
let totalErrors = 0

for (const localeId of targetLocales) {
  const dict = await loadLocaleDict(localeId)
  const stamps = await loadStamps(localeId)
  const errors: string[] = []
  const warnings: string[] = []
  const untranslated: string[] = []
  const stale: string[] = []

  const unknownKeys = Object.keys(dict)
    .filter((key) => !(key in enDict))
    .sort()
  for (const key of unknownKeys) {
    errors.push(`unknown key: ${key}`)
  }

  for (const key of enKeys) {
    const enValue = enDict[key]
    if (enValue === undefined) continue
    const translated = dict[key]
    if (translated === undefined) {
      untranslated.push(key)
      continue
    }
    const enParams = extractPlaceholders(enValue)
    const locParams = extractPlaceholders(translated)
    if (enParams.join(",") !== locParams.join(",")) {
      errors.push(`placeholder mismatch for ${key}: expected [${enParams.join(", ")}], got [${locParams.join(", ")}]`)
    }
    for (const term of glossaryTerms) {
      if (containsTerm(enValue, term) && !translated.includes(term)) {
        warnings.push(`glossary term "${term}" altered or missing in ${key}`)
      }
    }
    if (
      enValue.length > 0 &&
      enValue.length <= SHORT_CHROME_MAX_LEN &&
      translated.length > Math.max(enValue.length * LENGTH_EXPANSION_LIMIT, enValue.length + SHORT_CHROME_MIN_SLACK)
    ) {
      const pct = Math.round(((translated.length - enValue.length) / enValue.length) * 100)
      warnings.push(
        `length expansion +${pct}% on short chrome string ${key} (${enValue.length} -> ${translated.length} chars)`,
      )
    }
    if (!stamp && stamps[key] !== enValue) {
      const reason = stamps[key] === undefined ? "unstamped" : "stale (English changed)"
      stale.push(`${reason}: ${key}`)
    }
  }

  if (stamp) {
    if (errors.length > 0) {
      console.error(`[${localeId}] cannot stamp due to ${errors.length} structural error(s):`)
      for (const err of errors) console.error(`  - ${err}`)
      totalErrors += errors.length
      continue
    }
    await writeStamps(localeId, enDict, dict)
    continue
  }

  if (errors.length > 0) {
    console.error(`[${localeId}] ${errors.length} error(s):`)
    for (const err of errors) console.error(`  - ${err}`)
    totalErrors += errors.length
    continue
  }

  const translatedCount = Object.keys(dict).length
  if (warnings.length > 0) {
    console.warn(`[${localeId}] ${warnings.length} warning(s):`)
    for (const warning of warnings) console.warn(`  - ${warning}`)
  }
  if (untranslated.length > 0 || stale.length > 0) {
    const summary = `[${localeId}] ${translatedCount}/${enKeys.length} translated (${untranslated.length} untranslated, ${stale.length} stale/unstamped)`
    if (strict) {
      console.error(summary)
      totalErrors += untranslated.length + stale.length
    } else {
      console.log(summary)
    }
    continue
  }

  console.log(`[${localeId}] OK (${translatedCount}/${enKeys.length} keys)`)
}

if (totalErrors > 0) {
  process.exit(1)
}
