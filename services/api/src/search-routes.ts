import { Braid } from "@bwf/core/changes/braid"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHubApp } from "@bwf/core/github/app"
import { SearchEngine } from "@bwf/core/search/engine"
import type { Change } from "@bwf/schema/change"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Effect, Layer, Option, Predicate, Schema } from "effect"
import type { UpstreamTargets } from "./gateway.js"
import { resolveTenantBraid } from "./braid-repos.js"
import type { TenantBraidRepo } from "./braid-repos.js"

const SOCIAL_KINDS = new Set<SearchEngine.SearchKind>([
  "issue",
  "card",
  "decision",
  "document",
  "memory",
  "member",
  "message",
  "room_message",
  "issue_comment",
  "media",
  "thread",
])
const HUB_KINDS = new Set<SearchEngine.SearchKind>(["attention", "memory", "decision"])

const BRAID_TIMEOUT_MS = 1_500
const MAX_SEARCH_REPOS = 4
const CACHE_LIMIT = 64
const CODE_CACHE_LIMIT = 128
const CHANGE_TTL_MS = 30_000
const COMMIT_TTL_MS = 60_000
const TREE_TTL_MS = 120_000
const CODE_TTL_MS = 60_000

interface CacheEntry<T> {
  readonly value: T
  readonly until: number
}

const changeCache = new Map<string, CacheEntry<ReadonlyArray<Change.Summary>>>()
const treeCache = new Map<string, CacheEntry<Braid.FileTree>>()
const commitCache = new Map<string, CacheEntry<ReadonlyArray<Braid.Commit>>>()
const codeSearchCache = new Map<string, CacheEntry<ReadonlyArray<Braid.CodeHit>>>()

function readCache<K, V>(map: Map<K, CacheEntry<V>>, key: K, now: number): V | undefined {
  const hit = map.get(key)
  if (!hit) return undefined
  if (hit.until <= now) {
    map.delete(key)
    return undefined
  }
  return hit.value
}

function writeCache<K, V>(
  map: Map<K, CacheEntry<V>>,
  key: K,
  value: V,
  ttlMs: number,
  maxEntries: number,
  now: number,
) {
  if (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, { value, until: now + ttlMs })
}

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), BRAID_TIMEOUT_MS)
    }),
  ])
}

export function clearSearchCaches(): void {
  changeCache.clear()
  treeCache.clear()
  commitCache.clear()
  codeSearchCache.clear()
}

export function parseKinds(
  raw: ReadonlyArray<string> | string | undefined,
): ReadonlyArray<SearchEngine.SearchKind> | undefined {
  if (!raw) return undefined
  const items = Predicate.isString(raw) ? raw.split(",") : raw
  const valid: Array<SearchEngine.SearchKind> = []
  for (const item of items) {
    const normalized = item.trim().toLowerCase()
    const match = SearchEngine.ALL_SEARCH_KINDS.find((k) => k === normalized)
    if (match) valid.push(match)
  }
  return valid.length > 0 ? valid : undefined
}

export interface UnifiedSearchInput {
  readonly tenantID: Tenant.ID
  readonly userID: User.ID
  readonly query: string
  readonly kinds?: ReadonlyArray<SearchEngine.SearchKind>
  readonly scopeID?: string
  readonly author?: string
  readonly after?: number
  readonly before?: number
  readonly limit?: number
  readonly offset?: number
  readonly searchID?: string
  readonly includePersonal?: boolean
  readonly store: ControlPlaneStore.Interface
  readonly targets: UpstreamTargets
  readonly braid?: Braid.Interface
  readonly github?: GitHubApp.Interface
}

const SearchHitSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(SearchEngine.ALL_SEARCH_KINDS),
  scopeID: Schema.String,
  title: Schema.String,
  snippet: Schema.String,
  authorName: Schema.String,
  updatedAt: Schema.Number,
  score: Schema.Number,
  spaceID: Schema.optionalKey(Schema.String),
  extra: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

const SearchResponseSchema = Schema.Struct({
  searchID: Schema.String,
  query: Schema.String,
  total: Schema.Number,
  offset: Schema.Number,
  limit: Schema.Number,
  hasMore: Schema.Boolean,
  tookMs: Schema.Number,
  hits: Schema.Array(SearchHitSchema),
})

