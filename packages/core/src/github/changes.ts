export * as GitHubChanges from "./changes.js"

import { Change } from "@bwf/schema/change"
import { GitHub } from "@bwf/schema/github"
import { Option, Schema } from "effect"
import { Braid } from "../changes/braid.js"

/**
 * Reads the changes of a repository from GitHub: its pull requests, and the commits on its main branch that came without
 * one. Nothing here knows about tenants, so whoever calls this has to check that a tenant is linked to the installation.
 */

export interface Source {
  readonly token: (
    installation: GitHub.InstallationID,
  ) => Promise<{ readonly token: string; readonly expiresAt: number }>
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
}

export interface Interface {
  /** The repositories of an installation that were pushed to last, without those in `skip`. */
  readonly list: (
    installation: GitHub.InstallationID,
    skip: ReadonlySet<string>,
  ) => Promise<ReadonlyArray<Braid.Repository>>
  /** Undefined when the repository doesn't have it. */
  readonly change: (installation: GitHub.InstallationID, id: Change.ID) => Promise<Change.Detail | undefined>
}

const API = "https://api.github.com"
const TIMEOUT_MS = 15_000
/** The app asks every few seconds, and GitHub counts what an installation asks in an hour. */
const STAYS_MS = 60_000
const MAX_KEPT = 1_000
const TOKEN_BUFFER_MS = 60_000
const MAX_REPOS = 20
const REPOS_A_QUESTION = 5
const MAX_REPO_PAGES = 10
const MAX_FILE_PAGES = 3
/** What the diff of one change may weigh, and one file of it, before a file only shows how much changed. */
const MAX_DIFF = 600_000
const MAX_PATCH = 60_000
const MAX_LOG = 8_000

/** The repository that an ID of `Change` names, when it is one from here. */
export const repositoryOf = (id: Change.ID) => parse(id)?.repo

