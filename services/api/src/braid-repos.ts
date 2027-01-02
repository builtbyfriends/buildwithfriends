import { Braid } from "@bwf/core/changes/braid"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHubApp } from "@bwf/core/github/app"
import { GitHubChanges } from "@bwf/core/github/changes"
import type { Change } from "@bwf/schema/change"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import type { Run } from "@bwf/schema/run"
import type { Tenant } from "@bwf/schema/tenant"
import { Context, Effect, Layer } from "effect"

/**
 * The installation of a repository, which GitHub is asked for once a minute at most: the app looks every two seconds
 * while something runs. If a tenant is linked to that installation is never kept.
 */
const INSTALLATION_STAYS_MS = 60_000
const installations = new Map<GitHub.RepositoryName, { readonly id: GitHub.InstallationID; readonly until: number }>()

export const installationOf = Effect.fn("EdgeGateway.installationOf")(function* (repo: GitHub.RepositoryName) {
  const known = installations.get(repo)
  if (known && known.until > Date.now()) return known.id
  const github = yield* GitHubApp.Service
  const id = yield* github.repositoryInstallation(repo)
  if (id === undefined) installations.delete(repo)
  else installations.set(repo, { id, until: Date.now() + INSTALLATION_STAYS_MS })
  return id
})

export interface BraidUrlPolicyInterface {
  readonly allowLoopback: boolean
}

export class BraidUrlPolicy extends Context.Service<BraidUrlPolicy, BraidUrlPolicyInterface>()("@bwf/BraidUrlPolicy") {}

export const allowLoopbackBraidUrlLayer = Layer.succeed(BraidUrlPolicy, BraidUrlPolicy.of({ allowLoopback: true }))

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

export function normalizeBraidUrl(
  raw: string,
  opts?: { readonly allowLoopback?: boolean },
): Effect.Effect<string, BwfError.InvalidRequestError> {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Enter a valid https:// Braid URL." }))
  }
  if (parsed.username || parsed.password) {
    return Effect.fail(
      new BwfError.InvalidRequestError({ message: "Braid URL must not contain embedded credentials." }),
    )
  }
  const allowLoopback = opts?.allowLoopback === true && isLoopbackHost(parsed.hostname)
  if (parsed.protocol !== "https:" && !(allowLoopback && parsed.protocol === "http:")) {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Braid URL must start with https://." }))
  }
  if (!allowLoopback && isBlockedHost(parsed.hostname)) {
    return Effect.fail(new BwfError.InvalidRequestError({ message: "Braid URL host must be a public address." }))
  }
  const path = parsed.pathname.replace(/\/+$/u, "")
  return Effect.succeed(`${parsed.origin}${path}`)
}