const decodeSearchResponse = Schema.decodeUnknownOption(SearchResponseSchema)

async function fetchDoSearch(fetcher: () => Promise<Response>): Promise<SearchEngine.SearchResponse | null> {
  const response = await fetcher().catch(() => null)
  if (!response || !response.ok) return null
  const raw: unknown = await response.json().catch(() => null)
  return Option.getOrNull(decodeSearchResponse(raw))
}

async function resolveVisibleBraidRepos(
  tenantID: Tenant.ID,
  store: ControlPlaneStore.Interface,
  braid: Braid.Interface,
  github: GitHubApp.Interface,
): Promise<ReadonlyArray<TenantBraidRepo>> {
  const layer = Layer.mergeAll(
    Layer.succeed(ControlPlaneStore.Service, store),
    Layer.succeed(Braid.Service, braid),
    Layer.succeed(GitHubApp.Service, github),
  )
  const resolved = await withTimeout(
    Effect.runPromise(resolveTenantBraid(tenantID).pipe(Effect.provide(layer))),
    undefined,
  )
  return (resolved?.repos ?? []).slice(0, MAX_SEARCH_REPOS)
}

const EMPTY_CHANGES: ReadonlyArray<Change.Summary> = []
const EMPTY_COMMITS: ReadonlyArray<Braid.Commit> = []
const EMPTY_CODE_HITS: ReadonlyArray<Braid.CodeHit> = []

async function loadBraidChanges(
  tenantID: Tenant.ID,
  repos: ReadonlyArray<TenantBraidRepo>,
  now: number,
): Promise<ReadonlyArray<Change.Summary>> {
  const cached = readCache(changeCache, tenantID, now)
  if (cached) return cached
  const batches = await Promise.all(
    repos.map(({ repo, client }) =>
      withTimeout(
        Effect.runPromise(client.changes(repo)).then((res) => res.changes),
        EMPTY_CHANGES,
      ),
    ),
  )
  const flat = batches.flat()
  writeCache(changeCache, tenantID, flat, CHANGE_TTL_MS, CACHE_LIMIT, now)
  return flat
}

async function loadBraidTree(entry: TenantBraidRepo, now: number): Promise<Braid.FileTree | undefined> {
  const cached = readCache(treeCache, entry.repo.fullName, now)
  if (cached) return cached
  const tree = await withTimeout(Effect.runPromise(entry.client.files(entry.repo)), undefined)
  if (tree && tree.paths.length > 0) writeCache(treeCache, entry.repo.fullName, tree, TREE_TTL_MS, CACHE_LIMIT, now)
  return tree
}

async function loadBraidCommits(entry: TenantBraidRepo, now: number): Promise<ReadonlyArray<Braid.Commit>> {
  const cached = readCache(commitCache, entry.repo.fullName, now)
  if (cached) return cached
  const commits = await withTimeout(Effect.runPromise(entry.client.commits(entry.repo, 100)), EMPTY_COMMITS)
  if (commits.length > 0) writeCache(commitCache, entry.repo.fullName, commits, COMMIT_TTL_MS, CACHE_LIMIT, now)
  return commits
}

async function searchBraidCode(
  entry: TenantBraidRepo,
  query: string,
  now: number,
): Promise<ReadonlyArray<Braid.CodeHit>> {
  const key = `${entry.repo.fullName}\0${query.toLowerCase()}`
  const cached = readCache(codeSearchCache, key, now)
  if (cached) return cached
  const res = await withTimeout(
    Effect.runPromise(entry.client.searchCode(entry.repo, query, 15)).then((out) => out.hits),
    EMPTY_CODE_HITS,
  )
  writeCache(codeSearchCache, key, res, CODE_TTL_MS, CODE_CACHE_LIMIT, now)
  return res
}

function matchesQuery(haystack: string, lowerQuery: string, tokens: ReadonlyArray<string>): boolean {
  return haystack.includes(lowerQuery) || (tokens.length > 0 && tokens.every((token) => haystack.includes(token)))
}

