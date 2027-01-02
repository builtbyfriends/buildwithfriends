import { AuthSubjects } from "@bwf/db/auth/subjects"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { HyperdrivePostgres } from "@bwf/db/db/hyperdrive"
import { FeatureFlags } from "@bwf/core/flag/flags"
import { User } from "@bwf/schema/user"
import type { ExecutionContext } from "@cloudflare/workers-types"
import { issuer } from "@openauthjs/openauth"
import { GoogleProvider } from "@openauthjs/openauth/provider/google"
import { Clock, Effect, Layer, Logger } from "effect"
import { emailCodes } from "./email-code-do.js"
import type { EmailCodeNamespace } from "./email-code-do.js"
import { codeEmail, EmailProvider } from "./email-provider.js"
import { GuestProvider } from "./guest-provider.js"
import { isAllowedRedirectURI } from "./policy.js"
import { issuerStorage } from "./storage.js"
import type { AuthKVNamespace } from "./storage.js"

export { EmailCodeDO } from "./email-code-do.js"

const DEFAULT_CODE_EMAIL_FROM = "signin@auth.buildwithfriends.dev"

export interface AuthEnv extends FeatureFlags.EnvLike {
  readonly APP_DOMAIN: string
  readonly AUTH_STORAGE: AuthKVNamespace
  readonly HYPERDRIVE: { readonly connectionString: string }
  readonly GOOGLE_CLIENT_ID: string
  readonly GOOGLE_CLIENT_SECRET: string
  readonly EMAIL_CODE: EmailCodeNamespace
  readonly EMAIL_FROM?: string
  readonly EMAIL: {
    send(message: {
      from: { email: string; name: string }
      to: string
      subject: string
      text: string
      html: string
    }): Promise<void>
  }
}

const GUEST_EMAIL_DOMAIN = "guest.bwf.local"

const createGuestUser = (connectionString: string, name: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        const now = yield* Clock.currentTimeMillis
        const id = User.ID.create()
        return yield* store.upsertUser({
          id,
          email: `guest+${id}@${GUEST_EMAIL_DOMAIN}`,
          name: name.trim() || "Guest",
          now,
        })
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          HyperdrivePostgres.storeLayer(connectionString),
          Logger.layer([Logger.withLeveledConsole(Logger.formatJson)]),
        ),
      ),
    ),
  )

const resolveOrCreateUser = (
  connectionString: string,
  profile: {
    readonly email: string
    readonly name?: string
    /** Typed by the person at sign-up, so it never renames an account that exists. */
    readonly newName?: string
    readonly avatarURL?: string
  },
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        const now = yield* Clock.currentTimeMillis
        const normalizedEmail = profile.email.trim().toLowerCase()
        const existing = yield* store.findUserByEmail(normalizedEmail)
        const displayName =
          profile.name?.trim() || existing?.name || profile.newName || normalizedEmail.split("@")[0] || "Member"
        return yield* store.upsertUser({
          id: existing?.id ?? User.ID.create(),
          email: existing?.email ?? normalizedEmail,
          name: displayName,
          avatarURL: profile.avatarURL ?? existing?.avatarURL,
          now,
        })
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          HyperdrivePostgres.storeLayer(connectionString),
          Logger.layer([Logger.withLeveledConsole(Logger.formatJson)]),
        ),
      ),
    ),
  )

async function fetchGoogleProfile(
  accessToken: string,
): Promise<{ readonly email: string; readonly name?: string; readonly avatarURL?: string }> {
  const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) throw new Error("Unable to fetch Google user profile.")
  const profile = await response.json<{
    readonly email?: string
    readonly email_verified?: boolean
    readonly name?: string
    readonly picture?: string
  }>()
  if (!profile.email) throw new Error("Google account did not return an email address.")
  // Users and invites are matched by email, so only an address Google has verified may sign in.
  if (profile.email_verified !== true) {
    throw new Error("Google account email address is not verified.")
  }
  return {
    email: profile.email,
    name: profile.name,
    avatarURL: profile.picture,
  }
}

function emailProvider(env: AuthEnv) {
  return EmailProvider({
    enabled: FeatureFlags.isEnabled("email-sign-in", env),
    codes: emailCodes(env.EMAIL_CODE),
    send: async (input) => {
      await env.EMAIL.send({
        from: { email: env.EMAIL_FROM || DEFAULT_CODE_EMAIL_FROM, name: "Build with Friends" },
        to: input.to,
        ...codeEmail(input.code, input.locale),
      })
    },
  })
}