export const make = (source: Source): Interface => {
  const ask = source.fetch ?? fetch

  const tokenOf = async (installation: GitHub.InstallationID) => {
    const kept = tokens.get(installation)
    if (kept && kept.expiresAt - Date.now() > TOKEN_BUFFER_MS) return kept.token
    const fresh = await source.token(installation)
    tokens.set(installation, fresh)
    return fresh.token
  }

  /** Undefined when GitHub has no such thing. */
  const request = async <S extends Schema.Top & { readonly DecodingServices: never }>(
    installation: GitHub.InstallationID,
    path: string,
    schema: S,
    body?: unknown,
  ) => {
    const response = await ask(`${API}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${await tokenOf(installation)}`,
        "user-agent": "build-with-friends",
        "x-github-api-version": "2022-11-28",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${path}`)
    return Schema.decodeUnknownSync(schema)(await response.json())
  }

  /** What the App may not read, such as checks, comes back empty next to an error, and the rest is still good. */
  const query = async <S extends Schema.Top & { readonly DecodingServices: never }>(
    installation: GitHub.InstallationID,
    text: string,
    variables: Record<string, string | number>,
    schema: S,
  ) => {
    const answer = await request(installation, "/graphql", Answer, { query: text, variables })
    if (!answer?.data) throw new Error(`GitHub didn't answer: ${answer?.errors?.[0]?.message ?? "no data"}`)
    return Schema.decodeUnknownSync(schema)(answer.data)
  }

  const repositories = async (installation: GitHub.InstallationID) => {
    const kept = fresh(reachable, installation)
    if (kept) return kept
    const found: Array<typeof RepositoryRow.Type> = []
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const batch = await request(
        installation,
        `/installation/repositories?per_page=100&page=${page}`,
        Schema.Struct({ repositories: Schema.Array(RepositoryRow) }),
      )
      found.push(...(batch?.repositories ?? []))
      if ((batch?.repositories.length ?? 0) < 100) break
    }
    return keep(reachable, installation, found)
  }

  const files = async (installation: GitHub.InstallationID, path: string) => {
    const found: Array<typeof FileRow.Type> = []
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const batch = await request(installation, `${path}?per_page=100&page=${page}`, Schema.Array(FileRow))
      found.push(...(batch ?? []))
      if ((batch?.length ?? 0) < 100) break
    }
    return found
  }

  return {
    list: async (installation, skip) => {
      const wanted = (await repositories(installation))
        .filter((repo) => !repo.archived && !skip.has(repo.full_name.toLowerCase()))
        .toSorted((a, b) => (b.pushed_at ?? "").localeCompare(a.pushed_at ?? ""))
        .slice(0, MAX_REPOS)
        .map((repo) => repo.full_name)
      const missing = wanted.filter((name) => !fresh(known, name))
      await Promise.all(
        Array.from({ length: Math.ceil(missing.length / REPOS_A_QUESTION) }, async (_, at) => {
          const names = missing.slice(at * REPOS_A_QUESTION, (at + 1) * REPOS_A_QUESTION)
          const found = await query(
            installation,
            listQuery(names.length),
            Object.fromEntries(
              names.flatMap((name, i) => [
                [`owner${i}`, name.split("/")[0]],
                [`name${i}`, name.split("/")[1]],
              ]),
            ),
            Schema.Record(Schema.String, Schema.NullOr(Listed)),
          )
          for (const [i, name] of names.entries()) {
            const row = found[`repo${i}`]
            if (row) keep(known, name, listed(name, row))
          }
        }),
      )
      return wanted.flatMap((name) => fresh(known, name) ?? [])
    },

    change: async (installation, id) => {
      const wanted = parse(id)
      if (!wanted) return undefined
      const [owner, name] = wanted.repo.split("/")
      if (wanted.number === undefined) {
        const [found, commit] = await Promise.all([
          query(installation, COMMIT_QUERY, { owner, name, sha: wanted.sha }, CommitAnswer),
          request(
            installation,
            `/repos/${wanted.repo}/commits/${wanted.sha}`,
            Schema.Struct({ files: Schema.optionalKey(Schema.Array(FileRow)) }),
          ),
        ])
        const row = found.repository?.object
        if (!row?.oid) return undefined
        const words = Braid.wordsOf({ body: afterTitle(row.message), transcript: "" })
        return detail(ofCommit(wanted.repo, row), {
          sha: row.oid,
          words,
          commits: [row],
          checks: checksOf(row.statusCheckRollup),
          files: commit?.files ?? [],
          discussions: [],
        })
      }
      const [found, changed] = await Promise.all([
        query(installation, PULL_QUERY, { owner, name, number: wanted.number }, PullAnswer),
        files(installation, `/repos/${wanted.repo}/pulls/${wanted.number}/files`),
      ])
      const row = found.repository?.pullRequest
      if (!row) return undefined
      const last = row.commits.nodes.at(-1)?.commit
      return detail(ofPull(wanted.repo, row), {
        sha: row.mergeCommit?.oid ?? row.headRefOid,
        words: Braid.wordsOf({ body: row.body, transcript: "" }),
        commits: row.commits.nodes.map((item) => item.commit),
        checks: checksOf(row.mergeCommit?.statusCheckRollup ?? last?.statusCheckRollup),
        files: changed,
        discussions: discussionsOf(row),
      })
    },
  }
}

// ---------------------------------------------------------------------------------------------

interface Kept<A> {
  readonly value: A
  readonly until: number
}

// A Worker makes its services anew for each request, and keeps these from one to the next.
const tokens = new Map<GitHub.InstallationID, { readonly token: string; readonly expiresAt: number }>()
const reachable = new Map<GitHub.InstallationID, Kept<ReadonlyArray<typeof RepositoryRow.Type>>>()
const known = new Map<string, Kept<Braid.Repository>>()

const fresh = <K, A>(all: Map<K, Kept<A>>, key: K) => {
  const kept = all.get(key)
  return kept && kept.until > Date.now() ? kept.value : undefined
}

const keep = <K, A>(all: Map<K, Kept<A>>, key: K, value: A) => {
  if (all.size >= MAX_KEPT) all.clear()
  all.set(key, { value, until: Date.now() + STAYS_MS })
  return value
}

