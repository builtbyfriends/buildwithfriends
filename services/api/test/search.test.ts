import { afterEach, describe, expect, test } from "bun:test"
import type { Braid } from "@bwf/core/changes/braid"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { GitHubApp } from "@bwf/core/github/app"
import { Change } from "@bwf/schema/change"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import { Run } from "@bwf/schema/run"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect } from "effect"
import type { UpstreamTargets } from "../src/gateway.js"
import { clearSearchCaches, executeUnifiedSearch } from "../src/search-routes.js"

const alice = User.ID.make("usr_alice")
const tenantID = Tenant.ID.make("ten_acme")
const projectID = Project.ID.make("prj_app")
const instID = GitHub.InstallationID.make(42)
const repoName = GitHub.RepositoryName.make("search-org/app")

afterEach(() => {
  clearSearchCaches()
})

async function setupFixture() {
  const store = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* ControlPlaneStore.Service
    }).pipe(Effect.provide(MemoryControlPlaneStore.layer())),
  )
  await Effect.runPromise(
    store.createTenantWithOwner({
      id: tenantID,
      name: "Acme",
      slug: Slug.make("acme"),
      ownerID: alice,
      defaultChannels: [],
      now: 1_000,
    }),
  )
  await Effect.runPromise(
    store.addGitHubInstallations({
      tenantID,
      installations: [{ id: instID, account: "acme", accountType: "Organization" }],
      addedBy: alice,
      now: 1_000,
    }),
  )
  await Effect.runPromise(
    store.chooseGitHubRepositories(tenantID, instID, { allRepositories: false, repositories: [repoName] }),
  )
  await Effect.runPromise(
    store.createProject({
      id: projectID,
      tenantID,
      name: "App",
      slug: Slug.make("app"),
      repo: repoName,
      now: 1_000,
    }),
  )
  return { store, tenantID }
}

function makeTargets(counters: { social: number; hub: number }): UpstreamTargets {
  return {
    forwardSocial: async () => {
      counters.social += 1
      return Response.json({
        searchID: "srch_social",
        query: "",
        total: 0,
        offset: 0,
        limit: 20,
        hasMore: false,
        tookMs: 1,
        hits: [],
      })
    },
    forwardUserHub: async () => {
      counters.hub += 1
      return Response.json({
        searchID: "srch_hub",
        query: "",
        total: 0,
        offset: 0,
        limit: 20,
        hasMore: false,
        tookMs: 1,
        hits: [],
      })
    },
    forwardOpenCode: async () => new Response(null, { status: 404 }),
    forwardSandbox: async () => new Response(null, { status: 404 }),
    forwardPreview: async () => new Response(null, { status: 404 }),
  }
}

const fakeGithub: GitHubApp.Interface = {
  installURL: "",
  authorizeURL: () => Effect.succeed(""),
  verifyState: () => Effect.fail(new BwfError.InvalidRequestError({ message: "" })),
  userInstallations: () => Effect.succeed([]),
  repositoryInstallation: (fullName) => Effect.succeed(fullName === repoName ? instID : undefined),
  changes: () => Effect.succeed([]),
  change: () => Effect.succeed(undefined),
  source: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: "" })),
  installationRepositories: () =>
    Effect.succeed([new GitHub.Repository({ fullName: repoName, installationID: instID, private: true })]),
}

