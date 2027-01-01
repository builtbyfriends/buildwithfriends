import { readdirSync, existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"

interface LocaleEntry {
  id: string
  tag: string
  label: string
  rtl?: boolean
  pseudo?: boolean
}

const PSEUDO_LOCALES: LocaleEntry[] = [
  { id: "en-XA", tag: "en-XA", label: "Pseudo (en-XA)", rtl: false, pseudo: true },
  { id: "ar-XB", tag: "ar-XB", label: "Pseudo RTL (ar-XB)", rtl: true, pseudo: true },
]

const ACCENT_MAP: Record<string, string> = {
  a: "å",
  b: "ƀ",
  c: "ç",
  d: "ð",
  e: "é",
  f: "ƒ",
  g: "ĝ",
  h: "ĥ",
  i: "î",
  j: "ĵ",
  k: "ķ",
  l: "ļ",
  m: "ɱ",
  n: "ñ",
  o: "ö",
  p: "ƥ",
  q: "ǫ",
  r: "ŕ",
  s: "š",
  t: "ţ",
  u: "û",
  v: "ṽ",
  w: "ŵ",
  x: "ẋ",
  y: "ý",
  z: "ž",
  A: "Å",
  B: "Ɓ",
  C: "Ç",
  D: "Ð",
  E: "É",
  F: "Ƒ",
  G: "Ĝ",
  H: "Ĥ",
  I: "Î",
  J: "Ĵ",
  K: "Ķ",
  L: "Ļ",
  M: "Ṁ",
  N: "Ñ",
  O: "Ö",
  P: "Ƥ",
  Q: "Ǫ",
  R: "Ŕ",
  S: "Š",
  T: "Ţ",
  U: "Û",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẋ",
  Y: "Ý",
  Z: "Ž",
}

const PSEUDO_FILLER = " öñé ţŵö ţĥŕéé ƒöûŕ ƒîṽé šîẋ šéṽéñ éîĝĥţ ñîñé ţéñ"
const PROTECTED_EN_XA_RE = /(\{\{[a-zA-Z0-9_]+\}\}|`[^`]+`)/g
const PLACEHOLDER_RE = /(\{\{[a-zA-Z0-9_]+\}\})/g
const MD_LINE_PREFIX_RE = /^(#{1,3} |> |\d+\. |- )(.*)$/
const MD_TABLE_SEP_RE = /^\|[\s:|-]+\|$/

function toSnake(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "_")
}

function pseudoEnXaSegment(input: string): string {
  if (input.length === 0) return ""
  const parts = input.split(PROTECTED_EN_XA_RE)
  let translatableLen = 0
  const transformed = parts
    .map((part, index) => {
      if (index % 2 === 1) return part
      translatableLen += part.length
      let out = ""
      for (const ch of part) {
        out += ACCENT_MAP[ch] ?? ch
      }
      return out
    })
    .join("")

  const extra = Math.max(1, Math.round(translatableLen * 0.35))
  let expansion: string
  if (extra === 1) {
    expansion = "ö"
  } else {
    let repeated = ""
    while (repeated.length < extra) {
      repeated += PSEUDO_FILLER
    }
    expansion = repeated.slice(0, extra).trimEnd()
  }
  return `[${transformed}${expansion}]`
}

function hasMarkdownPrefix(lines: string[]): boolean {
  return lines.some((line) => MD_LINE_PREFIX_RE.test(line) || line.startsWith("| "))
}

function pseudoEnXaTableRow(line: string): string {
  if (MD_TABLE_SEP_RE.test(line)) return line
  const inner = line.slice(1, line.endsWith("|") ? -1 : undefined)
  const cells = inner.split("|").map((cell) => {
    const trimmed = cell.trim()
    return trimmed.length === 0 ? " " : ` ${pseudoEnXaSegment(trimmed)} `
  })
  return `|${cells.join("|")}${line.endsWith("|") ? "|" : ""}`
}

function pseudoEnXa(input: string): string {
  if (input.length === 0) return ""
  if (!input.includes("\n")) return pseudoEnXaSegment(input)
  const lines = input.split("\n")
  if (!hasMarkdownPrefix(lines)) return pseudoEnXaSegment(input)
  return lines
    .map((line) => {
      if (line.trim().length === 0) return line
      if (line.startsWith("|")) return pseudoEnXaTableRow(line)
      const match = MD_LINE_PREFIX_RE.exec(line)
      if (match) return `${match[1] ?? ""}${pseudoEnXaSegment(match[2] ?? "")}`
      return pseudoEnXaSegment(line)
    })
    .join("\n")
}

function pseudoArXb(input: string): string {
  if (input.length === 0) return ""
  const parts = input.split(PLACEHOLDER_RE)
  return parts
    .map((part, index) => {
      if (part.length === 0) return ""
      if (index % 2 === 1) return part
      return `\u202E${part}\u202C`
    })
    .join("")
}

function buildPseudoDict(enDict: Record<string, string>, transform: (value: string) => string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(enDict)) {
    out[key] = transform(value)
  }
  return out
}

const ROOT = "packages/i18n"
const LOCALES_PATH = join(ROOT, "locales.json")
const LOCALES_DIR = join(ROOT, "locales")
const TS_OUT = join(ROOT, "src/generated.ts")
const BLOOD_DIR = join(ROOT, "blood/src")
const BLOOD_OUT = join(BLOOD_DIR, "catalog.blood")
const MAX_BLOOD_ARMS_PER_FILE = 620
const KEY_VARIANTS_PER_LINE = 6

function toPascal(name: string): string {
  return name
    .split(/[._-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("")
}

function escapeBloodString(value: string): string {
  return value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\t", String.raw`\t`)
    .replaceAll("$", String.raw`\$`)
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

  const sorted: Record<string, string> = {}
  for (const key of Object.keys(merged).sort()) {
    const val = merged[key]
    if (val !== undefined) sorted[key] = val
  }
  return sorted
}

function detectPluralBases(enKeys: string[]): string[] {
  const keySet = new Set(enKeys)
  const bases: string[] = []
  for (const key of enKeys) {
    if (!key.endsWith(".one")) continue
    const base = key.slice(0, -4)
    if (base.length > 0 && keySet.has(`${base}.other`)) {
      bases.push(base)
    }
  }
  return bases.sort()
}

function assertUniquePascal(names: string[], kind: string) {
  const seen = new Map<string, string>()
  for (const name of names) {
    const pascal = toPascal(name)
    const prev = seen.get(pascal)
    if (prev) {
      throw new Error(`PascalCase collision in ${kind}: "${prev}" and "${name}" both map to "${pascal}"`)
    }
    seen.set(pascal, name)
  }
}

function renderTs(
  locales: LocaleEntry[],
  enDict: Record<string, string>,
  dicts: Record<string, Record<string, string>>,
  pluralBases: string[],
): string {
  const pluralType = pluralBases.length > 0 ? pluralBases.map((base) => JSON.stringify(base)).join(" | ") : "never"

  const localesLiteral = JSON.stringify(locales, null, 2)
  const userLocalesLiteral = JSON.stringify(
    locales.filter((l) => !l.pseudo),
    null,
    2,
  )
  const enLiteral = JSON.stringify(enDict, null, 2)

  const dictEntries = locales
    .map((locale) => {
      const entries = dicts[locale.id] ?? {}
      const filtered: Record<string, string> = {}
      for (const [k, v] of Object.entries(entries)) {
        if (k in enDict) filtered[k] = v
      }
      return `  ${JSON.stringify(locale.id)}: ${JSON.stringify(filtered, null, 2).replaceAll("\n", "\n  ")}`
    })
    .join(",\n")

  return `// Generated from packages/i18n/locales.json and packages/i18n/locales/*/*.json by script/generate-i18n.ts.
// Do not edit by hand; update the locale JSON files and re-run \`bun run i18n:codegen\`.

export const LOCALES = ${localesLiteral} as const

export const USER_LOCALES = ${userLocalesLiteral} as const

export type LocaleEntry = (typeof LOCALES)[number]
export type Locale = LocaleEntry["id"]

export const EN_DICT = ${enLiteral} as const

export type I18nKey = keyof typeof EN_DICT

export type I18nPluralKey = ${pluralType}

export const DICTIONARIES: Record<Locale, Partial<Record<I18nKey, string>>> = {
${dictEntries},
}
`
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function renderBloodFiles(
  locales: LocaleEntry[],
  enDict: Record<string, string>,
  dicts: Record<string, Record<string, string>>,
  pluralBases: string[],
): Record<string, string> {
  const files: Record<string, string> = {}
  const header = `/// Generated from packages/i18n/locales.json and packages/i18n/locales/*/*.json by script/generate-i18n.ts.
/// Do not edit by hand; update the locale JSON files and re-run \`bun run i18n:codegen\`.
namespace i18n`

  const enKeys = Object.keys(enDict)
  const localeVariants = locales.map((l) => `    ${toPascal(l.id)}`).join("\n")
  const localeAllItems = locales.map((l) => `Locale.${toPascal(l.id)}`).join(", ")
  const userLocaleItems = locales.flatMap((l) => (l.pseudo ? [] : [`Locale.${toPascal(l.id)}`])).join(", ")
  const idMatches = locales.map((l) => `        Locale.${toPascal(l.id)} => "${escapeBloodString(l.id)}"`).join("\n")
  const tagMatches = locales.map((l) => `        Locale.${toPascal(l.id)} => "${escapeBloodString(l.tag)}"`).join("\n")
  const labelMatches = locales
    .map((l) => `        Locale.${toPascal(l.id)} => "${escapeBloodString(l.label)}"`)
    .join("\n")
  const rtlMatches = locales
    .map((l) => `        Locale.${toPascal(l.id)} => ${l.rtl === true ? "true" : "false"}`)
    .join("\n")
  const pseudoMatches = locales
    .map((l) => `        Locale.${toPascal(l.id)} => ${l.pseudo === true ? "true" : "false"}`)
    .join("\n")
  const fromIdMatches = locales
    .map((l) => {
      const lower = l.id.toLowerCase()
      const pattern =
        lower !== l.id ? `"${escapeBloodString(l.id)}" | "${escapeBloodString(lower)}"` : `"${escapeBloodString(l.id)}"`
      return `        ${pattern} => .Some(Locale.${toPascal(l.id)})`
    })
    .join("\n")

  const nonEnLocalesWithEntries = locales.filter((l) => {
    if (l.id === "en") return false
    const dict = dicts[l.id] ?? {}
    return Object.keys(dict).some((k) => k in enDict)
  })

  const emitLocaleChunks = (snake: string, keys: string[], dict: Record<string, string>, fallback: string): string => {
    const keyChunks = chunkArray(keys, MAX_BLOOD_ARMS_PER_FILE)
    const calls: string[] = []
    for (const [idx, chunk] of keyChunks.entries()) {
      const partNum = idx + 1
      const fnName = `t_${snake}_${partNum}`
      const arms = chunk
        .map((k) => `        Key.${toPascal(k)} => .Some("${escapeBloodString(dict[k] ?? "")}")`)
        .join("\n")
      files[`catalog_${snake}_${partNum}.blood`] = `${header}

priv fn ${fnName}(key: Key) -> Option<str> {
    match key {
${arms}
        _ => .None
    }
}
`
      calls.push(`    if ${fnName}(key) is .Some(v) { return v }`)
    }
    return `priv fn t_${snake}(key: Key) -> str {
${calls.join("\n")}
    ${fallback}
}`
  }

  const localeDispatchFns: string[] = [emitLocaleChunks("en", enKeys, enDict, '""')]
  for (const l of nonEnLocalesWithEntries) {
    const dict = dicts[l.id] ?? {}
    const translatedKeys = enKeys.filter((k) => k in dict)
    localeDispatchFns.push(emitLocaleChunks(toSnake(l.id), translatedKeys, dict, "t_en(key)"))
  }

  const dispatchArms = locales
    .map((l) => {
      if (l.id === "en") return `        Locale.${toPascal(l.id)} => t_en(key)`
      const hasFn = nonEnLocalesWithEntries.some((entry) => entry.id === l.id)
      return `        Locale.${toPascal(l.id)} => ${hasFn ? `t_${toSnake(l.id)}(key)` : "t_en(key)"}`
    })
    .join("\n")

  files["catalog.blood"] = `${header}

@derive(std.Json, Copy, Eq)
pub enum Locale {
${localeVariants}
}

pub fn Locale.id(locale: Locale) -> str {
    match locale {
${idMatches}
    }
}

pub fn Locale.tag(locale: Locale) -> str {
    match locale {
${tagMatches}
    }
}

pub fn Locale.label(locale: Locale) -> str {
    match locale {
${labelMatches}
    }
}

pub fn Locale.rtl(locale: Locale) -> bool {
    match locale {
${rtlMatches}
    }
}

pub fn Locale.is_pseudo(locale: Locale) -> bool {
    match locale {
${pseudoMatches}
    }
}

pub fn Locale.from_id(id: str) -> Option<Locale> {
    match id {
${fromIdMatches}
        _ => .None
    }
}

pub fn Locale.all() -> Vec<Locale> {
    [${localeAllItems}]
}

pub fn Locale.user_locales() -> Vec<Locale> {
    [${userLocaleItems}]
}

pub fn t(locale: Locale, key: Key) -> str {
    match locale {
${dispatchArms}
    }
}

${localeDispatchFns.join("\n\n")}
`

  const keyLines = chunkArray(
    enKeys.map((k) => toPascal(k)),
    KEY_VARIANTS_PER_LINE,
  ).map((group) => `    ${group.join(", ")}`)

  const pluralVariants = pluralBases.map((b) => `    ${toPascal(b)}`).join("\n")
  const pluralOneArms = pluralBases
    .map((b) => `        PluralKey.${toPascal(b)} => Key.${toPascal(`${b}.one`)}`)
    .join("\n")
  const pluralOtherArms = pluralBases
    .map((b) => `        PluralKey.${toPascal(b)} => Key.${toPascal(`${b}.other`)}`)
    .join("\n")

  files["catalog_keys.blood"] = `${header}

@derive(Copy, Eq)
pub enum Key {
${keyLines.join(",\n")}
}

@derive(Copy, Eq)
pub enum PluralKey {
${pluralVariants}
}

priv fn plural_key_one(key: PluralKey) -> Key {
    match key {
${pluralOneArms}
    }
}

priv fn plural_key_other(key: PluralKey) -> Key {
    match key {
${pluralOtherArms}
    }
}
`

  return files
}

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

const rawDiskLocales: unknown = await Bun.file(LOCALES_PATH).json()
const diskLocales: LocaleEntry[] = Array.isArray(rawDiskLocales) ? rawDiskLocales.filter(isLocaleEntry) : []
if (!Array.isArray(diskLocales) || diskLocales.length === 0) {
  throw new Error(`${LOCALES_PATH} must be a non-empty array of locale entries`)
}

const dicts: Record<string, Record<string, string>> = {}
for (const locale of diskLocales) {
  dicts[locale.id] = await loadLocaleDict(locale.id)
}

const enDict = dicts["en"]
if (!enDict || Object.keys(enDict).length === 0) {
  throw new Error("English locale (packages/i18n/locales/en/*.json) must define at least one key")
}

dicts["en-XA"] = buildPseudoDict(enDict, pseudoEnXa)
dicts["ar-XB"] = buildPseudoDict(enDict, pseudoArXb)

const locales: LocaleEntry[] = [...diskLocales, ...PSEUDO_LOCALES]

const enKeys = Object.keys(enDict)
const pluralBases = detectPluralBases(enKeys)

assertUniquePascal(
  locales.map((l) => l.id),
  "Locale",
)
assertUniquePascal(enKeys, "Key")
assertUniquePascal(pluralBases, "PluralKey")

await Bun.write(TS_OUT, renderTs(locales, enDict, dicts, pluralBases))

const bloodFiles = renderBloodFiles(locales, enDict, dicts, pluralBases)
for (const file of readdirSync(BLOOD_DIR)) {
  if (/^catalog(_.*)?\.blood$/.test(file) && !(file in bloodFiles)) {
    unlinkSync(join(BLOOD_DIR, file))
  }
}
for (const [name, content] of Object.entries(bloodFiles)) {
  await Bun.write(join(BLOOD_DIR, name), content)
}

console.log(
  `Generated i18n catalogs (${locales.length} locales, ${enKeys.length} keys, ${pluralBases.length} plural keys) -> ${TS_OUT}, ${BLOOD_OUT} (+${Object.keys(bloodFiles).length - 1} parts)`,
)