/** Without a slash, because the ID is a part of an address. */
const idOf = (repo: GitHub.RepositoryName, what: number | string) =>
  Change.ID.make(`github:${repo.replace("/", ":")}:${what}`)

const decodeRepository = Schema.decodeUnknownOption(GitHub.RepositoryName)

function parse(id: Change.ID) {
  const [, owner, name, sha, number] = /^github:([\w.-]+):([\w.-]+):(?:([0-9a-f]{40})|(\d{1,9}))$/u.exec(id) ?? []
  const repo = Option.getOrUndefined(decodeRepository(`${owner}/${name}`))
  if (!owner || !repo) return undefined
  return { repo, sha: sha ?? "", number: number === undefined ? undefined : Number(number) }
}

const afterTitle = (message: string) => message.split("\n").slice(1).join("\n").trim()

const Login = Schema.NullOr(Schema.Struct({ login: Schema.String }))
const RollupState = Schema.Literals(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"])
const Rollup = Schema.NullOr(Schema.Struct({ state: RollupState }))
const nodes = <S extends Schema.Top>(item: S) => Schema.Struct({ nodes: Schema.Array(item) })

const Answer = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
})

const RepositoryRow = Schema.Struct({
  full_name: GitHub.RepositoryName,
  archived: Schema.Boolean,
  pushed_at: Schema.NullOr(Schema.String),
})

const FileRow = Schema.Struct({
  filename: Schema.String,
  status: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  patch: Schema.optionalKey(Schema.String),
})

const PULL = `number title state isDraft reviewDecision updatedAt mergedAt closedAt additions deletions changedFiles
  headRefName baseRefName author { login }`
const Pull = {
  number: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  reviewDecision: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFiles: Schema.Number,
  headRefName: Schema.String,
  baseRefName: Schema.String,
  author: Login,
}
const COMMIT = `oid message committedDate additions deletions changedFilesIfAvailable author { name user { login } }`
const Commit = {
  oid: Schema.String,
  message: Schema.String,
  committedDate: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFilesIfAvailable: Schema.NullOr(Schema.Number),
  author: Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String), user: Login })),
}

export const listQuery = (count: number) => `query(${Array.from(
  { length: count },
  (_, i) => `$owner${i}: String!, $name${i}: String!`,
).join(", ")}) {
${Array.from({ length: count }, (_, i) => `  repo${i}: repository(owner: $owner${i}, name: $name${i}) { ...listed }`).join("\n")}
}
fragment listed on Repository {
  pullRequests(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
    nodes { ${PULL} mergeCommit { oid statusCheckRollup { state } } }
  }
  defaultBranchRef {
    name
    target {
      ... on Commit {
        history(first: 30) {
          nodes { ${COMMIT} statusCheckRollup { state } associatedPullRequests(first: 5) { nodes { number state } } }
        }
      }
    }
  }
}`
const Listed = Schema.Struct({
  pullRequests: nodes(
    Schema.Struct({
      ...Pull,
      mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String, statusCheckRollup: Rollup })),
    }),
  ),
  // A repository without a commit has no branch.
  defaultBranchRef: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      target: Schema.Struct({
        history: nodes(
          Schema.Struct({
            ...Commit,
            statusCheckRollup: Rollup,
            associatedPullRequests: Schema.NullOr(
              nodes(Schema.Struct({ number: Schema.Number, state: Schema.String })),
            ),
          }),
        ),
      }),
    }),
  ),
})

const CHECKS = `statusCheckRollup {
  state
  contexts(first: 50) {
    nodes {
      ... on CheckRun { name conclusion startedAt completedAt summary }
      ... on StatusContext { context state description }
    }
  }
}`
const CheckedRollup = Schema.NullOr(
  Schema.Struct({
    state: RollupState,
    contexts: nodes(
      Schema.Union([
        Schema.Struct({
          name: Schema.String,
          conclusion: Schema.NullOr(Schema.String),
          startedAt: Schema.NullOr(Schema.String),
          completedAt: Schema.NullOr(Schema.String),
          summary: Schema.NullOr(Schema.String),
        }),
        Schema.Struct({ context: Schema.String, state: RollupState, description: Schema.NullOr(Schema.String) }),
      ]),
    ),
  }),
)

