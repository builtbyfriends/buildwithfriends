export * as SecretProviders from "./index.js"
export * from "./schema.js"
export { PROVIDER_DIRECTORY } from "./directory.js"

import { SecretCrypto } from "../crypto.js"
import { isBlockedHost } from "../gateway.js"
import { PROVIDER_DIRECTORY } from "./directory.js"
import type { ProviderCreateUrlOptions, ProviderMetadata } from "./schema.js"

export function listProviders(): ReadonlyArray<ProviderMetadata> {
  return PROVIDER_DIRECTORY
}

export function matchProviderByEnvName(envName: string): ProviderMetadata | undefined {
  const clean = envName.trim()
  if (!clean) return undefined
  const lower = clean.toLowerCase()
  return (
    PROVIDER_DIRECTORY.find((p) => p.commonEnvVars.some((e) => e.toLowerCase() === lower)) ??
    PROVIDER_DIRECTORY.find((p) => p.envPattern.test(clean))
  )
}

/**
 * Looks up a provider by exact id (`cloudflare`), display name (`Apple`), or env var name
 * (`CLOUDFLARE_API_TOKEN`, `APPLE_SIGN_CERT_P12_BASE64`, `GITHUB_TOKEN`, etc.).
 */
export function findProvider(query: string): ProviderMetadata | undefined {
  const clean = query.trim()
  if (!clean) return undefined
  const lower = clean.toLowerCase()

  const exact = PROVIDER_DIRECTORY.find(
    (p) =>
      p.id === lower || p.displayName.toLowerCase() === lower || p.commonEnvVars.some((e) => e.toLowerCase() === lower),
  )
  if (exact) return exact

  const byPattern = PROVIDER_DIRECTORY.find((p) => p.envPattern.test(clean))
  if (byPattern) return byPattern

  return PROVIDER_DIRECTORY.find(
    (p) =>
      p.id.includes(lower) ||
      p.displayName.toLowerCase().includes(lower) ||
      p.commonEnvVars.some((e) => e.toLowerCase().includes(lower)),
  )
}

/**
 * Builds a prefilled provider create URL by merging `provider.defaultCreateParams` with optional
 * caller overrides (GitHub `description`+`scopes`, Cloudflare `permissionGroupKeys`+`name`+`accountId`,
 * Stripe `name`, Slack `new_app=1`).
 */
export function buildProviderCreateURL(provider: ProviderMetadata, opts?: ProviderCreateUrlOptions): string {
  const url = new URL(provider.urls.create)
  const supported = provider.urls.createQueryParams
  const defaults = provider.defaultCreateParams

  if (defaults?.extraQuery) {
    for (const [k, v] of Object.entries(defaults.extraQuery)) {
      url.searchParams.set(k, v)
    }
  }
  if (!supported) return url.toString()

  const name = opts?.name ?? defaults?.name
  if (name) {
    if ("description" in supported) url.searchParams.set("description", name)
    else if ("name" in supported) url.searchParams.set("name", name)
  }

  if (opts?.scopes && opts.scopes.length > 0) {
    if ("scopes" in supported) {
      url.searchParams.set("scopes", opts.scopes.join(","))
    } else if ("permissionGroupKeys" in supported) {
      const groups = opts.scopes.map((raw) => {
        const [key, type] = raw.split(":")
        return { key: key ?? raw, type: type === "read" ? "read" : "edit" }
      })
      url.searchParams.set("permissionGroupKeys", JSON.stringify(groups))
    }
  } else if (defaults?.scopes && defaults.scopes.length > 0 && "scopes" in supported) {
    url.searchParams.set("scopes", defaults.scopes.join(","))
  } else if (
    defaults?.permissionGroupKeys &&
    defaults.permissionGroupKeys.length > 0 &&
    "permissionGroupKeys" in supported
  ) {
    url.searchParams.set("permissionGroupKeys", JSON.stringify(defaults.permissionGroupKeys))
  }

  if (opts?.accountId && "accountId" in supported) {
    url.searchParams.set("accountId", opts.accountId)
  }
  return url.toString()
}

