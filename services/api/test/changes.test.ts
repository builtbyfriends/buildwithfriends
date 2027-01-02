import { afterAll, describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { Braid } from "@bwf/core/changes/braid"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { GitHubApp } from "@bwf/core/github/app"
import { GitHubChanges } from "@bwf/core/github/changes"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"
import { allowLoopbackBraidUrlLayer, braidAiSyncLayer } from "../src/braid-repos.js"

const decodeBraidInput = Schema.decodeUnknownSync(
  Schema.Struct({
    repo: Schema.optionalKey(Schema.String),
    change: Schema.optionalKey(Schema.String),
    run: Schema.optionalKey(Schema.String),
    offset: Schema.optionalKey(Schema.Number),
  }),
)
const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeInviteLink = Schema.decodeUnknownSync(InviteLink.Info)
const decodeChangesList = Schema.decodeUnknownSync(
  Schema.Struct({
    repos: Schema.Array(Schema.String),
    changes: Schema.Array(Schema.JsonObject),
  }),
)
const decodeRunsList = Schema.decodeUnknownSync(
  Schema.Struct({
    runs: Schema.Array(Schema.JsonObject),
    locks: Schema.Array(Schema.JsonObject),
  }),
)

const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
const people = {
  tok_alice: { userID: User.ID.make("usr_alice1"), email: "alice@bwf.example", name: "Alice" },
  tok_vera: { userID: User.ID.make("usr_vera1"), email: "vera@bwf.example", name: "Vera" },
  tok_bob: { userID: User.ID.make("usr_bob1"), email: "bob@bwf.example", name: "Bob" },
}
const peopleByToken = new Map<string, (typeof people)[keyof typeof people]>(Object.entries(people))
const acme = GitHub.InstallationID.make(7)
const plain = GitHub.InstallationID.make(8)
const gated = GitHub.InstallationID.make(9)
const elsewhere = GitHub.InstallationID.make(99)
const solo = GitHub.InstallationID.make(11)

const row = (id: string, repo: string) => ({
  id,
  repo,
  title: `Change ${id}`,
  state: "verified",
  agent: "Robin",
  author: "Robin",
  commit: "c0ffee",
  branch: "",
  landed_at: 1_700_000_000_000,
  added: 1,
  removed: 1,
  files: 1,
})
/** What Braid has of commits that it found on GitHub, newest first: one that it took back out, and two without a run. */
const synced = [
  { title: "revert(quarantine): bad00000bad00000", commit: "4e4e4e4e4e4e" },
  { title: "chore: update everything", commit: "bad00000bad00000" },
  { title: "fix: two", commit: "2222222222" },
  { title: "fix: one", commit: "1111111111" },
  { title: "fix: before", commit: "0000000000" },
].map((item, i) => ({
  ...row(`plain-${i}`, "plain"),
  ...item,
  state: "admitted",
  branch: "main",
  landed_at: 1_700_000_000_000 - i,
}))
const diff = [
  "diff --git a/src/a b.ts b/src/a b.ts",
  "--- a/src/a b.ts\t",
  "+++ b/src/a b.ts\t",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "diff --git a/logo.png b/logo.png",
  "new file mode 100644",
  "Binary files /dev/null and b/logo.png differ",
  "",
].join("\n")

const run = (id: string, repo: string) => ({
  id,
  repo,
  domain: "app",
  from: "aaa",
  to: "bbb",
  started_at: 1_700_000_000_000,
  finished_at: null,
  dry_run: false,
  workflows: [
    { file: "check.yml", name: "check", status: "running", reason: "Runs on every push", matched: ["src/a.ts"] },
  ],
})

const landed = "ab".repeat(20)
const bad = "ba".repeat(20)
const chat = "c4".repeat(32)
/** Our Braid's second address, where it couldn't check two changes that are on the main branch, and one that isn't. */
const stuckBraid = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/api/list_repos") return Response.json([{ repo: "gated", full_name: "acme/gated" }])
    if (pathname === "/api/list_runs") {
      const passed = { ...run("good-run", "gated"), to: landed, finished_at: 2 }
      const workflows = passed.workflows.map((item) => ({ ...item, status: "success" }))
      return Response.json({ runs: [{ ...passed, workflows }], locks: [] })
    }
    return Response.json([
      { ...row("on-a-branch", "gated"), state: "needs_hil", commit: "ef".repeat(20), landed_at: 4 },
      { ...row("stuck-2", "gated"), state: "needs_hil", commit: stuck, landed_at: 3, failed_checks: 1 },
      { ...row("stuck-1", "gated"), state: "fix_forward", commit: bad, landed_at: 2, failed_checks: 1 },
      { ...row("good", "gated"), commit: landed, landed_at: 1, failed_checks: 1 },
      { ...row("older", "gated"), commit: "0a".repeat(20), landed_at: 0 },
    ])
  },
})
/** What the gate has of a repository where one change broke the main branch. */
const gate = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (request.headers.get("authorization") !== "Bearer gate-key") return new Response("", { status: 401 })
    const proofs = [
      { label: "The log", url: "https://proof.bwf.example/a.txt" },
      { label: "In dark", url: "https://proof.bwf.example/b.png" },
    ]
    if (pathname === "/landings") {
      const entry = {
        title: "Pages open at once",
        audience: "people",
        why: { words: "“It takes forever”", who: "Vera" },
        before: { text: "Ten seconds", media: "https://proof.bwf.example/old.png" },
        now: [{ text: "None", missing: "It's a speed" }],
        tried: [{ text: "Opened ten pages", evidence: "https://proof.bwf.example/film.mp4" }],
        partOf: bad.slice(0, 7),
      }
      return Response.json([
        { commitSha: landed, proofs, entry },
        { commitSha: bad, proofs: [], entry: null },
        { commitSha: stuck, proofs: [], entry: { ...entry, partOf: undefined } },
      ])
    }
    if (pathname === `/context/${chat}/messages`) {
      return Response.json({
        agent: "claude-code",
        messages: [{ id: "m1", role: "user", text: "Make it quick", at: "2026-12-29T10:00:00Z" }],
        wrote: [{ path: "a.ts", name: "open", message: "m1" }],
      })
    }
    const known = pathname === `/landings/${landed}`
    if (!known && pathname !== `/landings/${bad}`) return new Response("", { status: 404 })
    return Response.json({
      landing: {
        commitSha: pathname.slice(-40),
        reason: "People wait too long",
        agent: "claude-code",
        landedAt: "2026-12-29T10:00:00.000Z",
        checks: [{ name: "ts:lint", command: "bun run lint", passed: true, durationMs: 900 }],
        merges: [{ path: "a.ts", name: "open", by: "agent" }],
        chatRef: known ? `r2://bwf-context/${chat}` : null,
        undone: null,
      },
      parts: known ? [{ change: "changed", kind: "function", name: "open", path: "a.ts", line: 3, endLine: 9 }] : null,
    })
  },
})
const stuck = "cd".repeat(20)
/** Newest first: what the checks said about each of these. */
const watched = [
  { id: "gated-2", commit: bad, at: 3, status: "failure" },
  { id: "gated-1", commit: landed, at: 2, status: "success" },
]

