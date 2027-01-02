export * as GitHubApp from "./app.js"

import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import type { Change } from "@bwf/schema/change"
import { Context, Effect, Layer, Option, Schema } from "effect"
import type { Braid } from "../changes/braid.js"
import { GitHubChanges } from "./changes.js"
import { GitHubSource } from "./source.js"

/**
 * The BWF GitHub App (`buildwf`). Sandboxes never hold a GitHub credential: the App's key stays in
 * Workers, which mint short-lived installation tokens and add them to git's requests on the way out.
 * A tenant may only use installations one of its members proved they can reach (by authorizing the
 * App as a GitHub user), so one tenant's sandboxes never sign into another tenant's repositories.
 */

export interface Credentials {
  /** The App's numeric ID, as its settings page shows it. */
  readonly appID: string
  /** The App's private key, as GitHub downloads it (PKCS#1 PEM) or as PKCS#8 PEM, with or without line breaks. */
  readonly privateKey: string
}

export interface Config extends Credentials {
  /** The App's URL slug (`github.com/apps/<slug>`). */
  readonly slug: string
  /** The App's OAuth client ID and secret, used to learn which installations a member can reach. */
  readonly clientID: string
  readonly clientSecret: string
  /** The callback registered on the App, where GitHub returns after a member authorizes. */
  readonly callbackURL: string
}

const API = "https://api.github.com"
const STATE_TTL_MS = 15 * 60 * 1000
const NOT_CONFIGURED = "GitHub isn't set up on this server."

// ---------------------------------------------------------------------------------------------
// App authentication, shared by the edge gateway and the sandbox's git gateway.
// ---------------------------------------------------------------------------------------------

/** A ten-minute App JWT (GitHub's maximum), backdated a minute for clock drift. */
export async function appJwt(credentials: Credentials, nowMs = Date.now()) {
  const key = await importAppKey(credentials.privateKey)
  const now = Math.floor(nowMs / 1000)
  const unsigned = `${base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64Url(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: credentials.appID }),
  )}`
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`
}

/** The App's RS256 signing key. Reads the PEM body whatever its line breaks. */
export async function importAppKey(pem: string) {
  const der = Uint8Array.from(
    atob(pem.replaceAll(/-----(?:BEGIN|END) [A-Z ]+-----/gu, "").replaceAll(/\s+/gu, "")),
    (c) => c.charCodeAt(0),
  )
  return crypto.subtle.importKey(
    "pkcs8",
    pem.includes("BEGIN RSA PRIVATE KEY") ? pkcs8FromPkcs1(der) : der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
}

/** The installation of the App on `owner/repo`'s account, or undefined when the App can't reach it. */
export async function repositoryInstallation(credentials: Credentials, fullName: string) {
  const response = await github(`/repos/${fullName}/installation`, `Bearer ${await appJwt(credentials)}`)
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`GitHub refused the App's installation lookup (${response.status}).`)
  return decodeInstallationRef(await response.json()).id
}

export interface InstallationTokenScope {
  readonly repositories?: readonly string[]
  readonly permissions?: Readonly<Record<string, string>>
}

/** A fresh installation token: GitHub's answer, valid for an hour. */
export async function installationToken(
  credentials: Credentials,
  installationID: GitHub.InstallationID,
  scope?: InstallationTokenScope,
) {
  const response = await github(
    `/app/installations/${installationID}/access_tokens`,
    `Bearer ${await appJwt(credentials)}`,
    "POST",
    scope,
  )
  if (response.status !== 201) throw new Error(`GitHub refused an installation token (${response.status}).`)
  const token = decodeAccessToken(await response.json())
  return { token: token.token, expiresAt: Date.parse(token.expires_at) }
}

// ---------------------------------------------------------------------------------------------
// The edge gateway's service: connecting tenants and listing their repositories.
// ---------------------------------------------------------------------------------------------