export interface KeyPrefixCheck {
  readonly ok: boolean
  readonly expected?: ReadonlyArray<string>
  readonly message?: string
}

/** Validates that a raw key matches one of the provider's known prefixes (never includes the raw key in errors). */
export function validateKeyPrefix(provider: ProviderMetadata, rawValue: string): KeyPrefixCheck {
  const prefixes = provider.keyPrefixes
  if (!prefixes || prefixes.length === 0) return { ok: true }
  const trimmed = rawValue.trim()
  if (prefixes.some((prefix) => trimmed.startsWith(prefix))) return { ok: true, expected: prefixes }
  return {
    ok: false,
    expected: prefixes,
    message: `Value does not start with any expected ${provider.displayName} prefix (${prefixes.join(", ")}).`,
  }
}

export interface ProviderVerifyResult {
  readonly verified: boolean
  readonly skipped?: boolean
  readonly status?: number
  readonly message: string
}

/**
 * Verifies a raw secret directly against the provider's declarative `verifySpec` endpoint
 * without logging or returning the secret value.
 */
export async function verifyProviderSecret(
  provider: ProviderMetadata,
  rawValue: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderVerifyResult> {
  const spec = provider.verifySpec
  if (!spec) {
    return {
      verified: false,
      skipped: true,
      message: `No automated HTTP verify endpoint registered for ${provider.displayName}.`,
    }
  }

  const headers: Record<string, string> = { ...(spec.extraHeaders ?? {}) }
  if (provider.injection.mode === "header") {
    const prefix = provider.injection.prefix ?? ""
    headers[provider.injection.name] = `${prefix}${rawValue.trim()}`
  } else if (provider.injection.mode === "basic") {
    const user = provider.injection.username ?? ""
    headers.Authorization = `Basic ${btoa(`${user}:${rawValue.trim()}`)}`
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(spec.url)
  } catch {
    return { verified: false, message: `${provider.displayName} verify URL is invalid.` }
  }
  const normalizedHost = parsedUrl.hostname.toLowerCase()
  const hostAllowed = provider.allowedHosts.some((h) => h.toLowerCase() === normalizedHost)
  if (parsedUrl.protocol !== "https:" || isBlockedHost(normalizedHost) || !hostAllowed) {
    return { verified: false, message: `${provider.displayName} verify URL host is not allowed.` }
  }

  try {
    const res = await fetchImpl(parsedUrl.toString(), {
      method: spec.method,
      headers,
      redirect: "error",
      ...(spec.body ? { body: spec.body } : null),
      signal: AbortSignal.timeout(10_000),
    })
    const expected = spec.expectedStatuses ?? [200]
    if (expected.includes(res.status)) {
      if (spec.jsonOkField) {
        const parsed: unknown = await res.json().catch(() => null)
        const okVal =
          typeof parsed === "object" &&
          parsed !== null &&
          Object.entries(parsed).some(([k, v]) => k === spec.jsonOkField && v === true)
        if (!okVal) {
          return {
            verified: false,
            status: res.status,
            message: `${provider.displayName} rejected credential (${spec.jsonOkField}=false).`,
          }
        }
      } else {
        await res.body?.cancel().catch(() => {})
      }
      return { verified: true, status: res.status, message: `${provider.displayName} verified (HTTP ${res.status}).` }
    }
    await res.body?.cancel().catch(() => {})
    return {
      verified: false,
      status: res.status,
      message: `${provider.displayName} rejected credential (HTTP ${res.status}).`,
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      verified: false,
      message: SecretCrypto.scrubSecrets(`${provider.displayName} verification request failed: ${msg}`, [rawValue]),
    }
  }
}

export interface UrlCheckResult {
  readonly provider: string
  readonly kind: string
  readonly url: string
  readonly status: number
  readonly finalUrl: string
  readonly ok: boolean
  readonly cfChallenge?: boolean
}

/** Live-checks every URL across all providers (used by `terces providers --check`). */
export async function checkAllProviderURLs(fetchImpl: typeof fetch = fetch): Promise<ReadonlyArray<UrlCheckResult>> {
  const checks: Array<{ provider: string; kind: string; url: string }> = []
  for (const p of PROVIDER_DIRECTORY) {
    const seen = new Set<string>()
    const add = (kind: string, url?: string) => {
      if (!url || seen.has(url)) return
      seen.add(url)
      checks.push({ provider: p.id, kind, url })
    }
    add("management", p.urls.management)
    add("create", p.urls.create)
    if (p.urls.createQueryParams) {
      add("create+preset", buildProviderCreateURL(p))
    }
    add("revoke", p.urls.revoke)
    add("docs", p.urls.docs)
  }

  return Promise.all(
    checks.map(async (c): Promise<UrlCheckResult> => {
      try {
        const res = await fetchImpl(c.url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(12_000),
          headers: {
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            accept: "text/html,application/xhtml+xml",
          },
        })
        const text = (await res.text()).slice(0, 8192)
        const title =
          text
            .match(/<title[^>]*>([^<]*)<\/title>/iu)?.[1]
            ?.replace(/\s+/gu, " ")
            .trim() ?? ""
        const cfChallenge = res.status === 403 && title === "Just a moment..."
        const ok = cfChallenge || (res.status < 400 && !/page not found|404 not found|doesn.?t exist/iu.test(title))
        return { ...c, status: res.status, finalUrl: res.url, ok, ...(cfChallenge ? { cfChallenge: true } : null) }
      } catch {
        return { ...c, status: 0, finalUrl: "", ok: false }
      }
    }),
  )
}

