import { describe, expect, test } from "bun:test"
import { GitHubApp } from "@bwf/core/github/app"
import { GitHubSource } from "@bwf/core/github/source"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer, Schema, Scope } from "effect"
import { allowLoopbackBraidUrlLayer } from "../src/braid-repos.js"
import { makeGateway } from "../src/gateway.js"

const zinc = GitHub.InstallationID.make(77)
const sha = "a".repeat(40)
const older = "b".repeat(40)
const people = {
  tok_alice: { userID: User.ID.make("usr_alice"), email: "alice@bwf.chat", name: "Alice" },
  tok_bob: { userID: User.ID.make("usr_bob"), email: "bob@bwf.chat", name: "Bob" },
  tok_vera: { userID: User.ID.make("usr_vera"), email: "vera@bwf.chat", name: "Vera" },
}
type Token = keyof typeof people
const byToken = new Map(Object.entries(people))

const asked: Array<string> = []
const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ query: Schema.String, variables: Schema.Record(Schema.String, Schema.String) }),
  ),
)
const commit = (oid: string, message: string, pulls: ReadonlyArray<{ number: number; state: string }> = []) => ({
  oid,
  message,
  committedDate: "2027-01-01T10:00:00Z",
  author: { name: "Vera V", user: { login: "vera" } },
  associatedPullRequests: { nodes: pulls },
})
const entry = [
  "feat(app): open pages at once",
  "",
  "Pages were read again each time.",
  "",
  "Title: Pages open at once",
  "For: people",
  'Why: "It takes ten seconds" | Vera',
  "",
  "Co-Authored-By: A tool <tool@bwf.chat>",
].join("\n")

/** What GitHub says. It would read any public repository and search any of the installation. */
const reader = GitHubSource.make({
  token: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }),
  fetch: async (address, init) => {
    const url = new URL(address)
    asked.push(url.pathname)
    if (url.pathname.endsWith("/commits/HEAD")) return Response.json({ sha })
    if (url.pathname.includes("/git/trees/")) {
      return Response.json({
        truncated: false,
        tree: [
          { path: "src", type: "tree" },
          { path: "src/app.ts", type: "blob", size: 12 },
        ],
      })
    }
    if (url.pathname === "/search/code") {
      asked.push(url.searchParams.get("q") ?? "")
      const match = { property: "content", fragment: "const open = 1" }
      return Response.json({
        items: [
          { path: "src/app.ts", repository: { full_name: "Zinc/App" }, text_matches: [match] },
          { path: "secret.ts", repository: { full_name: "zinc/hidden" }, text_matches: [match] },
        ],
      })
    }
    const { query, variables } = decodeBody(String(init.body))
    if (query.includes("blame(")) {
      const ranges = [
        { startingLine: 1, endingLine: 2, commit: commit(older, "fix: one", [{ number: 4, state: "MERGED" }]) },
        { startingLine: 3, endingLine: 3, commit: commit(sha, entry) },
        { startingLine: 4, endingLine: 9, commit: commit(older, "fix: one", [{ number: 4, state: "MERGED" }]) },
      ]
      return Response.json({ data: { repository: { object: { blame: { ranges } } } } })
    }
    if (query.includes("entries")) {
      const entries = [{ name: "app.ts" }, { name: "odd name" }]
      return Response.json({ data: { repository: { object: variables.what === `${sha}:src` ? { entries } : {} } } })
    }
    if (query.includes("$p0")) {
      expect([variables.p0, variables.p1]).toEqual(["src/app.ts", "src/odd name"])
      const object = { oid: sha, p0: { nodes: [commit(older, "fix: one")] }, p1: { nodes: [] } }
      return Response.json({ data: { repository: { object } } })
    }
    if (query.includes("history(")) {
      const history = { nodes: [commit(sha, entry)] }
      return Response.json({ data: { repository: { defaultBranchRef: { target: { history } } } } })
    }
    const blob = (more: object) => Response.json({ data: { repository: { object: more } } })
    if (variables.what === `${sha}:src/app.ts`)
      return blob({ byteSize: 12, isBinary: false, isTruncated: false, text: "const a = 1\n" })
    if (variables.what === `${sha}:logo.png`)
      return blob({ byteSize: 9, isBinary: true, isTruncated: false, text: null })
    if (variables.what === `${sha}:src`) return blob({})
    return Response.json({ data: { repository: { object: null } } })
  },
})

