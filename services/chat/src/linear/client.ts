export * as LinearClient from "./client.js"

import { Option, Schema } from "effect"

export const API_URL = "https://api.linear.app"
const AUTHORIZE_URL = "https://linear.app/oauth/authorize"

export type Problem = "signed_out" | "rate_limited" | "refused" | "unreachable"

export class LinearError extends Error {
  readonly _tag = "LinearError"
  constructor(
    readonly problem: Problem,
    message: string,
    readonly retryAt?: number,
  ) {
    super(message)
  }
}

export function isLinearError(error: unknown): error is LinearError {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "LinearError"
}

export interface Credentials {
  /** The full `Authorization` value: `Bearer …` for a sign-in, the bare key for an API key. */
  readonly authorization: string
  readonly refreshToken?: string | undefined
  readonly expiresAt?: number | undefined
}

export interface Endpoint {
  readonly url: string
  readonly fetch: (request: Request) => Promise<Response>
}

const decodeErrors = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      errors: Schema.optional(
        Schema.Array(
          Schema.Struct({
            message: Schema.String,
            extensions: Schema.optional(
              Schema.Struct({
                code: Schema.optional(Schema.String),
                userPresentableMessage: Schema.optional(Schema.String),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
)

const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ data: Schema.Unknown })))

async function send(
  endpoint: Endpoint,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ readonly response: Response; readonly text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await endpoint.fetch(new Request(url, { ...init, signal: controller.signal })).catch(() => {
      throw new LinearError("unreachable", "Linear can't be reached right now.")
    })
    const text = await response.text().catch(() => "")
    return { response, text }
  } finally {
    clearTimeout(timer)
  }
}

export type GraphQLValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<GraphQLValue>
  | { readonly [key: string]: GraphQLValue }

/** Runs one GraphQL document and gives back its `data`, or throws a `LinearError`. */
export async function query<S extends Schema.Top & { readonly DecodingServices: never }>(
  endpoint: Endpoint,
  authorization: string,
  data: S,
  document: string,
  variables: Readonly<Record<string, GraphQLValue>> = {},
): Promise<S["Type"]> {
  const { response, text } = await send(
    endpoint,
    `${endpoint.url}/graphql`,
    {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ query: document, variables }),
    },
    30_000,
  )
  const failure = Option.getOrUndefined(decodeErrors(text))?.errors?.[0]
  const code = failure?.extensions?.code
  if (response.status === 401 || code === "AUTHENTICATION_ERROR") {
    throw new LinearError("signed_out", "Linear no longer accepts this sign-in.")
  }
  if (response.status === 429 || code === "RATELIMITED") {
    const reset = Number(response.headers.get("x-ratelimit-requests-reset"))
    throw new LinearError("rate_limited", "Linear asked us to slow down.", reset > 0 ? reset : undefined)
  }
  if (failure) throw new LinearError("refused", failure.extensions?.userPresentableMessage ?? failure.message)
  if (!response.ok) throw new LinearError("unreachable", `Linear answered with an error (${response.status}).`)
  const answer = decodeAnswer(text).pipe(Option.flatMap((body) => Schema.decodeUnknownOption(data)(body.data)))
  if (Option.isNone(answer)) throw new LinearError("refused", "Linear sent an answer that this version can't read.")
  return answer.value
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
}

export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

export async function authorizeURL(input: {
  readonly clientID: string
  readonly redirectURI: string
  readonly state: string
  readonly verifier: string
}): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.verifier))
  const url = new URL(AUTHORIZE_URL)
  url.search = new URLSearchParams({
    client_id: input.clientID,
    redirect_uri: input.redirectURI,
    response_type: "code",
    scope: "read,write",
    // Changes made here show up in Linear as made by the app, with the person's name on comments.
    actor: "app",
    prompt: "consent",
    state: input.state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  }).toString()
  return url.toString()
}

const decodeTokens = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: Schema.String,
      refresh_token: Schema.optional(Schema.String),
      expires_in: Schema.optional(Schema.Number),
    }),
  ),
)

export async function requestTokens(endpoint: Endpoint, form: Record<string, string>): Promise<Credentials> {
  const { response, text } = await send(
    endpoint,
    `${endpoint.url}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    30_000,
  )
  if (response.status === 429) throw new LinearError("rate_limited", "Linear asked us to slow down.")
  if (response.status >= 500) throw new LinearError("unreachable", "Linear can't be reached right now.")
  const tokens = Option.getOrUndefined(decodeTokens(text))
  if (!response.ok || !tokens) {
    console.warn("Linear OAuth token exchange failed", { status: response.status, body: text.slice(0, 500) })
    throw new LinearError("signed_out", "Linear didn't accept the sign-in.")
  }
  return {
    authorization: `Bearer ${tokens.access_token}`,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
  }
}

/** Ends a sign-in at Linear. An API key is not ours to end. */
export async function revoke(endpoint: Endpoint, credentials: Credentials): Promise<void> {
  if (!credentials.authorization.startsWith("Bearer ")) return
  await send(
    endpoint,
    `${endpoint.url}/oauth/revoke`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: credentials.refreshToken ?? credentials.authorization.slice("Bearer ".length),
      }).toString(),
    },
    10_000,
  )
}