function makeFakeBraid(calls: { files: number; commits: number; code: number; changes: number }): Braid.Interface {
  return {
    gateOf: () => undefined,
    repos: Effect.succeed([{ name: "app", fullName: repoName }]),
    changes: () =>
      Effect.sync(() => {
        calls.changes += 1
        return {
          changes: [
            new Change.Summary({
              id: Change.ID.make("chg_fts_1"),
              repo: repoName,
              title: "Add full-text search for files and commits",
              status: "open",
              author: "Alice",
              branch: "full-text-search-files",
              updatedAt: Date.now() - 1_000,
              added: 120,
              removed: 14,
              files: 5,
            }),
          ],
          main: new Change.Main({ repo: repoName, status: "healthy", since: Date.now() - 10_000 }),
        }
      }),
    change: () => Effect.succeed(undefined),
    files: () =>
      Effect.sync(() => {
        calls.files += 1
        return {
          sha: "abc1234deadbeef",
          paths: ["packages/core/src/search/engine.ts", "packages/desktop/src/search.blood", "README.md"],
        }
      }),
    commits: () =>
      Effect.sync(() => {
        calls.commits += 1
        return [
          {
            sha: "abc1234deadbeef",
            author: "Alice",
            committedAt: Date.now() - 2_000,
            title: "feat(search): optimize FTS5 prefix indexing",
            body: "Adds prefix='2 3' and indexed dirty queue.",
          },
        ]
      }),
    listFiles: () => Effect.succeed({ sha: "abc1234deadbeef", entries: [] }),
    readFile: () => Effect.succeed(undefined),
    searchCode: (_repo, query) =>
      Effect.sync(() => {
        calls.code += 1
        if (query.toLowerCase().includes("search")) {
          return {
            sha: "abc1234deadbeef",
            hits: [{ path: "packages/core/src/search/engine.ts", line: 42, text: "export function queryIndex(...)" }],
          }
        }
        return { sha: "abc1234deadbeef", hits: [] }
      }),
    runs: () => Effect.succeed(new Run.List({ runs: [], locks: [] })),
    run: () => Effect.succeed(undefined),
    log: () => Effect.succeed(undefined),
  }
}

describe("executeUnifiedSearch", () => {
  test("searches Braid files, code grep, commits, and changes and caches lookups", async () => {
    const { store, tenantID } = await setupFixture()
    const counters = { social: 0, hub: 0 }
    const braidCalls = { files: 0, commits: 0, code: 0, changes: 0 }
    const braid = makeFakeBraid(braidCalls)

    const res = await executeUnifiedSearch({
      tenantID,
      userID: alice,
      query: "search",
      store,
      targets: makeTargets(counters),
      braid,
      github: fakeGithub,
    })

    const kinds = new Set(res.hits.map((h) => h.kind))
    expect(kinds.has("file")).toBe(true)
    expect(kinds.has("commit")).toBe(true)
    expect(kinds.has("change")).toBe(true)
    expect(res.hits.find((h) => h.kind === "file" && h.title === "packages/core/src/search/engine.ts")?.snippet).toBe(
      "L42: export function queryIndex(...)",
    )
    expect(res.hits.find((h) => h.kind === "commit" && h.id.includes("abc1234"))).toBeDefined()
    expect(res.hits.find((h) => h.kind === "change" && h.id === "chg_fts_1")).toBeDefined()
    expect(braidCalls).toEqual({ files: 1, commits: 1, code: 1, changes: 1 })

    // Repeat query reuses cached Braid tree and commits without re-fetching
    const res2 = await executeUnifiedSearch({
      tenantID,
      userID: alice,
      query: "abc1234",
      kinds: ["commit", "file"],
      store,
      targets: makeTargets(counters),
      braid,
      github: fakeGithub,
    })
    expect(res2.hits.some((h) => h.kind === "commit" && h.title.startsWith("abc1234"))).toBe(true)
    expect(braidCalls.files).toBe(1)
    expect(braidCalls.commits).toBe(1)
    expect(braidCalls.changes).toBe(1)
  })

  test("skips TenantSocialDO and UserHubDO when kinds only request files or commits", async () => {
    const { store, tenantID } = await setupFixture()
    const counters = { social: 0, hub: 0 }
    const braidCalls = { files: 0, commits: 0, code: 0, changes: 0 }

    const res = await executeUnifiedSearch({
      tenantID,
      userID: alice,
      query: "engine.ts",
      kinds: ["file"],
      store,
      targets: makeTargets(counters),
      braid: makeFakeBraid(braidCalls),
      github: fakeGithub,
    })

    expect(res.hits.map((h) => h.title)).toContain("packages/core/src/search/engine.ts")
    expect(counters.social).toBe(0)
    expect(counters.hub).toBe(0)
    expect(braidCalls.commits).toBe(0)
    expect(braidCalls.changes).toBe(0)
  })
})