export function formatProviderGuide(provider: ProviderMetadata, opts?: ProviderCreateUrlOptions): string {
  const createUrl = buildProviderCreateURL(provider, opts)
  const lines: string[] = [
    `${provider.displayName} (${provider.id}) [${provider.automationTier}]`,
    `  Env vars:   ${provider.commonEnvVars.join(", ")}`,
    `  Strategy:   ${provider.strategy} (rotate every ${provider.recommendedCadenceDays}d)`,
    `  Hosts:      ${provider.allowedHosts.join(", ")}`,
    `  Create URL: ${createUrl}`,
    `  Manage URL: ${provider.urls.management}`,
    `  Docs URL:   ${provider.urls.docs}`,
    `  Verified:   ${provider.lastVerifiedAt}`,
  ]
  if (provider.keyPrefixes && provider.keyPrefixes.length > 0) {
    lines.push(`  Prefixes:   ${provider.keyPrefixes.join(", ")}`)
  }
  if (provider.urls.createQueryParams) {
    lines.push("  URL query params:")
    for (const [k, desc] of Object.entries(provider.urls.createQueryParams)) {
      lines.push(`    ?${k}=...  ${desc}`)
    }
  }
  if (provider.manifestFlow) {
    lines.push(`  Manifest:   ${provider.manifestFlow.endpoint} (${provider.manifestFlow.summary})`)
  }
  if (provider.requiredScopes && provider.requiredScopes.length > 0) {
    lines.push("  Required scopes:")
    for (const scope of provider.requiredScopes) {
      lines.push(`    - ${scope}`)
    }
  }
  if (provider.cliCreateSpec) {
    lines.push(`  CLI create: ${provider.cliCreateSpec.command.join(" ")} (${provider.cliCreateSpec.description})`)
  } else if (provider.cliCreateCommand) {
    lines.push(`  CLI create: ${provider.cliCreateCommand}`)
  }
  lines.push("  Create steps:")
  provider.createSteps.forEach((step, idx) => lines.push(`    ${idx + 1}. ${step}`))
  lines.push("  Rotate steps:")
  provider.rotateSteps.forEach((step, idx) => lines.push(`    ${idx + 1}. ${step}`))
  lines.push("  Revoke steps:")
  provider.revokeSteps.forEach((step, idx) => lines.push(`    ${idx + 1}. ${step}`))
  if (provider.verifyCommand) {
    lines.push(`  Verify:     ${provider.verifyCommand}`)
  }
  if (provider.notes) {
    lines.push(`  Notes:      ${provider.notes}`)
  }
  return `${lines.join("\n")}\n`
}