/**
 * Resolves the single tenant that should receive a quarantine issue for a repository.
 * Prefers an exact `braidSource.gateRepo === repo` match, falls back to a sole linked tenant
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
    (tenantID) => store.getBraidSource(tenantID).pipe(Effect.map((source) => ({ tenantID, source }))),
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
      reason: `Multiple BWF spaces match Braid gate repo ${repo}; refusing ambiguous quarantine issue routing`,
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

export function tenantBraidClient(
  source: Pick<ControlPlaneStore.BraidSourceRecord, "url" | "apiKey" | "gateUrl" | "gateKey" | "gateRepo">,
  /** The gate to read when the space didn't give one. */
  gate?: Braid.Gate,
): Braid.Interface {
  return Braid.make({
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

export interface TenantBraidRepo {
  readonly repo: Braid.Repo
  readonly client: Braid.Interface
}

export interface TenantBraid {
  readonly connected: boolean
  readonly repos: ReadonlyArray<TenantBraidRepo>
  readonly change: (id: Change.ID) => Effect.Effect<Change.Detail | undefined, BwfError.ServiceUnavailableError>
  readonly run: (
    id: Run.ID,
  ) => Effect.Effect<
    { readonly run: Run.Detail; readonly client: Braid.Interface } | undefined,
    BwfError.ServiceUnavailableError
  >
}

export interface BraidAiSource {
  readonly url: string
  readonly apiKey: string
  readonly gateUrl?: string
  readonly gateKey?: string
  readonly gateRepo?: GitHub.RepositoryName
}

export interface BraidAiSyncInterface {
  readonly configure: (tenantID: Tenant.ID, source: BraidAiSource | null) => Effect.Effect<void>
}

export class BraidAiSync extends Context.Service<BraidAiSync, BraidAiSyncInterface>()("@bwf/BraidAiSync") {}

export const braidAiSyncLayer = (forwardOpenCode: (tenantID: Tenant.ID, request: Request) => Promise<Response>) =>
  Layer.succeed(
    BraidAiSync,
    BraidAiSync.of({
      configure: (tenantID, source) =>
        Effect.tryPromise({
          try: async () => {
            const res = await forwardOpenCode(
              tenantID,
              new Request("https://opencode.internal/__bwf_internal__/braid/configure", {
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
              `Braid config for ${tenantID} not synced to AI: ${error instanceof Error ? error.message : "unavailable"}`,
            ),
          ),
        ),
    }),
  )

const emptyTenantBraid: TenantBraid = {
  connected: false,
  repos: [],
  change: () => Effect.succeed(undefined),
  run: () => Effect.succeed(undefined),
}

/**
 * Resolves the Braid sources visible to a tenant: its own connected Braid Hub (if configured),
 * plus any repositories on the gateway's Braid that it chose on GitHub.
 */
export const resolveTenantBraid = Effect.fn("EdgeGateway.resolveTenantBraid")(function* (
  tenantID: Tenant.ID,
): Effect.fn.Return<
  TenantBraid,
  BwfError.ServiceUnavailableError,
  ControlPlaneStore.Service | GitHubApp.Service | Braid.Service
> {
  const store = yield* ControlPlaneStore.Service
  const globalBraid = yield* Braid.Service
  const [source, githubInstallations] = yield* Effect.all(
    [store.getBraidSource(tenantID), store.listGitHubInstallations(tenantID)],
    { concurrency: 2 },
  )
  const access = GitHub.accessOf(githubInstallations)

  if (!source && githubInstallations.length === 0) return emptyTenantBraid

  // Only for our own Braid: another one could claim to have a repository of ours.
  const spaceClient = source ? tenantBraidClient(source, globalBraid.gateOf(source.url)) : undefined
  const spaceRepos = spaceClient ? yield* spaceClient.repos : []
  const seen = new Set(spaceRepos.map((repo) => repo.fullName))

  const loadGlobalRepos = globalBraid.repos.pipe(
    Effect.flatMap((all) =>
      Effect.filter(
        all,
        (repo) =>
          seen.has(repo.fullName)
            ? Effect.succeed(false)
            : installationOf(repo.fullName).pipe(
                Effect.map((installation) => GitHub.covers(access, installation, repo.fullName)),
              ),
        { concurrency: 4 },
      ),
    ),
  )

  const emptyRepos: ReadonlyArray<Braid.Repo> = []
  const globalRepos: ReadonlyArray<Braid.Repo> =
    githubInstallations.length === 0
      ? emptyRepos
      : spaceClient
        ? yield* loadGlobalRepos.pipe(Effect.orElseSucceed(() => emptyRepos))
        : yield* loadGlobalRepos

  const repos: ReadonlyArray<TenantBraidRepo> = [
    ...(spaceClient ? spaceRepos.map((repo) => ({ repo, client: spaceClient })) : []),
    ...globalRepos.map((repo) => ({ repo, client: globalBraid })),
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
          return yield* globalBraid.change(globalRepos, id)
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
          const found = yield* globalBraid.run(globalRepos, id)
          if (found) return { run: found, client: globalBraid }
        }
        return undefined
      }),
  }
})

/**
 * The changes that a tenant may see: those of Braid, and straight from GitHub those of the repositories that it chose
 * and no Braid holds. What one of these doesn't answer takes nothing away from the others.
 */
export const listTenantChanges = Effect.fn("EdgeGateway.listTenantChanges")(function* (tenantID: Tenant.ID) {
  const store = yield* ControlPlaneStore.Service
  const github = yield* GitHubApp.Service
  const linked = yield* store.listGitHubInstallations(tenantID)
  const access = GitHub.accessOf(linked)
  const failed: Array<BwfError.ServiceUnavailableError> = []
  const orNone = <A, R>(list: Effect.Effect<ReadonlyArray<A>, BwfError.ServiceUnavailableError, R>) =>
    list.pipe(
      Effect.catch((error) => {
        failed.push(error)
        return Effect.as(Effect.logWarning("Showing the changes without what didn't answer", error.message), [])
      }),
    )

  const braid = yield* orNone(resolveTenantBraid(tenantID).pipe(Effect.map((resolved) => [resolved])))
  const repos = braid.flatMap((resolved) => resolved.repos)
  const held = new Set(repos.map((entry) => entry.repo.fullName.toLowerCase()))
  const [ofBraid, ofGitHub] = yield* Effect.all(
    [
      Effect.forEach(repos, (entry) => orNone(entry.client.changes(entry.repo).pipe(Effect.map((item) => [item]))), {
        concurrency: 4,
      }),
      Effect.forEach(
        linked.filter((account) => account.allRepositories || account.repositories.length > 0),
        ({ id }) =>
          orNone(github.changes(id, (name) => !held.has(name.toLowerCase()) && GitHub.covers(access, id, name))),
        { concurrency: 4 },
      ),
    ],
    { concurrency: 2 },
  )
  const found = [...ofBraid.flat(), ...ofGitHub.flat()]
  if (found.length === 0 && failed.length > 0) return yield* failed[0]
  return {
    connected: linked.length > 0 || braid.some((resolved) => resolved.connected),
    repos: found.map((item) => item.main.repo),
    changes: found.flatMap((item) => item.changes).toSorted((a, b) => b.updatedAt - a.updatedAt),
    main: found.map((item) => item.main),
  }
})

/** Undefined when the tenant has no such change, or may not see it. */
export const findTenantChange = Effect.fn("EdgeGateway.findTenantChange")(function* (
  tenantID: Tenant.ID,
  id: Change.ID,
) {
  const repo = GitHubChanges.repositoryOf(id)
  if (!repo) {
    const resolved = yield* resolveTenantBraid(tenantID)
    return yield* resolved.change(id)
  }
  const store = yield* ControlPlaneStore.Service
  const github = yield* GitHubApp.Service
  const linked = yield* store.listGitHubInstallations(tenantID)
  if (linked.length === 0) return undefined
  const installation = yield* installationOf(repo)
  if (installation === undefined || !GitHub.covers(GitHub.accessOf(linked), installation, repo)) return undefined
  return yield* github.change(installation, id)
})