const asked: Array<{ readonly path: string; readonly key: string | null; readonly access: string | null }> = []
const braid = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    asked.push({
      path: pathname,
      key: request.headers.get("authorization"),
      access: request.headers.get("cf-access-client-id"),
    })
    const input = decodeBraidInput(await request.json())
    if (pathname === "/api/list_repos") {
      return Response.json([
        { repo: "app", full_name: "acme/app" },
        { repo: "plain", full_name: "acme/plain" },
        { repo: "gated", full_name: "acme/gated" },
        { repo: "secret", full_name: "other/secret" },
        { repo: "local", full_name: "" },
      ])
    }
    if (pathname === "/api/list_changes") {
      if (input.repo === "plain") return Response.json(synced)
      if (input.repo === "gated") {
        return Response.json(
          watched.map((item) => ({
            ...row(item.id, "gated"),
            state: "admitted",
            commit: item.commit,
            landed_at: item.at,
          })),
        )
      }
      const older = row(`${input.repo}-1`, input.repo!)
      return Response.json([older, { ...older, id: `${input.repo}-2`, failed_checks: 1 }])
    }
    if (pathname === "/api/list_runs" && input.repo === "gated") {
      // A deployment that fails says nothing about the code.
      const deploy = { file: "deploy-services.yml", name: "deploy", status: "failure", reason: "", matched: [] }
      return Response.json({
        runs: watched.map((item) => ({
          ...run(`${item.id}-run`, "gated"),
          to: item.commit,
          started_at: item.at,
          finished_at: item.at + 1,
          workflows: [{ ...deploy, file: "check.yml", name: "check", status: item.status }, deploy],
        })),
        locks: [],
      })
    }
    if (pathname === "/api/get_run" && input.run === "gated-2-run") {
      return Response.json({
        ...run(input.run, "gated"),
        changed_paths: [],
        workflows: [],
        annotations: [
          { level: "warning", message: "Old", workflow: "check", job: "types", step: null },
          { level: "error", message: "a.ts(3): no such name", workflow: "check", job: "types", step: null },
        ],
      })
    }
    if (pathname === "/api/list_runs" && input.repo === "plain") {
      const passed = { file: "check.yml", name: "check", status: "success", reason: "", matched: [] }
      const over = {
        ...run("plain-run", "plain"),
        from: "0000000000",
        to: "2222222222",
        finished_at: 1_700_000_000_009,
      }
      return Response.json({ runs: [{ ...over, workflows: [passed] }], locks: [] })
    }
    if (pathname === "/api/list_runs") {
      const id = `${input.repo}-run`
      return Response.json({
        runs: [run(id, input.repo!)],
        locks: [{ name: "deploy", run: id, workflow: "check.yml", since: 1_700_000_000_000, alive: true }],
      })
    }
    if (pathname === "/api/get_run" && input.run?.endsWith("-run")) {
      const found = run(input.run, input.run.slice(0, -"-run".length))
      const steps = [
        { name: "Checkout", status: "finished", duration_ms: null },
        { name: "Lint", status: "running", duration_ms: null },
      ]
      return Response.json({
        ...found,
        changed_paths: ["src/a.ts"],
        workflows: found.workflows.map((item) => ({
          ...item,
          jobs: [{ name: "typecheck", status: "running", steps }],
        })),
        annotations: [{ level: "warning", message: "Old", workflow: "check", job: "typecheck", step: null }],
      })
    }
    if (pathname === "/api/get_run_log") {
      return Response.json({ text: "::group::Lint\n\u001b[32mok\u001b[0m\n", next: input.offset! + 20, done: false })
    }
    if (input.change === "plain-2") {
      const said = [
        "source: github-sync",
        "commit: 2222222222",
        "author: robin",
        "",
        "fix: two",
        "",
        "It was broken.",
        "",
        "Proof: The page in dark | https://proof.bwf.example/a.png",
        "Co-Authored-By: Claude <claude@bwf.example>",
        "Claude-Session: https://claude.ai/code/session_1",
      ]
      const nothing = { body: "", commits: [], checks: [], diff: "", guide: [], findings: [], notes: [] }
      return Response.json({ ...synced[2], ...nothing, transcript: said.join("\n") })
    }
    const gated = watched.find((item) => item.id === input.change)
    if (gated) {
      const nothing = {
        body: "",
        commits: [],
        checks: [],
        diff: "",
        guide: [],
        findings: [],
        notes: [],
        transcript: "",
      }
      return Response.json({ ...row(gated.id, "gated"), ...nothing, state: "admitted", commit: gated.commit })
    }
    const repo = input.change === "app-1" ? "app" : input.change === "secret-1" ? "secret" : undefined
    if (!repo) return new Response("There is no change", { status: 404 })
    return Response.json({
      ...row(input.change!, repo),
      body: "Why",
      commits: [],
      checks: [
        {
          name: "lint",
          command: "bun lint",
          exit_code: 1,
          duration_ms: 1200,
          log: "::group::lint\n\u001b[;31moops\u001b[0m\n::endgroup::\ndone",
        },
      ],
      diff,
      guide: [{ title: "The name", text: "Start in [[a b|src/a b.ts]].", files: ["src/a b.ts"] }],
      findings: [
        {
          id: "find-1",
          by: "Scout",
          at: 1,
          path: "src/a b.ts",
          line: 1,
          priority: "P1",
          title: "It breaks",
          body: "When it is new.",
          resolved: false,
        },
      ],
      notes: [
        { by: "Robin", at: 2, path: "src/a b.ts", line: 1, finding: "find-1", text: "Fixed." },
        { by: "Robin", at: 3, path: "", line: 0, finding: "", text: "Ready." },
      ],
      transcript: "user: rename it",
    })
  },
})
afterAll(async () => {
  await Promise.all([braid.stop(true), gate.stop(true), stuckBraid.stop(true), foreign.stop(true)])
})

