import { Ket } from "@bwf/core/changes/ket"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHubApp } from "@bwf/core/github/app"
import type { Change } from "@bwf/schema/change"
import { BwfError } from "@bwf/schema/error"
import type { GitHub } from "@bwf/schema/github"
import type { Run } from "@bwf/schema/run"
import type { Tenant } from "@bwf/schema/tenant"
import { Context, Effect, Layer } from "effect"

/**
 * The installation of a repository, which GitHub is asked for once a minute at most: the app looks every two seconds
 * while something runs. If a tenant is linked to that installation is never kept.
 */
const INSTALLATION_STAYS_MS = 60_000
const installations = new Map<GitHub.RepositoryName, { readonly id: GitHub.InstallationID; readonly until: number }>()

const installationOf = Effect.fn("EdgeGateway.installationOf")(function* (repo: GitHub.RepositoryName) {
  const known = installations.get(repo)
  if (known && known.until > Date.now()) return known.id
  const github = yield* GitHubApp.Service
  const id = yield* github.repositoryInstallation(repo)
  if (id === undefined) installations.delete(repo)
  else installations.set(repo, { id, until: Date.now() + INSTALLATION_STAYS_MS })
  return id
})

export interface KetUrlPolicyInterface {
  readonly allowLoopback: boolean
}

export class KetUrlPolicy extends Context.Service<KetUrlPolicy, KetUrlPolicyInterface>()("@bwf/KetUrlPolicy") {}

export const allowLoopbackKetUrlLayer = Layer.succeed(KetUrlPolicy, KetUrlPolicy.of({ allowLoopback: true }))

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".")
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isLoopbackHost(host: string): boolean {
  if (host.includes("..")) return false
  const clean = host.toLowerCase().replace(/\.+$/, "")
  if (clean === "localhost" || clean === "::1" || clean === "[::1]") return true
  const octets = parseIpv4Octets(clean)
  if (octets && octets[0] === 127) return true
  return false
}

function isBlockedHost(host: string): boolean {
  if (host.includes("..")) return true
  const clean = host.toLowerCase().replace(/\.+$/, "")
  if (!clean) return true
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".local")
  ) {
    return true
  }
  if ((clean.startsWith("[") && clean.endsWith("]")) || clean.includes(":")) {
    return true
  }
  const octets = parseIpv4Octets(clean)
  if (!octets) return false
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function normalizeKetUrl(
  raw: string,
  opts?: { readonly allowLoopback?: boolean },
): Effect.Effect<string, BwfError.InvalidRequestError> {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Enter a valid https:// Ket URL." }))
  }
  if (parsed.username || parsed.password) {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Ket URL must not contain embedded credentials." }))
  }
  const allowLoopback = opts?.allowLoopback === true && isLoopbackHost(parsed.hostname)
  if (parsed.protocol !== "https:" && !(allowLoopback && parsed.protocol === "http:")) {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Ket URL must start with https://." }))
  }
  if (!allowLoopback && isBlockedHost(parsed.hostname)) {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Ket URL host must be a public address." }))
  }
  const path = parsed.pathname.replace(/\/+$/u, "")
  return Effect.succeed(`${parsed.origin}${path}`)
}

/**
 * Resolves the single tenant that should receive a quarantine issue for a repository.
 * Prefers an exact `ketSource.gateRepo === repo` match, falls back to a sole linked tenant
 * when no space declares `gateRepo`, and fails closed when routing is ambiguous.
 */
export const resolveQuarantineTenant = Effect.fn("EdgeGateway.resolveQuarantineTenant")(function* (
  installationID: GitHub.InstallationID,
  repo: GitHub.RepositoryName,
) {
  const store = yield* ControlPlaneStore.Service
  const tenantIDs = yield* store.listTenantIDsByGitHubInstallation(installationID)
  if (tenantIDs.length === 0) {
    return { ok: false as const, reason: `No BWF space is linked to GitHub installation for ${repo}` }
  }
  const sources = yield* Effect.forEach(
    tenantIDs,
    (tenantID) => store.getKetSource(tenantID).pipe(Effect.map((source) => ({ tenantID, source }))),
    { concurrency: 4 },
  )
  const targetRepo = repo.toLowerCase()
  const exactMatches = sources.filter((item) => item.source?.gateRepo?.toLowerCase() === targetRepo)
  if (exactMatches.length === 1) {
    return { ok: true as const, tenantID: exactMatches[0].tenantID }
  }
  if (exactMatches.length > 1) {
    return {
      ok: false as const,
      reason: `Multiple BWF spaces match Ket gate repo ${repo}; refusing ambiguous quarantine issue routing`,
    }
  }
  if (tenantIDs.length === 1) {
    return { ok: true as const, tenantID: tenantIDs[0] }
  }
  return {
    ok: false as const,
    reason: `Multiple BWF spaces are linked to GitHub installation for ${repo} and none declares gateRepo=${repo}`,
  }
})

export function tenantKetClient(
  source: Pick<ControlPlaneStore.KetSourceRecord, "url" | "apiKey" | "gateUrl" | "gateKey" | "gateRepo">,
  /** The gate to read when the space didn't give one. */
  gate?: Ket.Gate,
): Ket.Interface {
  return Ket.make({
    url: source.url,
    key: source.apiKey,
    gate:
      source.gateUrl && source.gateKey && source.gateRepo
        ? {
            url: source.gateUrl,
            key: source.gateKey,
            repo: source.gateRepo,
            showsChats: true,
          }
        : gate,
  })
}

