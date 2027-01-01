import { DICTIONARIES, EN_DICT, LOCALES, USER_LOCALES } from "./generated.js"
import type { I18nKey, I18nPluralKey, Locale, LocaleEntry } from "./generated.js"

export { DICTIONARIES, EN_DICT, LOCALES, USER_LOCALES }
export type { I18nKey, I18nPluralKey, Locale, LocaleEntry }

export const LOCALE_COOKIE = "bwf_locale"
export const LOCALE_HEADER = "x-bwf-locale"

export type Params = Record<string, string | number>

const LOCALE_MAP = new Map<Locale, LocaleEntry>(LOCALES.map((entry) => [entry.id, entry]))

export function label(locale: Locale): string {
  return LOCALE_MAP.get(locale)?.label ?? "English"
}

export function tag(locale: Locale): string {
  return LOCALE_MAP.get(locale)?.tag ?? "en"
}

export function dir(locale: Locale): "ltr" | "rtl" {
  const entry = LOCALE_MAP.get(locale)
  return entry && "rtl" in entry && entry.rtl ? "rtl" : "ltr"
}

export function isPseudoLocale(locale: Locale): boolean {
  const entry = LOCALE_MAP.get(locale)
  return Boolean(entry && "pseudo" in entry && entry.pseudo)
}

export function parseLocale(value: string | null | undefined): Locale | undefined {
  if (!value) return undefined
  const normalized = value.trim().toLowerCase().replace(/\..*$/, "").replace(/@.*$/, "").replaceAll("_", "-")
  if (!normalized) return undefined

  for (const entry of LOCALES) {
    if (entry.id.toLowerCase() === normalized || entry.tag.toLowerCase() === normalized) return entry.id
  }

  if (
    normalized === "zh-hant" ||
    normalized.startsWith("zh-tw") ||
    normalized.startsWith("zh-hk") ||
    normalized.startsWith("zh-mo")
  ) {
    return "zht"
  }
  if (normalized.startsWith("zh")) return "zh"
  if (normalized.startsWith("pt")) return "br"
  if (normalized.startsWith("nb") || normalized.startsWith("nn") || normalized.startsWith("no")) return "no"

  const base = normalized.split("-")[0]
  if (!base) return undefined
  for (const entry of LOCALES) {
    if (entry.id === base) return entry.id
  }
  return undefined
}

export function detectLocale(headerOrEnv: string | null | undefined): Locale {
  if (!headerOrEnv) return "en"
  const candidates = headerOrEnv
    .split(",")
    .map((part, index) => {
      const segments = part.trim().split(";")
      const rawTag = segments[0]?.trim() ?? ""
      const qParam = segments.find((segment) => segment.trim().startsWith("q="))
      const parsedQ = qParam ? Number.parseFloat(qParam.trim().slice(2)) : 1
      const q = Number.isNaN(parsedQ) ? 0 : parsedQ
      return { rawTag, q, index }
    })
    .filter((entry) => entry.rawTag.length > 0 && entry.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index))

  for (const candidate of candidates) {
    const matched = parseLocale(candidate.rawTag)
    if (matched) return matched
  }
  return "en"
}

export function resolveTemplate(text: string, params?: Params): string {
  if (!params) return text
  return text.replaceAll(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, name: string) => {
    const value = params[name]
    if (value === undefined) return match
    return String(value)
  })
}

export function t(locale: Locale, key: I18nKey, params?: Params): string {
  const value = DICTIONARIES[locale]?.[key] ?? EN_DICT[key]
  return resolveTemplate(value, params)
}

export function plural(locale: Locale, key: I18nPluralKey, count: number, params?: Params): string {
  const suffix = count === 1 ? "one" : "other"
  const fullKey = `${key}.${suffix}` as I18nKey
  return t(locale, fullKey, { ...params, count })
}
