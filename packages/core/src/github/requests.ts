export * as GitHubRequests from "./requests.js"

import type { GitHub } from "@bwf/schema/github"
import { Schema } from "effect"

/** Asks GitHub's API as an installation of the App. */

export interface Source {
  readonly token: (
    installation: GitHub.InstallationID,
  ) => Promise<{ readonly token: string; readonly expiresAt: number }>
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
}

type Decodable = Schema.Top & { readonly DecodingServices: never }

export interface Interface {
  /** Undefined when GitHub has no such thing. */
  readonly request: <S extends Decodable>(
    installation: GitHub.InstallationID,
    path: string,
    schema: S,
    options?: { readonly body?: unknown; readonly accept?: string },
  ) => Promise<S["Type"] | undefined>
  /** What the App may not read, such as checks, comes back empty next to an error, and the rest is still good. */
  readonly query: <S extends Decodable>(
    installation: GitHub.InstallationID,
    text: string,
    variables: Record<string, string | number>,
    schema: S,
  ) => Promise<S["Type"]>
}

const API = "https://api.github.com"
const TIMEOUT_MS = 15_000
const TOKEN_BUFFER_MS = 60_000

export const make = (source: Source): Interface => {
  const ask = source.fetch ?? fetch

  const tokenOf = async (installation: GitHub.InstallationID) => {
    const kept = tokens.get(installation)
    if (kept && kept.expiresAt - Date.now() > TOKEN_BUFFER_MS) return kept.token
    const fresh = await source.token(installation)
    tokens.set(installation, fresh)
    return fresh.token
  }

  const request: Interface["request"] = async (installation, path, schema, options) => {
    const response = await ask(`${API}${path}`, {
      method: options?.body === undefined ? "GET" : "POST",
      headers: {
        accept: options?.accept ?? "application/vnd.github+json",
        authorization: `Bearer ${await tokenOf(installation)}`,
        "user-agent": "build-with-friends",
        "x-github-api-version": "2022-11-28",
      },
      body: options?.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // It answers 409 about a repository without any commit.
    if (response.status === 404 || response.status === 409) return undefined
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${path.split("?")[0]}`)
    return Schema.decodeUnknownSync(schema)(await response.json())
  }

  return {
    request,
    query: async (installation, text, variables, schema) => {
      const answer = await request(installation, "/graphql", Answer, { body: { query: text, variables } })
      if (!answer?.data) throw new Error(`GitHub didn't answer: ${answer?.errors?.[0]?.message ?? "no data"}`)
      return Schema.decodeUnknownSync(schema)(answer.data)
    },
  }
}

// A Worker makes its services anew for each request, and keeps these from one to the next.
const tokens = new Map<GitHub.InstallationID, { readonly token: string; readonly expiresAt: number }>()

const Answer = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
})