const day = (date: number) => `2026-12-${String(date).padStart(2, "0")}T10:00:00Z`
const pull = (number: number, state: "OPEN" | "CLOSED" | "MERGED", more: object = {}) => ({
  number,
  title: `Pull ${number}`,
  state,
  isDraft: false,
  reviewDecision: null,
  updatedAt: day(number),
  mergedAt: state === "MERGED" ? day(number) : null,
  closedAt: state === "OPEN" ? null : day(number),
  additions: 3,
  deletions: 1,
  changedFiles: 2,
  headRefName: `branch-${number}`,
  baseRefName: "main",
  author: { login: "robin" },
  mergeCommit: null,
  ...more,
})
const commit = (sha: string, date: number, state: string | null, pulls: ReadonlyArray<number> = []) => ({
  oid: sha.repeat(40),
  message: `Commit ${sha}\n\nWhy it is so.`,
  committedDate: day(date),
  additions: 5,
  deletions: 0,
  changedFilesIfAvailable: 1,
  author: { name: "Robin", user: null },
  statusCheckRollup: state && { state },
  associatedPullRequests: { nodes: pulls.map((number) => ({ number, state: "MERGED" })) },
})
/** One that came through `bwf land`, as a part of commit b. */
const told = {
  ...commit("c", 3, "SUCCESS"),
  message: [
    "fix(desktop): keep the list in place",
    "",
    "Title: The list stays where it was",
    "For: people",
    "Why: the list jumps | Robin",
    "Before: It jumped. | no picture: nobody took one",
    "Now: It stays. | https://proof.buildwithfriends.dev/list/now.png",
    "Tried: Opened it twice, and it stayed. | https://proof.buildwithfriends.dev/list/tried.mp4",
    `Part-of: ${"b".repeat(9)}`,
    "",
    "It measures the rows first.",
  ].join("\n"),
}
const askedGitHub: Array<string> = []
/** What GitHub says to an installation with one repository that no Braid holds, and one that our Braid has. */
const onGitHub = GitHubChanges.make({
  token: async (installation) => ({ token: `token-${installation}`, expiresAt: Date.now() + 3_600_000 }),
  fetch: async (address, init) => {
    const { pathname } = new URL(address)
    askedGitHub.push(pathname)
    const key = new Headers(init.headers).get("authorization")
    if (key === `Bearer token-${acme}`) return Response.json({ message: "Suspended" }, { status: 403 })
    if (key !== `Bearer token-${solo}`) return Response.json({ repositories: [] })
    if (pathname === "/installation/repositories") {
      return Response.json({
        repositories: [
          { full_name: "solo/site", archived: false, pushed_at: day(9) },
          { full_name: "acme/app", archived: false, pushed_at: day(9) },
          { full_name: "solo/old", archived: true, pushed_at: day(1) },
        ],
      })
    }
    if (pathname.endsWith("/files")) {
      return Response.json([
        { filename: "a.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+new" },
        { filename: "big.ts", status: "modified", additions: 9, deletions: 9, patch: "x".repeat(60_001) },
      ])
    }
    if (pathname.includes("/commits/")) return Response.json({ files: [] })
    const { query, variables } = decodeQuestion(JSON.parse(String(init.body)))
    if (query.includes("object(oid")) {
      const object = { ...told, statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } }
      return Response.json({ data: { repository: { object } } })
    }
    if (query.includes("pullRequest(number")) {
      if (variables.number !== 4) return Response.json({ data: { repository: { pullRequest: null } } })
      const check = { name: "test", conclusion: "FAILURE", startedAt: day(4), completedAt: day(4), summary: "1 failed" }
      const rollup = { state: "FAILURE", contexts: { nodes: [check] } }
      const said = { author: { login: "vera" }, body: "Looks good", createdAt: day(4) }
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              ...pull(4, "MERGED"),
              body: "Because it was slow.",
              headRefOid: "4".repeat(40),
              mergeCommit: { oid: "d".repeat(40), statusCheckRollup: rollup },
              commits: { nodes: [{ commit: { ...commit("4", 4, null), statusCheckRollup: null } }] },
              comments: { nodes: [said] },
              reviews: { nodes: [{ ...said, body: "" }] },
              reviewThreads: { nodes: [{ id: "t1", path: "a.ts", line: 1, comments: { nodes: [said] } }] },
            },
          },
        },
      })
    }
    askedGitHub.push(...Object.values(variables).map(String))
    return Response.json({
      data: {
        repo0: {
          pullRequests: {
            nodes: [
              pull(6, "OPEN", { reviewDecision: "APPROVED" }),
              pull(5, "MERGED", { baseRefName: "another-branch" }),
              pull(4, "MERGED", { mergeCommit: { oid: "d".repeat(40), statusCheckRollup: { state: "FAILURE" } } }),
              pull(2, "CLOSED"),
            ],
          },
          defaultBranchRef: {
            name: "main",
            target: {
              history: { nodes: [commit("d", 4, "FAILURE", [4]), told, commit("b", 1, null)] },
            },
          },
        },
      },
      errors: [{ message: "Resource not accessible by integration" }],
    })
  },
})
const decodeQuestion = Schema.decodeUnknownSync(
  Schema.Struct({
    query: Schema.String,
    variables: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number])),
  }),
)