export interface Interface {
  /** Where a member installs the App on another GitHub account. */
  readonly installURL: string
  /** GitHub's authorize page, carrying a signed state that names the tenant and member. */
  readonly authorizeURL: (
    tenantID: Tenant.ID,
    userID: User.ID,
  ) => Effect.Effect<string, BwfError.ServiceUnavailableError>
  /** The tenant and member a callback's state names, if it is ours and unexpired. */
  readonly verifyState: (
    state: string,
  ) => Effect.Effect<{ readonly tenantID: Tenant.ID; readonly userID: User.ID }, BwfError.InvalidRequestError>
  /** Installations of the App that the GitHub user who authorized with `code` can reach. */
  readonly userInstallations: (
    code: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: GitHub.InstallationID; readonly account: string; readonly accountType: string }>,
    BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
  readonly repositoryInstallation: (
    fullName: GitHub.RepositoryName,
  ) => Effect.Effect<GitHub.InstallationID | undefined, BwfError.ServiceUnavailableError>
  readonly installationRepositories: (
    installationID: GitHub.InstallationID,
  ) => Effect.Effect<ReadonlyArray<GitHub.Repository>, BwfError.ServiceUnavailableError>
  /** Of the wanted repositories of an installation, those that were pushed to last, and how they do. */
  readonly changes: (
    installationID: GitHub.InstallationID,
    wants: (fullName: string) => boolean,
  ) => Effect.Effect<ReadonlyArray<Braid.Repository>, BwfError.ServiceUnavailableError>
  /** GitHub shows a public repository to any installation, so check first that it is in this one. */
  readonly change: (
    installationID: GitHub.InstallationID,
    id: Change.ID,
  ) => Effect.Effect<Change.Detail | undefined, BwfError.ServiceUnavailableError>
  /** Reads code. Check first that the repository is in the installation, as for `change`. */
  readonly source: <A>(
    read: (source: GitHubSource.Interface) => Promise<A>,
  ) => Effect.Effect<A, BwfError.ServiceUnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@bwf/GitHubApp") {}

/** For deployments without the App's secrets: every call says GitHub isn't set up. */
export const unconfiguredLayer = Layer.succeed(
  Service,
  Service.of({
    installURL: "",
    authorizeURL: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    verifyState: () => Effect.fail(new BwfError.InvalidRequestError({ message: NOT_CONFIGURED })),
    userInstallations: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    repositoryInstallation: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    installationRepositories: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    changes: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    change: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
    source: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: NOT_CONFIGURED })),
  }),
)

export const layer = (config: Config) => {
  const requests = { token: (installation: GitHub.InstallationID) => installationToken(config, installation) }
  const changes = GitHubChanges.make(requests)
  const source = GitHubSource.make(requests)
  return Layer.succeed(
    Service,
    Service.of({
      installURL: `https://github.com/apps/${config.slug}/installations/new`,

      authorizeURL: (tenantID, userID) =>
        Effect.promise(async () => {
          const url = new URL("https://github.com/login/oauth/authorize")
          url.searchParams.set("client_id", config.clientID)
          url.searchParams.set("redirect_uri", config.callbackURL)
          url.searchParams.set("state", await signState(config.clientSecret, { tenantID, userID }))
          return url.toString()
        }),

      verifyState: (state) =>
        Effect.promise(() => readState(config.clientSecret, state)).pipe(
          Effect.flatMap((payload) =>
            payload
              ? Effect.succeed(payload)
              : Effect.fail(
                  new BwfError.InvalidRequestError({ message: "This GitHub link expired. Start connecting again." }),
                ),
          ),
        ),

      userInstallations: (code) =>
        Effect.gen(function* () {
          const exchanged = yield* unavailable(
            "Couldn't reach GitHub to finish connecting.",
            fetch("https://github.com/login/oauth/access_token", {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({
                client_id: config.clientID,
                client_secret: config.clientSecret,
                code,
                redirect_uri: config.callbackURL,
              }),
            }).then((response) => response.json()),
          )
          const token = decodeUserToken(exchanged)
          if (Option.isNone(token)) {
            return yield* new BwfError.InvalidRequestError({ message: "GitHub didn't accept this sign-in. Try again." })
          }
          return yield* unavailable(
            "Couldn't list your GitHub installations.",
            (async () => {
              const installations: Array<{
                readonly id: GitHub.InstallationID
                readonly account: string
                readonly accountType: string
              }> = []
              for (let page = 1; ; page++) {
                const response = await github(
                  `/user/installations?per_page=100&page=${page}`,
                  `Bearer ${token.value.access_token}`,
                )
                if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
                const batch = decodeUserInstallations(await response.json()).installations
                // A user token lists installations of every App the user authorized; keep this App's.
                installations.push(
                  ...batch
                    .filter((installation) => installation.app_slug === config.slug)
                    .map((installation) => ({
                      id: installation.id,
                      account: installation.account.login,
                      accountType: installation.account.type,
                    })),
                )
                if (batch.length < 100) return installations
              }
            })(),
          )
        }),

      repositoryInstallation: (fullName) =>
        unavailable("Couldn't ask GitHub about that repository.", repositoryInstallation(config, fullName)),

      installationRepositories: (installationID) =>
        unavailable(
          "Couldn't list repositories from GitHub.",
          (async () => {
            const token = await installationToken(config, installationID)
            const repositories: Array<GitHub.Repository> = []
            // GitHub answers at most 100 a page; an installation on a whole account can reach more.
            for (let page = 1; ; page++) {
              const response = await github(
                `/installation/repositories?per_page=100&page=${page}`,
                `token ${token.token}`,
              )
              if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
              const batch = decodeRepositories(await response.json()).repositories
              for (const repo of batch)
                repositories.push(
                  new GitHub.Repository({
                    fullName: GitHub.RepositoryName.make(repo.full_name),
                    installationID,
                    private: repo.private,
                    defaultBranch: repo.default_branch,
                  }),
                )
              if (batch.length < 100) return repositories
            }
          })(),
        ),

      changes: (installationID, wants) =>
        readable("Couldn't load the changes from GitHub. Try again soon.", () => changes.list(installationID, wants)),

      change: (installationID, id) =>
        readable("Couldn't load this change from GitHub. Try again soon.", () => changes.change(installationID, id)),

      source: (read) => readable("Couldn't read this from GitHub. Try again in a minute.", () => read(source)),
    }),
  )
}