const WELL_KNOWN_PATHS = new Set(["/.well-known/jwks.json", "/.well-known/oauth-authorization-server"])
const WELL_KNOWN_TTL_MS = 5 * 60 * 1000
const WELL_KNOWN_CACHE_CONTROL = "public, max-age=300"

interface CachedWellKnown {
  readonly body: string
  readonly contentType: string
  readonly expiresAt: number
}

const wellKnownCache = new Map<string, CachedWellKnown>()

function buildWellKnownResponse(entry: CachedWellKnown): Response {
  return new Response(entry.body, {
    status: 200,
    headers: {
      "content-type": entry.contentType,
      "cache-control": WELL_KNOWN_CACHE_CONTROL,
    },
  })
}

function createIssuer(env: AuthEnv) {
  return issuer({
    storage: issuerStorage(env.AUTH_STORAGE),
    subjects: AuthSubjects.subjects,
    providers: {
      google: GoogleProvider({
        clientID: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        scopes: ["openid", "email", "profile"],
      }),
      email: emailProvider(env),
      guest: GuestProvider({ codes: emailCodes(env.EMAIL_CODE) }),
    },
    // Released desktop apps name no provider and expect Google, not a page to choose on.
    select: async () => new Response(null, { status: 302, headers: { location: "/google/authorize" } }),
    allow: async (input) => isAllowedRedirectURI(input.redirectURI, env.APP_DOMAIN),
    success: async (subjectCtx, value) => {
      if (value.provider === "guest") {
        const user = await createGuestUser(env.HYPERDRIVE.connectionString, value.name)
        return subjectCtx.subject("user", {
          userID: user.id,
          email: user.email,
          name: user.name,
          avatarURL: user.avatarURL,
        })
      }
      const profile =
        value.provider === "google"
          ? await fetchGoogleProfile(value.tokenset.access)
          : { email: value.email, newName: value.name }
      const user = await resolveOrCreateUser(env.HYPERDRIVE.connectionString, profile)
      return subjectCtx.subject("user", {
        userID: user.id,
        email: user.email,
        name: user.name,
        avatarURL: user.avatarURL,
      })
    },
  })
}

function isCache(value: unknown): value is Cache {
  return (
    typeof value === "object" &&
    value !== null &&
    "match" in value &&
    typeof value.match === "function" &&
    "put" in value &&
    typeof value.put === "function"
  )
}

function edgeCache(): Cache | undefined {
  if (typeof caches === "undefined" || !("default" in caches)) return undefined
  return isCache(caches.default) ? caches.default : undefined
}

type AuthExecutionContext = Pick<ExecutionContext, "waitUntil" | "passThroughOnException" | "props">

async function handleWellKnown(request: Request, env: AuthEnv, ctx?: AuthExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const key = `${url.origin}${url.pathname}`
  const now = Date.now()
  const cached = wellKnownCache.get(key)
  if (cached && cached.expiresAt > now) return buildWellKnownResponse(cached)

  const cfCache = edgeCache()
  const cacheRequest = new Request(key, { method: "GET" })
  if (cfCache) {
    const edgeHit = await cfCache.match(cacheRequest).catch(() => undefined)
    if (edgeHit) {
      const body = await edgeHit.clone().text()
      const contentType = edgeHit.headers.get("content-type") || "application/json; charset=UTF-8"
      wellKnownCache.set(key, { body, contentType, expiresAt: now + WELL_KNOWN_TTL_MS })
      return edgeHit
    }
  }

  const response = await createIssuer(env).fetch(request, env, ctx)
  if (!response.ok) return response

  const entry: CachedWellKnown = {
    body: await response.text(),
    contentType: response.headers.get("content-type") || "application/json; charset=UTF-8",
    expiresAt: Date.now() + WELL_KNOWN_TTL_MS,
  }
  wellKnownCache.set(key, entry)
  if (cfCache) {
    const cachePut = cfCache.put(cacheRequest, buildWellKnownResponse(entry)).catch(() => {})
    if (ctx?.waitUntil) {
      ctx.waitUntil(cachePut)
    } else {
      await cachePut
    }
  }
  return buildWellKnownResponse(entry)
}

export default {
  fetch(request: Request, env: AuthEnv, ctx?: AuthExecutionContext): Promise<Response> {
    if (request.method === "GET" && WELL_KNOWN_PATHS.has(new URL(request.url).pathname)) {
      return handleWellKnown(request, env, ctx)
    }
    return Promise.resolve(createIssuer(env).fetch(request, env, ctx))
  },
}