const fromGitHub = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => new BwfError.ServiceUnavailableError({ message: "" }) })

const githubLayer = Layer.succeed(
  GitHubApp.Service,
  GitHubApp.Service.of({
    installURL: "",
    authorizeURL: () => Effect.succeed(""),
    verifyState: () => Effect.fail(new BwfError.InvalidRequestError({ message: "" })),
    userInstallations: () => Effect.succeed([]),
    repositoryInstallation: (fullName) =>
      Effect.succeed(
        fullName === "acme/app"
          ? acme
          : fullName === "acme/plain"
            ? plain
            : fullName === "acme/gated"
              ? gated
              : fullName === "solo/site"
                ? solo
                : elsewhere,
      ),
    installationRepositories: () => Effect.succeed([]),
    changes: (installation, wants) => fromGitHub(() => onGitHub.list(installation, wants)),
    change: (installation, id) => fromGitHub(() => onGitHub.change(installation, id)),
    source: () => Effect.fail(new BwfError.ServiceUnavailableError({ message: "" })),
  }),
)

/** Another server that says it has a repository of ours. */
const foreign = Bun.serve({
  port: 0,
  fetch: (request) =>
    Response.json(
      new URL(request.url).pathname === "/api/list_repos"
        ? [{ repo: "gated", full_name: "acme/gated" }]
        : new URL(request.url).pathname === "/api/list_runs"
          ? { runs: [], locks: [] }
          : [{ ...row("foreign-1", "gated"), state: "needs_hil", commit: stuck }],
    ),
})