export const COMMIT_QUERY = `query($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) { object(oid: $sha) { ... on Commit { ${COMMIT} ${CHECKS} } } }
}`
const CommitAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ object: Schema.NullOr(Schema.Struct({ ...Commit, statusCheckRollup: CheckedRollup })) }),
  ),
})

const SAID = `author { login } body createdAt`
const Said = Schema.Struct({ author: Login, body: Schema.String, createdAt: Schema.String })
export const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${PULL} body headRefOid
      mergeCommit { oid ${CHECKS} }
      commits(last: 50) { nodes { commit { oid message committedDate ${CHECKS} } } }
      comments(first: 50) { nodes { ${SAID} } }
      reviews(first: 50) { nodes { ${SAID} } }
      reviewThreads(first: 50) { nodes { id path line comments(first: 20) { nodes { ${SAID} } } } }
    }
  }
}`
const PullRow = Schema.Struct({
  ...Pull,
  body: Schema.String,
  headRefOid: Schema.String,
  mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String, statusCheckRollup: CheckedRollup })),
  commits: nodes(
    Schema.Struct({
      commit: Schema.Struct({
        oid: Schema.String,
        message: Schema.String,
        committedDate: Schema.String,
        statusCheckRollup: CheckedRollup,
      }),
    }),
  ),
  comments: nodes(Said),
  reviews: nodes(Said),
  reviewThreads: nodes(
    Schema.Struct({
      id: Schema.String,
      path: Schema.String,
      line: Schema.NullOr(Schema.Number),
      comments: nodes(Said),
    }),
  ),
})
const PullAnswer = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(PullRow) })),
})

const resultOf = (rollup: { readonly state: typeof RollupState.Type } | null | undefined): Change.Status => {
  if (!rollup) return "merged"
  if (rollup.state === "SUCCESS") return "passed"
  return rollup.state === "FAILURE" || rollup.state === "ERROR" ? "failed" : "checking"
}

const ofPull = (
  repo: GitHub.RepositoryName,
  row: Schema.Struct.Type<typeof Pull> & {
    readonly mergeCommit: { readonly statusCheckRollup: { readonly state: typeof RollupState.Type } | null } | null
  },
) => {
  const open = row.reviewDecision === "APPROVED" && !row.isDraft ? "ready" : "open"
  const ended = row.state === "MERGED" ? resultOf(row.mergeCommit?.statusCheckRollup) : "closed"
  return {
    id: idOf(repo, row.number),
    repo,
    title: row.title,
    status: row.state === "OPEN" ? open : ended,
    author: row.author?.login ?? "",
    branch: row.headRefName,
    updatedAt: Date.parse((row.state === "OPEN" ? null : (row.mergedAt ?? row.closedAt)) ?? row.updatedAt),
    added: row.additions,
    removed: row.deletions,
    files: row.changedFiles,
  }
}

const ofCommit = (
  repo: GitHub.RepositoryName,
  row: Schema.Struct.Type<typeof Commit> & {
    readonly statusCheckRollup: { readonly state: typeof RollupState.Type } | null
  },
) => ({
  id: idOf(repo, row.oid),
  repo,
  title: row.message.split("\n")[0],
  status: resultOf(row.statusCheckRollup),
  author: row.author?.user?.login ?? row.author?.name ?? "",
  updatedAt: Date.parse(row.committedDate),
  added: row.additions,
  removed: row.deletions,
  files: row.changedFilesIfAvailable ?? 0,
})

function listed(repo: GitHub.RepositoryName, row: typeof Listed.Type): Braid.Repository {
  const main = row.defaultBranchRef
  const landed = (main?.target.history.nodes ?? []).map((commit) => {
    const pull = commit.associatedPullRequests?.nodes.find((item) => item.state === "MERGED")
    return { commit, pull, id: idOf(repo, pull?.number ?? commit.oid), status: resultOf(commit.statusCheckRollup) }
  })
  const changes = [
    // One that was merged into another branch lands with that branch.
    ...row.pullRequests.nodes
      .filter((pull) => pull.state !== "MERGED" || pull.baseRefName === main?.name)
      .map((pull) => ofPull(repo, pull)),
    ...landed.filter((item) => !item.pull).map((item) => ofCommit(repo, item.commit)),
  ]
  const judged = landed.filter((item) => item.status === "passed" || item.status === "failed")
  const good = judged.findIndex((item) => item.status === "passed")
  const broke = judged[(good < 0 ? judged.length : good) - 1]
  const since = broke ?? judged[good]
  return {
    changes: changes.toSorted((a, b) => b.updatedAt - a.updatedAt).map((item) => new Change.Summary(item)),
    main: new Change.Main({
      repo,
      status: broke ? "broken" : since ? "healthy" : "unknown",
      since: since && Date.parse(since.commit.committedDate),
      brokenBy: broke?.id,
      lastGood: judged[good]?.commit.oid,
    }),
  }
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"])

/** The checks that are over. */
const checksOf = (rollup: typeof CheckedRollup.Type | undefined) =>
  (rollup?.contexts.nodes ?? []).flatMap((item) => {
    if ("context" in item) {
      if (item.state === "PENDING" || item.state === "EXPECTED") return []
      const passed = item.state === "SUCCESS"
      return [new Change.Check({ name: item.context, command: "", passed, durationMs: 0, log: item.description ?? "" })]
    }
    if (!item.conclusion) return []
    return [
      new Change.Check({
        name: item.name,
        command: "",
        passed: PASSED.has(item.conclusion),
        durationMs:
          item.startedAt && item.completedAt
            ? Math.max(0, Date.parse(item.completedAt) - Date.parse(item.startedAt))
            : 0,
        log: (item.summary ?? "").slice(-MAX_LOG),
      }),
    ]
  })

const commentOf = (said: typeof Said.Type) =>
  new Change.Comment({ author: said.author?.login ?? "", text: said.body, createdAt: Date.parse(said.createdAt) })

/** What was said about the whole change, and then each thread about a line. */
function discussionsOf(row: typeof PullRow.Type) {
  const whole = [...row.comments.nodes, ...row.reviews.nodes]
    .flatMap((said) => (said.body.trim() ? [commentOf(said)] : []))
    .toSorted((a, b) => a.createdAt - b.createdAt)
  return [
    ...(whole.length > 0 ? [new Change.Discussion({ id: "conversation", line: 0, comments: whole })] : []),
    ...row.reviewThreads.nodes.map(
      (thread) =>
        new Change.Discussion({
          id: thread.id,
          path: thread.path,
          line: thread.line ?? 0,
          comments: thread.comments.nodes.map(commentOf),
        }),
    ),
  ]
}

function detail(
  summary: ReturnType<typeof ofPull> | ReturnType<typeof ofCommit>,
  more: {
    readonly sha: string
    readonly words: ReturnType<typeof Braid.wordsOf>
    readonly commits: ReadonlyArray<{ readonly oid: string; readonly message: string; readonly committedDate: string }>
    readonly checks: ReadonlyArray<Change.Check>
    readonly files: ReadonlyArray<typeof FileRow.Type>
    readonly discussions: ReadonlyArray<Change.Discussion>
  },
) {
  const failed = summary.status === "failed" ? more.checks.find((check) => !check.passed) : undefined
  const room = { left: MAX_DIFF }
  return new Change.Detail({
    ...summary,
    ...more.words,
    sha: more.sha,
    commits: more.commits.map(
      (commit) =>
        new Change.Commit({
          sha: commit.oid,
          title: commit.message.split("\n")[0],
          createdAt: Date.parse(commit.committedDate),
        }),
    ),
    checks: more.checks,
    patches: more.files.map((file) => {
      const size = file.patch?.length ?? 0
      const fits = size <= MAX_PATCH && size <= room.left
      if (fits) room.left -= size
      return new Change.File({
        path: file.filename,
        added: file.additions,
        removed: file.deletions,
        created: file.status === "added",
        patch: fits ? file.patch : undefined,
      })
    }),
    guide: [],
    discussions: more.discussions,
    failure: failed && new Change.Failure({ check: failed.name, error: failed.log }),
  })
}