/**
 * Scatter-gathers full-text search across TenantSocialDO (messages, issues, comments,
 * board cards, Linear documents, project rooms, memory, decisions, media, members),
 * UserHubDO (attention, personal memory), ControlPlaneStore (channels, projects),
 * and Braid (changes, repo files, code grep, and git commits), merging with
 * deterministic integer ranking.
 */
export async function executeUnifiedSearch(input: UnifiedSearchInput): Promise<SearchEngine.SearchResponse> {
  const startedAt = Date.now()
  const now = startedAt
  const query = input.query.trim()
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100))
  const offset = Math.max(0, input.offset ?? 0)

  if (query.length === 0 && !input.searchID) {
    return {
      searchID: "",
      query: "",
      total: 0,
      offset,
      limit,
      hasMore: false,
      tookMs: 0,
      hits: [],
    }
  }

  const doPayload: SearchEngine.SearchQueryInput = {
    query,
    kinds: input.kinds,
    scopeID: input.scopeID,
    author: input.author,
    after: input.after,
    before: input.before,
    limit: Math.min(100, offset + limit + 25),
    offset: 0,
    searchID: input.searchID,
    now,
  }

  const shouldSearchSocial = !input.kinds || input.kinds.some((k) => SOCIAL_KINDS.has(k))
  const shouldSearchHub = input.includePersonal !== false && (!input.kinds || input.kinds.some((k) => HUB_KINDS.has(k)))
  const shouldSearchChannels = !input.searchID && (!input.kinds || input.kinds.includes("channel"))
  const shouldSearchProjects = !input.searchID && (!input.kinds || input.kinds.includes("project"))
  const hasBraid = !input.searchID && !!input.braid && !!input.github
  const shouldSearchChanges = hasBraid && (!input.kinds || input.kinds.includes("change"))
  const shouldSearchFiles = hasBraid && (!input.kinds || input.kinds.includes("file"))
  const shouldSearchCommits = hasBraid && (!input.kinds || input.kinds.includes("commit"))
  const needsBraidRepos = shouldSearchChanges || shouldSearchFiles || shouldSearchCommits

  const [socialRes, hubRes, channels, projects, braidRepos] = await Promise.all([
    shouldSearchSocial
      ? fetchDoSearch(() =>
          input.targets.forwardSocial(
            input.tenantID,
            new Request("https://social.internal/__bwf_internal__/search", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-bwf-tenant-id": input.tenantID,
                "x-bwf-user-id": input.userID,
              },
              body: JSON.stringify(doPayload),
            }),
          ),
        )
      : Promise.resolve(null),
    shouldSearchHub
      ? fetchDoSearch(() =>
          input.targets.forwardUserHub(
            input.userID,
            new Request("https://user-hub.internal/__bwf_internal__/search", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                ...doPayload,
                searchID: undefined,
                limit: Math.min(50, offset + limit + 10),
              }),
            }),
          ),
        )
      : Promise.resolve(null),
    shouldSearchChannels
      ? Effect.runPromise(input.store.listChannels(input.tenantID)).catch(() => [])
      : Promise.resolve([]),
    shouldSearchProjects
      ? Effect.runPromise(input.store.listProjects(input.tenantID)).catch(() => [])
      : Promise.resolve([]),
    needsBraidRepos && input.braid && input.github
      ? resolveVisibleBraidRepos(input.tenantID, input.store, input.braid, input.github)
      : Promise.resolve([]),
  ])

  const merged: Array<SearchEngine.SearchHit> = []
  const seen = new Set<string>()
  const pushHit = (hit: SearchEngine.SearchHit) => {
    const key = `${hit.kind}:${hit.id}`
    if (seen.has(key)) return
    seen.add(key)
    merged.push(hit)
  }

  if (socialRes) {
    for (const hit of socialRes.hits) {
      pushHit({ ...hit, spaceID: input.tenantID })
    }
  }
  if (hubRes) {
    for (const hit of hubRes.hits) {
      if (hit.scopeID && hit.scopeID !== "personal" && hit.scopeID !== input.tenantID) continue
      pushHit(hit)
    }
  }

  if (query.length > 0) {
    const tokens = SearchEngine.tokenizeQuery(query)
    const lowerQuery = query.toLowerCase()
    const authorFilter = input.author?.trim().toLowerCase()

    if (shouldSearchChannels) {
      for (const ch of channels) {
        if (input.scopeID && ch.id !== input.scopeID) continue
        const haystack = `${ch.name} ${ch.kind}`.toLowerCase()
        if (!matchesQuery(haystack, lowerQuery, tokens)) continue
        pushHit({
          id: ch.id,
          kind: "channel",
          scopeID: ch.id,
          title: `#${ch.name}`,
          snippet: `${ch.kind} channel`,
          authorName: "",
          updatedAt: ch.createdAt,
          score: SearchEngine.scoreHit({
            kind: "channel",
            title: ch.name,
            snippet: ch.kind,
            authorName: "",
            updatedAt: ch.createdAt,
            query,
            tokens,
            now,
          }),
          spaceID: input.tenantID,
          extra: { channelKind: ch.kind },
        })
      }
    }

    if (shouldSearchProjects) {
      for (const proj of projects) {
        if (input.scopeID && proj.id !== input.scopeID) continue
        const haystack = `${proj.name} ${proj.slug} ${proj.repo ?? ""}`.toLowerCase()
        if (!matchesQuery(haystack, lowerQuery, tokens)) continue
        pushHit({
          id: proj.id,
          kind: "project",
          scopeID: proj.id,
          title: proj.name,
          snippet: proj.repo ? `${proj.slug} · ${proj.repo}` : proj.slug,
          authorName: "",
          updatedAt: proj.updatedAt,
          score: SearchEngine.scoreHit({
            kind: "project",
            title: proj.name,
            snippet: proj.slug,
            authorName: "",
            updatedAt: proj.updatedAt,
            query,
            tokens,
            now,
          }),
          spaceID: input.tenantID,
          extra: proj.repo ? { slug: proj.slug, repo: proj.repo } : { slug: proj.slug },
        })
      }
    }

    const scopedRepos = input.scopeID ? braidRepos.filter((r) => r.repo.fullName === input.scopeID) : braidRepos
    if (scopedRepos.length > 0) {
      const [changes, fileResults, commitResults] = await Promise.all([
        shouldSearchChanges ? loadBraidChanges(input.tenantID, scopedRepos, now) : Promise.resolve([]),
        shouldSearchFiles
          ? Promise.all(
              scopedRepos.map(async (entry) => {
                const [tree, codeHits] = await Promise.all([
                  loadBraidTree(entry, now),
                  query.length >= 2 ? searchBraidCode(entry, query, now) : Promise.resolve([]),
                ])
                const pathHits: Array<{ readonly path: string; readonly filenameMatch: boolean }> = []
                for (const path of tree?.paths ?? []) {
                  const lowerPath = path.toLowerCase()
                  if (!matchesQuery(lowerPath, lowerQuery, tokens)) continue
                  const filename = lowerPath.slice(lowerPath.lastIndexOf("/") + 1)
                  pathHits.push({ path, filenameMatch: filename.includes(lowerQuery) })
                  if (pathHits.length >= 40) break
                }
                return { repo: entry.repo.fullName, sha: tree?.sha ?? "", pathHits, codeHits }
              }),
            )
          : Promise.resolve([]),
        shouldSearchCommits
          ? Promise.all(
              scopedRepos.map(async (entry) => ({
                repo: entry.repo.fullName,
                commits: await loadBraidCommits(entry, now),
              })),
            )
          : Promise.resolve([]),
      ])

      for (const ch of changes) {
        if (input.scopeID && ch.repo !== input.scopeID) continue
        if (authorFilter && !ch.author.toLowerCase().includes(authorFilter)) continue
        if (input.after !== undefined && ch.updatedAt < input.after) continue
        if (input.before !== undefined && ch.updatedAt > input.before) continue
        const haystack = `${ch.title} ${ch.branch ?? ""} ${ch.author} ${ch.repo} ${ch.id} ${ch.status}`.toLowerCase()
        if (!matchesQuery(haystack, lowerQuery, tokens)) continue
        const branchPart = ch.branch ? ` · ${ch.branch}` : ""
        const snippet = `${ch.repo} · ${ch.status}${branchPart} · ${ch.files} files (+${ch.added}/-${ch.removed})`
        pushHit({
          id: ch.id,
          kind: "change",
          scopeID: ch.repo,
          title: ch.title,
          snippet,
          authorName: ch.author,
          updatedAt: ch.updatedAt,
          score: SearchEngine.scoreHit({
            kind: "change",
            title: ch.title,
            snippet,
            authorName: ch.author,
            updatedAt: ch.updatedAt,
            query,
            tokens,
            now,
          }),
          spaceID: input.tenantID,
          extra: ch.branch
            ? { repo: ch.repo, status: ch.status, branch: ch.branch }
            : { repo: ch.repo, status: ch.status },
        })
      }

      for (const { repo, sha, pathHits, codeHits } of fileResults) {
        for (const code of codeHits) {
          const snippet = code.text ? `L${code.line}: ${code.text}` : `${repo} · ${code.path}`
          pushHit({
            id: `${repo}:${code.path}`,
            kind: "file",
            scopeID: repo,
            title: code.path,
            snippet,
            authorName: "",
            updatedAt: now,
            score: SearchEngine.scoreHit({
              kind: "file",
              title: code.path,
              snippet,
              authorName: "",
              updatedAt: now,
              query,
              tokens,
              now,
            }),
            spaceID: input.tenantID,
            extra: sha
              ? { repo, path: code.path, line: String(code.line), sha }
              : { repo, path: code.path, line: String(code.line) },
          })
        }

        for (const { path, filenameMatch } of pathHits) {
          const snippet = `${repo} · ${path}`
          const score =
            SearchEngine.scoreHit({
              kind: "file",
              title: path,
              snippet,
              authorName: "",
              updatedAt: now,
              query,
              tokens,
              now,
            }) + (filenameMatch ? 1_000 : 0)
          pushHit({
            id: `${repo}:${path}`,
            kind: "file",
            scopeID: repo,
            title: path,
            snippet,
            authorName: "",
            updatedAt: now,
            score,
            spaceID: input.tenantID,
            extra: sha ? { repo, path, sha } : { repo, path },
          })
        }
      }

      for (const { repo, commits } of commitResults) {
        for (const commit of commits) {
          if (authorFilter && !commit.author.toLowerCase().includes(authorFilter)) continue
          if (input.after !== undefined && commit.committedAt < input.after) continue
          if (input.before !== undefined && commit.committedAt > input.before) continue
          const message = commit.body ? `${commit.title}\n${commit.body}` : commit.title
          const haystack = `${commit.sha} ${message} ${commit.author} ${repo}`.toLowerCase()
          if (!matchesQuery(haystack, lowerQuery, tokens)) continue
          const shortSha = commit.sha.slice(0, 7)
          const title = `${shortSha} ${commit.title}`
          const snippet = commit.body ? SearchEngine.centeredSnippet(message, query) : `${repo} · ${shortSha}`
          pushHit({
            id: `${repo}@${commit.sha}`,
            kind: "commit",
            scopeID: repo,
            title,
            snippet,
            authorName: commit.author,
            updatedAt: commit.committedAt,
            score: SearchEngine.scoreHit({
              kind: "commit",
              title,
              snippet,
              authorName: commit.author,
              updatedAt: commit.committedAt,
              query,
              tokens,
              now,
            }),
            spaceID: input.tenantID,
            extra: {
              repo,
              sha: commit.sha,
            },
          })
        }
      }
    }
  }

  merged.sort(SearchEngine.compareHits)
  const page = merged.slice(offset, offset + limit)
  const total = Math.max(merged.length, socialRes?.total ?? 0)
  return {
    searchID: socialRes?.searchID || input.searchID || "",
    query: query || socialRes?.query || "",
    total,
    offset,
    limit,
    hasMore: offset + page.length < total,
    tookMs: Math.max(0, Date.now() - startedAt),
    hits: page,
  }
}