/** A gateway with one space that is linked to `acme/app`, which Vera can look at, and one of Bob that isn't. */
async function spaces(more: Partial<Pick<Braid.Config, "runs" | "url">> = {}) {
  const storeLayer = MemoryControlPlaneStore.layer()
  const runtimeLayer = Layer.mergeAll(
    Layer.succeed(
      OpenAuth.Service,
      OpenAuth.Service.of({
        verifyToken: (token) => {
          const person = peopleByToken.get(token)
          return person
            ? Effect.succeed(person)
            : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
        },
      }),
    ),
    storeLayer,
    ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
    githubLayer,
    Braid.layer({
      url: braid.url.origin,
      ...more,
      key: "braid-key",
      access: { clientID: "id", clientSecret: "secret" },
      gate: { url: gate.url.origin, key: "gate-key", repo: GitHub.RepositoryName.make("acme/gated"), showsChats: true },
    }),
    allowLoopbackBraidUrlLayer,
  )
  const { gateway, store } = await Effect.runPromise(
    Effect.all({
      store: ControlPlaneStore.Service,
      gateway: makeGateway({
        domains,
        targets: {
          forwardOpenCode: async () => Response.json({ ok: true }),
          forwardSocial: async () => Response.json({ ok: true }),
          forwardPreview: async () => new Response("preview"),
          forwardSandbox: async () => Response.json({ ok: true }),
          forwardUserHub: async () => Response.json({ head: 0 }),
        },
      }),
    }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, Scope.makeUnsafe())),
  )
  const api = (token: keyof typeof people, path: string, body?: unknown, method?: string) =>
    gateway(
      new Request(`https://app.bwf.example/api${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const make = async (token: keyof typeof people, slug: string) =>
    decodeTenantSummary(await (await api(token, "/tenants", { name: slug, slug })).json())
  const choose = (tenantID: Tenant.ID, id: GitHub.InstallationID, repositories: ReadonlyArray<string> | "all") =>
    Effect.runPromise(
      store.chooseGitHubRepositories(tenantID, id, {
        allRepositories: repositories === "all",
        repositories: repositories === "all" ? [] : repositories.map((name) => GitHub.RepositoryName.make(name)),
      }),
    )
  const link = async (tenantID: Tenant.ID, id: GitHub.InstallationID, account: string) => {
    await Effect.runPromise(
      store.addGitHubInstallations({
        tenantID,
        addedBy: people.tok_alice.userID,
        now: 1_700_000_000_000,
        installations: [{ id, account, accountType: "Organization" }],
      }),
    )
    await choose(tenantID, id, "all")
  }

  const ours = await make("tok_alice", "ours")
  const theirs = await make("tok_bob", "theirs")
  return { api, link, choose, ours, theirs }
}

describe("changes", () => {
  test("shows every member the repositories of their space, and nobody those of another", async () => {
    const { api, link, ours, theirs } = await spaces()

    // Without a GitHub connection a space sees nothing, and Braid isn't even asked.
    expect(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json()).toEqual({
      connected: false,
      repos: [],
      changes: [],
      main: [],
    })
    expect(asked).toEqual([])

    await link(ours.id, acme, "acme")
    const invite = decodeInviteLink(
      await (await api("tok_alice", `/tenants/${ours.id}/invite-links`, { role: "viewer" })).json(),
    )
    await api("tok_vera", `/invite-links/${invite.code}/join`, {})
    for (const token of ["tok_alice", "tok_vera"] as const) {
      const list = decodeChangesList(await (await api(token, `/tenants/${ours.id}/changes`)).json())
      expect(list.repos).toEqual(["acme/app"])
      expect(list.changes).toMatchObject([
        { id: "app-1", repo: "acme/app", status: "passed" },
        // Braid verified it because of a later change.
        { id: "app-2", repo: "acme/app", status: "failed" },
      ])
    }
    expect(asked.every((one) => one.key === "Bearer braid-key" && one.access === "id")).toBe(true)

    const change = await (await api("tok_vera", `/tenants/${ours.id}/changes/app-1`)).json()
    expect(change).toMatchObject({
      description: "Why",
      status: "failed",
      checks: [{ name: "lint", passed: false, log: "lint\noops\ndone" }],
      patches: [
        { path: "src/a b.ts", added: 1, removed: 1, created: false, patch: "@@ -1 +1 @@\n-old\n+new\n" },
        { path: "logo.png", added: 0, removed: 0, created: true },
      ],
      guide: [{ title: "The name", files: ["src/a b.ts"] }],
      discussions: [
        {
          path: "src/a b.ts",
          line: 1,
          problem: { title: "It breaks", priority: "P1", resolved: false },
          comments: [{ author: "Scout", text: "When it is new." }, { text: "Fixed." }],
        },
        { line: 0, comments: [{ author: "Robin", text: "Ready." }] },
      ],
      conversation: "user: rename it",
    })

    // Not another space's repository, even by a change's ID, and not another space's page.
    expect((await api("tok_alice", `/tenants/${ours.id}/changes/secret-1`)).status).toBe(404)
    expect(await (await api("tok_bob", `/tenants/${theirs.id}/changes`)).json()).toEqual({
      connected: false,
      repos: [],
      changes: [],
      main: [],
    })
    expect((await api("tok_bob", `/tenants/${theirs.id}/changes/app-1`)).status).toBe(404)
    expect((await api("tok_bob", `/tenants/${ours.id}/changes`)).status).toBe(403)
    await link(theirs.id, GitHub.InstallationID.make(12), "unrelated")
    expect(await (await api("tok_bob", `/tenants/${theirs.id}/changes`)).json()).toEqual({
      connected: true,
      repos: [],
      changes: [],
      main: [],
    })
    expect((await api("tok_bob", `/tenants/${theirs.id}/changes/app-1`)).status).toBe(404)
  })
  test("says how a commit from GitHub stands, and what its message holds", async () => {
    const { api, link, ours } = await spaces()
    await link(ours.id, plain, "acme")
    const list = decodeChangesList(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json())
    expect(list.changes).toMatchObject([
      { title: 'Undo "chore: update everything"', status: "merged" },
      { title: "chore: update everything", status: "failed", undoneBy: "plain-0" },
      { title: "fix: two", status: "passed", run: "plain-run" },
      { title: "fix: one", status: "passed", run: "plain-run" },
      { title: "fix: before", status: "merged" },
    ])
    expect(list.changes[4]).not.toHaveProperty("run")
    expect(await (await api("tok_alice", `/tenants/${ours.id}/changes/plain-2`)).json()).toMatchObject({
      status: "passed",
      run: "plain-run",
      description: "It was broken.",
      proof: [{ label: "The page in dark", url: "https://proof.bwf.example/a.png" }],
      session: "https://claude.ai/code/session_1",
      conversation: "",
    })
  })
  test("shows what the author sent along, and what broke the main branch", async () => {
    const { api, link, ours } = await spaces()
    await link(ours.id, gated, "acme")
    expect(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json()).toMatchObject({
      changes: [
        { id: "gated-2", status: "failed" },
        {
          id: "gated-1",
          status: "passed",
          picture: { label: "In dark" },
          entry: {
            title: "Pages open at once",
            why: { who: "Vera" },
            before: { text: "Ten seconds" },
            now: [{ missing: "It's a speed" }],
            partOf: "gated-2",
          },
        },
      ],
      main: [{ repo: "acme/gated", status: "broken", since: 4, brokenBy: "gated-2", lastGood: landed }],
    })
    const good = await (await api("tok_alice", `/tenants/${ours.id}/changes/gated-1`)).json()
    expect(good).toMatchObject({
      parts: [{ change: "changed", name: "open", line: 3 }],
      landing: { reason: "People wait too long", checks: [{ durationMs: 900 }], merged: [{ by: "agent" }] },
      chat: { messages: [{ text: "Make it quick" }], wrote: [{ name: "open", message: "m1" }] },
    })
    expect(good).not.toHaveProperty("failure")
    const failed = await (await api("tok_alice", `/tenants/${ours.id}/changes/gated-2`)).json()
    expect(failed).toMatchObject({ failure: { check: "types", error: "a.ts(3): no such name" } })
    expect(failed).not.toHaveProperty("parts")
    expect(failed).not.toHaveProperty("chat")
  })
  test("reads our gate for a space that connected our Braid itself, and for no other Braid", async () => {
    const { api, ours, theirs } = await spaces({ runs: { url: `${stuckBraid.url.origin}/`, key: "runs-key" } })
    const connect = async (token: "tok_alice" | "tok_bob", tenantID: Tenant.ID, url: string) =>
      expect((await api(token, `/tenants/${tenantID}/braid`, { url, key: "own-key" }, "PUT")).status).toBe(200)

    await connect("tok_alice", ours.id, stuckBraid.url.origin)
    const list = await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json()
    expect(list).toMatchObject({
      changes: [
        { id: "on-a-branch", status: "blocked" },
        { id: "stuck-2", status: "merged", entry: { title: "Pages open at once" } },
        { id: "stuck-1", status: "merged" },
        { id: "good", status: "passed", picture: { label: "In dark" } },
        { id: "older", status: "passed" },
      ],
      main: [{ status: "broken", since: 2, brokenBy: "stuck-1", lastGood: landed }],
    })
    expect(JSON.stringify(list)).not.toContain("gate-key")
    expect(await (await api("tok_alice", `/tenants/${ours.id}/braid`)).json()).not.toHaveProperty("source.gateUrl")

    await connect("tok_bob", theirs.id, foreign.url.origin)
    const other = decodeChangesList(await (await api("tok_bob", `/tenants/${theirs.id}/changes`)).json())
    expect(other.changes).toMatchObject([{ id: "foreign-1", status: "blocked" }])
    expect(other.changes[0]).not.toHaveProperty("entry")
  })
  test("shows what Braid runs with the same rule, a log too", async () => {
    const { api, link, ours, theirs } = await spaces()
    expect(await (await api("tok_alice", `/tenants/${ours.id}/runs`)).json()).toEqual({ runs: [], locks: [] })
    await link(ours.id, acme, "acme")

    const list = decodeRunsList(await (await api("tok_alice", `/tenants/${ours.id}/runs`)).json())
    expect(list).toMatchObject({
      runs: [{ id: "app-run", repo: "acme/app", title: "", workflows: [{ file: "check.yml", status: "running" }] }],
      locks: [{ name: "deploy", run: "app-run", alive: true }],
    })
    expect(list.runs).toHaveLength(1)
    expect(list.runs[0]).not.toHaveProperty("finishedAt")

    expect(await (await api("tok_alice", `/tenants/${ours.id}/runs/app-run`)).json()).toMatchObject({
      changedPaths: ["src/a.ts"],
      workflows: [{ jobs: [{ name: "typecheck", steps: [{ status: "success" }, { status: "running" }] }] }],
      annotations: [{ level: "warning", message: "Old", workflow: "check.yml", step: "" }],
    })
    const log = (id: string, more: string) => api("tok_alice", `/tenants/${ours.id}/runs/${id}/log?${more}`)
    expect(await (await log("app-run", "workflow=check.yml&offset=5")).json()).toEqual({
      text: "::group::Lint\nok\n",
      next: 25,
      done: false,
    })

    // Neither a workflow that isn't in the run, nor the run of another space's repository.
    const before = asked.filter((one) => one.path === "/api/get_run_log").length
    expect((await log("app-run", "workflow=other.yml&offset=0")).status).toBe(404)
    expect((await log("secret-run", "workflow=check.yml&offset=0")).status).toBe(404)
    expect((await api("tok_alice", `/tenants/${ours.id}/runs/secret-run`)).status).toBe(404)
    expect((await api("tok_bob", `/tenants/${theirs.id}/runs/app-run`)).status).toBe(404)
    expect((await api("tok_bob", `/tenants/${ours.id}/runs`)).status).toBe(403)
    expect(asked.filter((one) => one.path === "/api/get_run_log")).toHaveLength(before)
    expect((await log("app-run", "workflow=check.yml&offset=-1")).status).toBe(400)
  })
  test("reads the repositories that no Braid holds from GitHub, only for the spaces that are linked to them", async () => {
    const { api, link, ours, theirs } = await spaces()
    await link(ours.id, acme, "acme")
    await link(ours.id, solo, "solo")
    await link(theirs.id, plain, "plain")

    const list = decodeChangesList(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json())
    // GitHub refuses the other installation, and what Braid has of it still shows.
    expect(list.repos).toEqual(["acme/app", "solo/site"])
    const site = list.changes.filter((item) => item.repo === "solo/site")
    expect(site.map((item) => [item.id, item.status])).toEqual([
      ["github:solo:site:6", "ready"],
      ["github:solo:site:4", "failed"],
      [`github:solo:site:${"c".repeat(40)}`, "passed"],
      ["github:solo:site:2", "closed"],
      [`github:solo:site:${"b".repeat(40)}`, "merged"],
    ])

    const entry = {
      title: "The list stays where it was",
      why: { words: "the list jumps", who: "Robin" },
      partOf: `github:solo:site:${"b".repeat(40)}`,
    }
    expect(site[2]).toMatchObject({ entry, picture: { url: "https://proof.buildwithfriends.dev/list/now.png" } })
    expect(site[4]).not.toHaveProperty("entry")

    expect(askedGitHub.slice(-2)).toEqual(["solo", "site"])

    const before = askedGitHub.length
    await api("tok_alice", `/tenants/${ours.id}/changes`)
    expect(askedGitHub.slice(before)).toEqual(["/installation/repositories"])

    const change = await api("tok_alice", `/tenants/${ours.id}/changes/${encodeURIComponent("github:solo:site:4")}`)
    expect(await change.json()).toMatchObject({
      title: "Pull 4",
      status: "failed",
      description: "Because it was slow.",
      sha: "d".repeat(40),
      checks: [{ name: "test", passed: false }],
      failure: { check: "test", error: "1 failed" },
      patches: [
        { path: "a.ts", created: true, patch: "@@ -0,0 +1 @@\n+new" },
        { path: "big.ts", added: 9 },
      ],
      discussions: [{ id: "conversation" }, { id: "t1", path: "a.ts", line: 1 }],
    })

    const landed = await api(
      "tok_alice",
      `/tenants/${ours.id}/changes/${encodeURIComponent(`github:solo:site:${"c".repeat(40)}`)}`,
    )
    expect(await landed.json()).toMatchObject({
      entry: { title: entry.title, why: entry.why },
      description: "It measures the rows first.",
      proof: [
        { url: "https://proof.buildwithfriends.dev/list/now.png" },
        { url: "https://proof.buildwithfriends.dev/list/tried.mp4" },
      ],
    })

    const asked = askedGitHub.length
    const hidden = `/changes/${encodeURIComponent("github:solo:site:4")}`
    expect((await api("tok_bob", `/tenants/${theirs.id}${hidden}`)).status).toBe(404)
    expect((await api("tok_bob", `/tenants/${ours.id}${hidden}`)).status).toBe(403)
    expect((await api("tok_alice", `/tenants/${ours.id}/changes/${encodeURIComponent("github:..:x:4")}`)).status).toBe(
      404,
    )
    expect(askedGitHub).toHaveLength(asked)
  })

  test("shows only the repositories that were chosen, from Braid and from GitHub", async () => {
    const { api, link, choose, ours } = await spaces()
    await link(ours.id, acme, "acme")
    await link(ours.id, solo, "solo")
    const repos = async () =>
      decodeChangesList(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json()).repos
    const open = async (id: string) =>
      (await api("tok_alice", `/tenants/${ours.id}/changes/${encodeURIComponent(id)}`)).status
    expect([await open("app-1"), await open("github:solo:site:4")]).toEqual([200, 200])

    await choose(ours.id, acme, [])
    await choose(ours.id, solo, ["solo/other"])
    expect(await repos()).toEqual([])
    expect([await open("app-1"), await open("github:solo:site:4")]).toEqual([404, 404])

    await choose(ours.id, acme, ["acme/app"])
    await choose(ours.id, solo, ["solo/site"])
    expect(await repos()).toEqual(["acme/app", "solo/site"])
  })

  test("shows what GitHub has while Braid doesn't answer, and says so when nothing is left", async () => {
    const { api, link, ours } = await spaces({ url: "http://127.0.0.1:1" })
    await link(ours.id, acme, "acme")
    expect((await api("tok_alice", `/tenants/${ours.id}/changes`)).status).toBe(503)

    await link(ours.id, solo, "solo")
    const list = decodeChangesList(await (await api("tok_alice", `/tenants/${ours.id}/changes`)).json())
    expect(list.repos).toContain("solo/site")
  })

  test("connects a per-space Braid source without GitHub, even when global Braid is unconfigured", async () => {
    const spaceBraid = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer space-braid-key") {
          return new Response("Unauthorized", { status: 401 })
        }
        const { pathname } = new URL(request.url)
        const input = decodeBraidInput(await request.json())
        if (pathname === "/api/list_repos") {
          return Response.json([{ repo: "gated", full_name: "acme/gated" }])
        }
        if (pathname === "/api/list_changes") {
          return Response.json([{ ...row("sv-1", "gated"), state: "admitted", commit: landed, landed_at: 2 }])
        }
        if (pathname === "/api/get_change" && input.change === "sv-1") {
          return Response.json({
            ...row("sv-1", "gated"),
            state: "admitted",
            commit: landed,
            body: "Per-space Braid change",
            commits: [],
            checks: [],
            diff: "",
            guide: [],
            findings: [],
            notes: [],
            transcript: "",
          })
        }
        if (pathname === "/api/list_runs") {
          return Response.json({ runs: [run("sv-run", "gated")], locks: [] })
        }
        if (pathname === "/api/get_run" && input.run === "sv-run") {
          return Response.json({
            ...run("sv-run", "gated"),
            changed_paths: ["src/a.ts"],
            workflows: run("sv-run", "gated").workflows.map((item) => ({ ...item, jobs: [] })),
            annotations: [],
          })
        }
        if (pathname === "/api/get_run_log") {
          return Response.json({ text: "space log\n", next: (input.offset ?? 0) + 10, done: true })
        }
        if (pathname === "/api/list_files") {
          return Response.json({
            sha: landed,
            entries: [
              { name: "src", path: "src", kind: "dir", size: 0 },
              { name: "README.md", path: "README.md", kind: "file", size: 42 },
            ],
          })
        }
        if (pathname === "/api/read_file") {
          return Response.json({
            path: "README.md",
            sha: landed,
            text: "line 1\nline 2\nline 3",
            note: "",
          })
        }
        if (pathname === "/api/search_code") {
          return Response.json({
            sha: landed,
            hits: [{ path: "src/a.ts", line: 3, text: "export function open() {}" }],
          })
        }
        return new Response("Not found", { status: 404 })
      },
    })
    try {
      const syncedBraidConfigs: Array<unknown> = []
      const forwardOpenCode = async (_tenantID: Tenant.ID, req: Request) => {
        if (new URL(req.url).pathname === "/__bwf_internal__/braid/configure") {
          syncedBraidConfigs.push(await req.json())
        }
        return Response.json({ ok: true })
      }
      const storeLayer = MemoryControlPlaneStore.layer()
      const runtimeLayer = Layer.mergeAll(
        Layer.succeed(
          OpenAuth.Service,
          OpenAuth.Service.of({
            verifyToken: (token) => {
              const person = peopleByToken.get(token)
              return person
                ? Effect.succeed(person)
                : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
            },
          }),
        ),
        storeLayer,
        ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
        GitHubApp.unconfiguredLayer,
        Braid.unconfiguredLayer,
        braidAiSyncLayer(forwardOpenCode),
        allowLoopbackBraidUrlLayer,
      )
      const { gateway } = await Effect.runPromise(
        Effect.all({
          gateway: makeGateway({
            domains,
            targets: {
              forwardOpenCode,
              forwardSocial: async () => Response.json({ ok: true }),
              forwardPreview: async () => new Response("preview"),
              forwardSandbox: async () => Response.json({ ok: true }),
              forwardUserHub: async () => Response.json({ head: 0 }),
            },
          }),
        }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, Scope.makeUnsafe())),
      )
      const call = (token: keyof typeof people, path: string, method = "GET", body?: unknown) =>
        gateway(
          new Request(`https://app.bwf.example/api${path}`, {
            method,
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )

      const ours = decodeTenantSummary(
        await (await call("tok_alice", "/tenants", "POST", { name: "ours", slug: "ours" })).json(),
      )
      const theirs = decodeTenantSummary(
        await (await call("tok_bob", "/tenants", "POST", { name: "theirs", slug: "theirs" })).json(),
      )
      const invite = decodeInviteLink(
        await (await call("tok_alice", `/tenants/${ours.id}/invite-links`, "POST", { role: "viewer" })).json(),
      )
      await call("tok_vera", `/invite-links/${invite.code}/join`, "POST", {})

      // Initially not connected
      expect(await (await call("tok_alice", `/tenants/${ours.id}/braid`)).json()).toEqual({ repos: [] })
      expect(await (await call("tok_alice", `/tenants/${ours.id}/changes`)).json()).toEqual({
        connected: false,
        repos: [],
        changes: [],
        main: [],
      })

      // Viewer cannot connect or disconnect
      expect(
        (
          await call("tok_vera", `/tenants/${ours.id}/braid`, "PUT", {
            url: spaceBraid.url.origin,
            key: "space-braid-key",
          })
        ).status,
      ).toBe(403)

      // Bad URL or bad API key is rejected before saving
      expect(
        (await call("tok_alice", `/tenants/${ours.id}/braid`, "PUT", { url: "not-a-url", key: "space-braid-key" }))
          .status,
      ).toBe(400)
      expect(
        (await call("tok_alice", `/tenants/${ours.id}/braid`, "PUT", { url: spaceBraid.url.origin, key: "wrong-key" }))
          .status,
      ).toBe(400)

      // Connect with Braid Hub + optional Gate (auto-infers single repo)
      const connected: unknown = await (
        await call("tok_alice", `/tenants/${ours.id}/braid`, "PUT", {
          url: `${spaceBraid.url.origin}/`,
          key: "space-braid-key",
          gateUrl: gate.url.origin,
          gateKey: "gate-key",
        })
      ).json()
      expect(connected).toMatchObject({
        source: { url: spaceBraid.url.origin, gateUrl: gate.url.origin, gateRepo: "acme/gated" },
        repos: ["acme/gated"],
      })
      // Never leaks secrets
      expect(JSON.stringify(connected)).not.toContain("space-braid-key")
      expect(JSON.stringify(connected)).not.toContain("gate-key")
      // Synced Braid source to TenantOpenCodeDO for Coordinator repo tools
      expect(syncedBraidConfigs).toHaveLength(1)
      expect(syncedBraidConfigs[0]).toMatchObject({
        source: { url: spaceBraid.url.origin, apiKey: "space-braid-key" },
      })

      // Braid.asRepoReader serves listFiles, readFile (sliced), searchCode, and listPullRequests
      const repoReader = Braid.asRepoReader(
        Braid.make({ url: spaceBraid.url.origin, key: "space-braid-key" }),
        spaceBraid.url.origin,
      )
      const repoName = GitHub.RepositoryName.make("acme/gated")
      expect(await repoReader.listFiles({ repo: repoName })).toEqual([
        { name: "src", path: "src", type: "dir", size: 0 },
        { name: "README.md", path: "README.md", type: "file", size: 42 },
      ])
      expect(await repoReader.readFile({ repo: repoName, path: "README.md", startLine: 2, endLine: 3 })).toMatchObject({
        path: "README.md",
        totalLines: 3,
        startLine: 2,
        endLine: 3,
        content: "line 2\nline 3",
      })
      expect(await repoReader.searchCode({ repo: repoName, query: "open" })).toMatchObject([
        { path: "src/a.ts", sha: landed },
      ])

      // Both admin and viewer can read Braid status, changes, runs, and logs
      const list = await (await call("tok_vera", `/tenants/${ours.id}/changes`)).json()
      expect(list).toMatchObject({
        connected: true,
        repos: ["acme/gated"],
        changes: [{ id: "sv-1", repo: "acme/gated", picture: { label: "In dark" } }],
      })
      const detail = await (await call("tok_vera", `/tenants/${ours.id}/changes/sv-1`)).json()
      expect(detail).toMatchObject({
        id: "sv-1",
        description: "Per-space Braid change",
        landing: { reason: "People wait too long" },
      })
      expect(await (await call("tok_vera", `/tenants/${ours.id}/runs`)).json()).toMatchObject({
        runs: [{ id: "sv-run", repo: "acme/gated" }],
      })
      expect(
        await (await call("tok_vera", `/tenants/${ours.id}/runs/sv-run/log?workflow=check.yml&offset=0`)).json(),
      ).toEqual({ text: "space log\n", next: 10, done: true })

      // Another space still sees nothing
      expect(await (await call("tok_bob", `/tenants/${theirs.id}/changes`)).json()).toEqual({
        connected: false,
        repos: [],
        changes: [],
        main: [],
      })

      // Disconnect removes the source and notifies TenantOpenCodeDO
      expect((await call("tok_vera", `/tenants/${ours.id}/braid`, "DELETE")).status).toBe(403)
      expect(await (await call("tok_alice", `/tenants/${ours.id}/braid`, "DELETE")).json()).toBe(true)
      expect(syncedBraidConfigs.at(-1)).toEqual({ source: null })
      expect(await (await call("tok_alice", `/tenants/${ours.id}/braid`)).json()).toEqual({ repos: [] })
      expect(await (await call("tok_alice", `/tenants/${ours.id}/changes`)).json()).toEqual({
        connected: false,
        repos: [],
        changes: [],
        main: [],
      })
    } finally {
      await spaceBraid.stop(true)
    }
  })
})