// ---------------------------------------------------------------------------------------------
// Signed OAuth state: names the tenant and member that started connecting, for fifteen minutes.
// ---------------------------------------------------------------------------------------------

const StatePayload = Schema.Struct({ tenantID: Tenant.ID, userID: User.ID, exp: Schema.Number })
const decodeStatePayload = Schema.decodeUnknownOption(Schema.fromJsonString(StatePayload))

export async function signState(
  secret: string,
  payload: { readonly tenantID: Tenant.ID; readonly userID: User.ID },
  nowMs = Date.now(),
) {
  const body = base64Url(JSON.stringify({ ...payload, exp: nowMs + STATE_TTL_MS }))
  return `${body}.${base64Url(new Uint8Array(await hmac(secret, body)))}`
}

export async function readState(secret: string, state: string, nowMs = Date.now()) {
  const [body, signature] = state.split(".")
  if (!body || !signature) return undefined
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    fromBase64Url(signature),
    new TextEncoder().encode(body),
  )
  if (!valid) return undefined
  const payload = decodeStatePayload(new TextDecoder().decode(fromBase64Url(body)))
  if (Option.isNone(payload) || payload.value.exp < nowMs) return undefined
  return { tenantID: payload.value.tenantID, userID: payload.value.userID }
}

// ---------------------------------------------------------------------------------------------

const InstallationRef = Schema.Struct({ id: GitHub.InstallationID })
const decodeInstallationRef = Schema.decodeUnknownSync(InstallationRef)
const decodeAccessToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String, expires_at: Schema.String }))
const decodeUserToken = Schema.decodeUnknownOption(Schema.Struct({ access_token: Schema.String }))
const decodeUserInstallations = Schema.decodeUnknownSync(
  Schema.Struct({
    installations: Schema.Array(
      Schema.Struct({
        id: GitHub.InstallationID,
        app_slug: Schema.String,
        account: Schema.Struct({ login: Schema.String, type: Schema.String }),
      }),
    ),
  }),
)
const decodeRepositories = Schema.decodeUnknownSync(
  Schema.Struct({
    repositories: Schema.Array(
      Schema.Struct({
        full_name: Schema.String,
        private: Schema.Boolean,
        default_branch: Schema.optional(Schema.String),
      }),
    ),
  }),
)

function github(path: string, authorization: string, method = "GET", body?: unknown) {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization,
    "user-agent": "build-with-friends",
    "x-github-api-version": "2022-11-28",
  }
  if (body !== undefined) headers["content-type"] = "application/json"
  return fetch(`${API}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : null),
  })
}

function unavailable<A>(message: string, promise: Promise<A>) {
  return Effect.tryPromise({
    try: () => promise,
    catch: () => new BwfError.ServiceUnavailableError({ message }),
  })
}

/** Says in the log what GitHub had against it. */
function readable<A>(message: string, read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: (cause) => cause }).pipe(
    Effect.tapError((cause) => Effect.logWarning(`GitHub: ${cause instanceof Error ? cause.message : "no answer"}`)),
    Effect.mapError(() => new BwfError.ServiceUnavailableError({ message })),
  )
}

function hmacKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ])
}

async function hmac(secret: string, body: string) {
  return crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(body))
}

function base64Url(input: string | Uint8Array) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "")
}

function fromBase64Url(input: string) {
  return Uint8Array.from(atob(input.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
}

/** DER length bytes for `length`. */
function derLength(length: number) {
  if (length < 0x80) return [length]
  if (length < 0x100) return [0x81, length]
  return [0x82, length >> 8, length & 0xff]
}

/** `SEQUENCE { INTEGER 0, SEQUENCE { rsaEncryption, NULL }, OCTET STRING pkcs1 }`: PKCS#1 as PKCS#8. */
function pkcs8FromPkcs1(pkcs1: Uint8Array) {
  const version = [0x02, 0x01, 0x00]
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]
  const octets = [0x04, ...derLength(pkcs1.length)]
  const bodyLength = version.length + rsaEncryption.length + octets.length + pkcs1.length
  return new Uint8Array([0x30, ...derLength(bodyLength), ...version, ...rsaEncryption, ...octets, ...pkcs1])
}
