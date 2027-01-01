export * as FeatureFlags from "./flags.js"

/** The `BWF_FLAGS` token that enables all flags in production unless negated, e.g. `all,-email-sign-in`. */
export const wildcard = "all"

/**
 * Single repository-wide feature flag registry.
 * Every flag is forced ON in development (`local` / `dev`) and defaults to OFF in production (`prod`)
 * unless enabled via `BWF_FLAGS`.
 */
export const registry = {
  "email-sign-in": "Sign in to BWF with a six-digit code sent by email, next to Google.",
  "braid-gate-chats": "Show scrubbed agent conversations from Braid Gate on the Changes page.",
} as const satisfies Record<string, string>

export type Key = keyof typeof registry
export type Channel = "local" | "dev" | "prod"

export interface State {
  readonly enabled: boolean
  /** Where `enabled` came from: forced on in dev, set via `BWF_FLAGS`, or default. */
  readonly source: "dev" | "env" | "default"
}

export interface EnvLike {
  readonly BWF_FLAGS?: string
  readonly BWF_ENV?: string
  readonly CF_VERSION_METADATA?: { readonly id?: string }
}

export interface EvalOptions {
  readonly raw?: string
  readonly channel?: Channel
}

/** Flags that stay off outside `local` and `dev`, regardless of `BWF_FLAGS`. */
export const localOnly: ReadonlySet<Key> = new Set()

const isDevChannel = (channel: Channel) => channel === "local" || channel === "dev"

/**
 * Detects the runtime channel from a Worker or process env.
 * Cloudflare Workers bind `CF_VERSION_METADATA` whose `id` is empty in `cf dev` / Miniflare
 * and a version UUID in deployed production.
 */
export function detectChannel(env: EnvLike): Channel {
  const explicit = env.BWF_ENV?.trim().toLowerCase()
  if (explicit === "local" || explicit === "dev" || explicit === "prod") return explicit
  if (env.CF_VERSION_METADATA !== undefined) {
    return env.CF_VERSION_METADATA.id ? "prod" : "local"
  }
  return "prod"
}

function isEnvLike(input: EnvLike | EvalOptions): input is EnvLike {
  return "BWF_FLAGS" in input || "BWF_ENV" in input || "CF_VERSION_METADATA" in input
}

/**
 * Resolves every registered flag.
 * - In `local` / `dev`: every flag is forced ON (`source: "dev"`), ignoring `BWF_FLAGS`.
 * - In `prod`: `localOnly` flags stay OFF; all other flags default to OFF unless enabled in
 *   `BWF_FLAGS` (`<key>`, `-<key>`, `all`, `all,-<key>`).
 */
export function resolve(input: EnvLike | EvalOptions = {}): Record<Key, State> {
  const channel: Channel = isEnvLike(input) ? detectChannel(input) : (input.channel ?? "prod")
  const raw = isEnvLike(input) ? input.BWF_FLAGS : input.raw

  const overrides = new Map(
    (raw ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .map((item): [string, boolean] => (item.startsWith("-") ? [item.slice(1), false] : [item, true])),
  )
  const all = overrides.get(wildcard) === true
  const forcedDev = isDevChannel(channel)

  const resolveKey = (key: Key): State => {
    if (forcedDev) return { enabled: true, source: "dev" }
    if (localOnly.has(key)) return { enabled: false, source: "default" }
    const override = overrides.get(key) ?? (all ? true : undefined)
    return override !== undefined ? { enabled: override, source: "env" } : { enabled: false, source: "default" }
  }

  return {
    "email-sign-in": resolveKey("email-sign-in"),
    "braid-gate-chats": resolveKey("braid-gate-chats"),
  }
}

export function isEnabled(key: Key, input: EnvLike | EvalOptions = {}): boolean {
  return resolve(input)[key].enabled
}