export interface TenantKetRepo {
  readonly repo: Ket.Repo
  readonly client: Ket.Interface
}

export interface TenantKet {
  readonly connected: boolean
  readonly repos: ReadonlyArray<TenantKetRepo>
  readonly change: (id: Change.ID) => Effect.Effect<Change.Detail | undefined, BwfError.ServiceUnavailableError>
  readonly run: (
    id: Run.ID,
  ) => Effect.Effect<
    { readonly run: Run.Detail; readonly client: Ket.Interface } | undefined,
    BwfError.ServiceUnavailableError
  >
}

export interface KetAiSource {
  readonly url: string
  readonly apiKey: string
  readonly gateUrl?: string
  readonly gateKey?: string
  readonly gateRepo?: GitHub.RepositoryName
}

export interface KetAiSyncInterface {
  readonly configure: (tenantID: Tenant.ID, source: KetAiSource | null) => Effect.Effect<void>
}

export class KetAiSync extends Context.Service<KetAiSync, KetAiSyncInterface>()("@bwf/KetAiSync") {}

export const ketAiSyncLayer = (forwardOpenCode: (tenantID: Tenant.ID, request: Request) => Promise<Response>) =>
  Layer.succeed(
    KetAiSync,
    KetAiSync.of({
      configure: (tenantID, source) =>
        Effect.tryPromise({
          try: async () => {
            const res = await forwardOpenCode(
              tenantID,
              new Request("https://opencode.internal/__bwf_internal__/ket/configure", {
                method: "POST",
                headers: { "content-type": "application/json", "x-bwf-tenant-id": tenantID },
                body: JSON.stringify({ source }),
              }),
            )
            if (!res.ok) throw new Error(`status ${res.status}`)
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `Ket config for ${tenantID} not synced to AI: ${error instanceof Error ? error.message : "unavailable"}`,
            ),
          ),
        ),
    }),
  )

const emptyTenantKet: TenantKet = {
  connected: false,
  repos: [],
  change: () => Effect.succeed(undefined),
  run: () => Effect.succeed(undefined),
}

/**
 * Resolves the Ket sources visible to a tenant: its own connected Ket Hub (if configured),
 * plus any repositories on the gateway's Ket that one of its GitHub installations reaches.
 */
export const resolveTenantKet = Effect.fn("EdgeGateway.resolveTenantKet")(function* (
  tenantID: Tenant.ID,
): Effect.fn.Return<
  TenantKet,
  BwfError.ServiceUnavailableError,
  ControlPlaneStore.Service | GitHubApp.Service | Ket.Service
> {
  const store = yield* ControlPlaneStore.Service
  const globalKet = yield* Ket.Service
  const [source, githubInstallations] = yield* Effect.all(
    [store.getKetSource(tenantID), store.listGitHubInstallations(tenantID)],
    { concurrency: 2 },
  )
  const linked = new Set(githubInstallations.map((item) => item.id))

  if (!source && linked.size === 0) return emptyTenantKet

  // Only for our own Ket: another one could claim to have a repository of ours.
  const spaceClient = source ? tenantKetClient(source, globalKet.gateOf(source.url)) : undefined
  const spaceRepos = spaceClient ? yield* spaceClient.repos : []
  const seen = new Set(spaceRepos.map((repo) => repo.fullName))

  const loadGlobalRepos = globalKet.repos.pipe(
    Effect.flatMap((all) =>
      Effect.filter(
        all,
        (repo) =>
          seen.has(repo.fullName)
            ? Effect.succeed(false)
            : installationOf(repo.fullName).pipe(
                Effect.map((installation) => installation !== undefined && linked.has(installation)),
              ),
        { concurrency: 4 },
      ),
    ),
  )

  const emptyRepos: ReadonlyArray<Ket.Repo> = []
  const globalRepos: ReadonlyArray<Ket.Repo> =
    linked.size === 0
      ? emptyRepos
      : spaceClient
        ? yield* loadGlobalRepos.pipe(Effect.orElseSucceed(() => emptyRepos))
        : yield* loadGlobalRepos

  const repos: ReadonlyArray<TenantKetRepo> = [
    ...(spaceClient ? spaceRepos.map((repo) => ({ repo, client: spaceClient })) : []),
    ...globalRepos.map((repo) => ({ repo, client: globalKet })),
  ]

  return {
    connected: true,
    repos,
    change: (id) =>
      Effect.gen(function* () {
        if (spaceClient && spaceRepos.length > 0) {
          const found = yield* spaceClient.change(spaceRepos, id)
          if (found) return found
        }
        if (globalRepos.length > 0) {
          return yield* globalKet.change(globalRepos, id)
        }
        return undefined
      }),
    run: (id) =>
      Effect.gen(function* () {
        if (spaceClient && spaceRepos.length > 0) {
          const found = yield* spaceClient.run(spaceRepos, id)
          if (found) return { run: found, client: spaceClient }
        }
        if (globalRepos.length > 0) {
          const found = yield* globalKet.run(globalRepos, id)
          if (found) return { run: found, client: globalKet }
        }
        return undefined
      }),
  }
})
