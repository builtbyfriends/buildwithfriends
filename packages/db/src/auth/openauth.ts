export * as OpenAuth from "./openauth.js"

import { BwfError } from "@bwf/schema/error"
import { User } from "@bwf/schema/user"
import { createClient } from "@openauthjs/openauth/client"
import { Context, Effect, Layer, Schema } from "effect"
import { subjects } from "./subjects.js"

export interface VerifiedSubject {
  readonly userID: User.ID
  readonly email: string
  readonly name: string
  readonly avatarURL?: string
}

export interface Interface {
  readonly verifyToken: (token: string) => Effect.Effect<VerifiedSubject, BwfError.UnauthorizedError>
}

export class Service extends Context.Service<Service, Interface>()("@bwf/OpenAuthVerifier") {}

export function extractBearerToken(authorization: string | null | undefined): string | undefined {
  if (!authorization) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return match?.[1]?.trim() || undefined
}

/**
 * The password of `Authorization: Basic <base64(user:password)>`. OpenCode's own client can only
 * send Basic credentials, so the desktop's tenant bridge carries the access token as the password
 * instead of in the URL. Only the tenant OpenCode route reads it; every other route keeps
 * rejecting Basic.
 */
export function extractBasicPassword(authorization: string | null | undefined): string | undefined {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization?.trim() ?? "")
  if (!match?.[1]) return undefined
  try {
    const decoded = atob(match[1])
    const colon = decoded.indexOf(":")
    return (colon === -1 ? "" : decoded.slice(colon + 1).trim()) || undefined
  } catch {
    return undefined
  }
}

/**
 * Extracts an OpenAuth access token from standard `Authorization: Bearer <token>`
 * or a raw `?auth_token=<token>` query parameter (used for WebSocket handshakes and
 * internal streaming bridges where custom headers are unavailable).
 */
export function extractRequestToken(
  authorization: string | null | undefined,
  queryAuthToken?: string | null,
): string | undefined {
  const bearer = extractBearerToken(authorization)
  if (bearer) return bearer

  const fromQuery = queryAuthToken?.trim()
  return fromQuery || undefined
}

const decodeUserID = Schema.decodeUnknownEffect(User.ID)

const WELL_KNOWN_CACHE_TTL_MS = 5 * 60 * 1000

interface CachedWellKnownResponse {
  readonly status: number
  readonly contentType: string
  readonly body: string
  readonly expiresAt: number
}

const cachedClients = new Map<string, ReturnType<typeof createClient>>()
const wellKnownResponses = new Map<string, CachedWellKnownResponse>()

async function cachedWellKnownFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const isRequest = typeof input === "object" && input !== null && "method" in input
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase()
  const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
  if (method !== "GET" || !url.includes("/.well-known/")) {
    return globalThis.fetch(input, init)
  }
  const cached = wellKnownResponses.get(url)
  if (cached && cached.expiresAt > Date.now()) {
    return new Response(cached.body, {
      status: cached.status,
      headers: { "content-type": cached.contentType },
    })
  }
  const res = await globalThis.fetch(input, init)
  if (!res.ok) return res
  const body = await res.text()
  const contentType = res.headers.get("content-type") || "application/json; charset=UTF-8"
  wellKnownResponses.set(url, {
    status: res.status,
    contentType,
    body,
    expiresAt: Date.now() + WELL_KNOWN_CACHE_TTL_MS,
  })
  return new Response(body, {
    status: res.status,
    headers: { "content-type": contentType },
  })
}

function getOrCreateClient(options: {
  readonly clientID: string
  readonly issuerURL: string
  readonly fetch?: typeof globalThis.fetch
}): ReturnType<typeof createClient> {
  const issuer = options.issuerURL.replace(/\/+$/u, "")
  if (options.fetch) {
    return createClient({ clientID: options.clientID, issuer, fetch: options.fetch })
  }
  const key = `${options.clientID}::${issuer}`
  const existing = cachedClients.get(key)
  if (existing) return existing
  const created = createClient({
    clientID: options.clientID,
    issuer,
    fetch: Object.assign(cachedWellKnownFetch, { preconnect: globalThis.fetch.preconnect }),
  })
  cachedClients.set(key, created)
  return created
}

/**
 * Verifies OpenAuth JWT access tokens statelessly at the edge using `@openauthjs/openauth/client`
 * against the issuer's cached JWKS.
 */
export const clientLayer = (options: {
  readonly clientID: string
  readonly issuerURL: string
  readonly fetch?: typeof globalThis.fetch
}) => {
  const client = getOrCreateClient(options)
  return Layer.succeed(
    Service,
    Service.of({
      verifyToken: Effect.fn("OpenAuth.verifyToken")(function* (token) {
        const verified = yield* Effect.tryPromise({
          try: () => client.verify(subjects, token),
          catch: () => new BwfError.UnauthorizedError({ message: "Unable to verify authentication token." }),
        })
        if (verified.err) {
          return yield* new BwfError.UnauthorizedError({ message: "Invalid or expired authentication token." })
        }
        const props = verified.subject.properties
        const userID = yield* decodeUserID(props.userID).pipe(
          Effect.mapError(() => new BwfError.UnauthorizedError({ message: "Invalid OpenAuth user identifier." })),
        )
        return {
          userID,
          email: props.email,
          name: props.name,
          avatarURL: props.avatarURL,
        }
      }),
    }),
  )
}

/** Signs someone in from a page of ours, with nothing kept in the browser but the caller's own cookie. */
export interface WebSignIn {
  /** Where to send the browser, and what to remember until it comes back. */
  readonly start: (
    redirectURI: string,
  ) => Effect.Effect<
    { readonly url: string; readonly state: string; readonly verifier: string },
    BwfError.ServiceUnavailableError
  >
  /** Trades the code the browser came back with for the person's access token. */
  readonly finish: (input: {
    readonly code: string
    readonly redirectURI: string
    readonly verifier: string
  }) => Effect.Effect<string, BwfError.UnauthorizedError>
}

export const webSignIn = (options: {
  readonly clientID: string
  readonly issuerURL: string
  readonly fetch?: typeof globalThis.fetch
}): WebSignIn => {
  const client = getOrCreateClient(options)
  return {
    start: Effect.fn("OpenAuth.webSignIn.start")(function* (redirectURI) {
      const { challenge, url } = yield* Effect.tryPromise({
        try: () => client.authorize(redirectURI, "code", { pkce: true, provider: "google" }),
        catch: () => new BwfError.ServiceUnavailableError({ message: "Couldn't start signing in." }),
      })
      return { url, state: challenge.state, verifier: challenge.verifier ?? "" }
    }),
    finish: Effect.fn("OpenAuth.webSignIn.finish")(function* (input) {
      const exchanged = yield* Effect.tryPromise({
        try: () => client.exchange(input.code, input.redirectURI, input.verifier),
        catch: () => new BwfError.UnauthorizedError({ message: "Couldn't finish signing in." }),
      })
      if (exchanged.err) return yield* new BwfError.UnauthorizedError({ message: "Couldn't finish signing in." })
      return exchanged.tokens.access
    }),
  }
}