const fails = () => Effect.fail(new BwfError.ServiceUnavailableError({ message: "" }))
const githubLayer = Layer.succeed(
  GitHubApp.Service,
  GitHubApp.Service.of({
    installURL: "",
    authorizeURL: fails,
    verifyState: () => Effect.fail(new BwfError.InvalidRequestError({ message: "" })),
    userInstallations: fails,
    repositoryInstallation: () => Effect.succeed(zinc),
    installationRepositories: () =>
      Effect.succeed(
        ["zinc/app", "zinc/hidden"].map(
          (name) =>
            new GitHub.Repository({
              fullName: GitHub.RepositoryName.make(name),
              installationID: zinc,
              private: true,
              defaultBranch: "main",
            }),
        ),
      ),
    changes: fails,
    change: fails,
    source: (read) => Effect.promise(() => read(reader)),
  }),
)

async function start() {
  const storeLayer = MemoryControlPlaneStore.layer()
  const { gateway, store } = await Effect.runPromise(
    Effect.all({
      store: ControlPlaneStore.Service,
      gateway: makeGateway({
        domains: { appDomain: "app.bwf.example", previewDomain: "preview.bwf.example" },
        targets: {
          forwardOpenCode: async () => Response.json({ ok: true }),
          forwardSocial: async () => Response.json({ ok: true }),
          forwardPreview: async () => new Response("preview"),
          forwardSandbox: async () => Response.json({ ok: true }),
          forwardUserHub: async () => Response.json({ head: 0 }),
        },
      }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            OpenAuth.Service,
            OpenAuth.Service.of({
              verifyToken: (token) => {
                const person = byToken.get(token)
                return person
                  ? Effect.succeed(person)
                  : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
              },
            }),
          ),
          storeLayer,
          ControlPlane.layer({ previewDomain: "preview.bwf.example" }).pipe(Layer.provide(storeLayer)),
          githubLayer,
          Braid.unconfiguredLayer,
          allowLoopbackBraidUrlLayer,
        ),
      ),
      Effect.provideService(Scope.Scope, Scope.makeUnsafe()),
    ),
  )
  const api = (token: Token, path: string, body?: unknown) =>
    gateway(
      new Request(`https://app.bwf.example/api${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const space = async (token: Token, slug: string) =>
    Schema.decodeUnknownSync(Tenant.Summary)(await (await api(token, "/tenants", { name: slug, slug })).json())
  const link = async (tenantID: Tenant.ID, repositories: ReadonlyArray<string>) => {
    await Effect.runPromise(
      store.addGitHubInstallations({
        tenantID,
        addedBy: people.tok_alice.userID,
        now: 1,
        installations: [{ id: zinc, account: "zinc", accountType: "Organization" }],
      }),
    )
    await Effect.runPromise(
      store.chooseGitHubRepositories(tenantID, zinc, {
        allRepositories: false,
        repositories: repositories.map((name) => GitHub.RepositoryName.make(name)),
      }),
    )
  }
  return { api, link, ours: await space("tok_alice", "ours"), theirs: await space("tok_bob", "theirs") }
}

const reads = [
  "tree",
  `tree?at=${sha}`,
  `text?at=${sha}&path=src/app.ts`,
  `origins?at=${sha}&path=src/app.ts`,
  "landings",
  `parts?at=${sha}&path=src`,
  "search?words=open",
]

describe("source", () => {
  test("shows a chosen repository to every member, and no other repository to anyone", async () => {
    const { api, link, ours, theirs } = await start()
    const at = (id: Tenant.ID, rest: string) => `/tenants/${id}/source${rest}`

    for (const read of reads) expect((await api("tok_alice", at(ours.id, `/zinc/app/${read}`))).status).toBe(404)
    expect(asked).toEqual([])

    await link(ours.id, ["zinc/app"])
    await link(theirs.id, [])
    const invite = Schema.decodeUnknownSync(InviteLink.Info)(
      await (await api("tok_alice", `/tenants/${ours.id}/invite-links`, { role: "viewer" })).json(),
    )
    await api("tok_vera", `/invite-links/${invite.code}/join`, {})
    expect(await (await api("tok_vera", at(ours.id, ""))).json()).toEqual([
      { name: "zinc/app", private: true, branch: "main" },
    ])
    for (const read of reads) expect((await api("tok_vera", at(ours.id, `/zinc/app/${read}`))).status).toBe(200)

    asked.length = 0
    for (const read of reads) {
      // In the same installation, but nobody chose it.
      expect((await api("tok_alice", at(ours.id, `/zinc/hidden/${read}`))).status).toBe(404)
      // Linked to the account, without a repository of it.
      expect((await api("tok_bob", at(theirs.id, `/zinc/app/${read}`))).status).toBe(404)
      // Not a member.
      expect((await api("tok_bob", at(ours.id, `/zinc/app/${read}`))).status).toBe(403)
    }
    expect(await (await api("tok_bob", at(theirs.id, ""))).json()).toEqual([])
    expect((await api("tok_bob", at(ours.id, ""))).status).toBe(403)
    expect(asked).toEqual([])
  })

  test("keeps a search in its repository", async () => {
    const { api, link, ours } = await start()
    await link(ours.id, ["zinc/app"])
    asked.length = 0
    const words = encodeURIComponent('open" repo:zinc/hidden "')
    const found = await api("tok_alice", `/tenants/${ours.id}/source/zinc/app/search?words=${words}`)
    expect(await found.json()).toEqual([{ path: "src/app.ts", fragments: ["const open = 1"] }])
    expect(asked[1]).toBe('"open  repo:zinc/hidden" repo:zinc/app')
  })

  test("reads files, and says who wrote which lines and why", async () => {
    const { api, link, ours } = await start()
    await link(ours.id, ["zinc/app"])
    const read = async (rest: string) => (await api("tok_alice", `/tenants/${ours.id}/source/zinc/app/${rest}`)).json()
    expect(await read("tree")).toEqual({ sha, files: [{ path: "src/app.ts", size: 12 }], cut: false })
    expect(await read(`text?at=${sha}&path=src/app.ts`)).toMatchObject({ kind: "text", text: "const a = 1\n" })
    expect(await read(`text?at=${sha}&path=logo.png`)).toMatchObject({ kind: "binary", text: "" })
    for (const path of ["src", "gone.ts", "../x", "/etc/passwd", "a//b"]) {
      const answer = await api("tok_alice", `/tenants/${ours.id}/source/zinc/app/text?at=${sha}&path=${path}`)
      expect([path, answer.ok]).toEqual([path, false])
    }
    expect(await read(`parts?at=${sha}&path=src`)).toMatchObject([{ name: "app.ts", landing: { title: "fix: one" } }])
    expect(await read(`origins?at=${sha}&path=src/app.ts`)).toMatchObject({
      landings: [
        { change: "github:zinc:app:4", title: "fix: one", reason: "", author: "vera" },
        {
          change: `github:zinc:app:${sha}`,
          title: "Pages open at once",
          asked: { words: '"It takes ten seconds"', who: "Vera" },
          reason: "Pages were read again each time.",
        },
      ],
      spans: [
        { from: 1, to: 2, landing: 0 },
        { from: 3, to: 3, landing: 1 },
        { from: 4, to: 9, landing: 0 },
      ],
    })
  })
})
