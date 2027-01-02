export * as Braid from "./braid.js"

import { Change } from "@bwf/schema/change"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Run } from "@bwf/schema/run"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import type { GitHubRepoRead } from "../github/repo-read.js"

/**
 * Braid checks what lands in a repository and knows the changes in it. This only reads from it. Braid doesn't know about
 * tenants, so whoever calls this has to check that a tenant may see a repository before showing anything of it.
 */

export interface Config extends Hub {
  /** The Braid that says what it runs, when it isn't the one that knows the changes. */
  readonly runs?: Hub
  /**
   * Where the list of changes stays for a while. Braid takes seconds to make it, and an open change, which the app asks
   * for every few seconds, only needs it to know its run and if something took it back out.
   */
  readonly kept?: Kept
  /** Where changes land, which knows what their authors sent along. */
  readonly gate?: Gate
}

export interface Gate {
  readonly url: string
  /** It only has to read. */
  readonly key: string
  readonly repo: GitHub.RepositoryName
  /** Everyone who sees a change then also reads the conversation that it came from. */
  readonly showsChats: boolean
  /** Optional Worker Service Binding (or custom fetcher) to reach the gate privately. */
  readonly fetch?: (request: Request) => Promise<Response>
}

export interface Repository {
  readonly changes: ReadonlyArray<Change.Summary>
  readonly main: Change.Main
}

export interface Kept {
  readonly get: (key: string) => Promise<ReadonlyArray<typeof Row.Type> | undefined>
  readonly set: (key: string, value: ReadonlyArray<typeof Row.Type>) => Promise<void>
}

export interface Hub {
  readonly url: string
  /** The key of an agent in Braid. */
  readonly key: string
  /** Cloudflare Access in front of Braid lets a request with these through. */
  readonly access?: { readonly clientID: string; readonly clientSecret: string }
}

export interface Repo {
  /** What Braid calls it. */
  readonly name: string
  readonly fullName: GitHub.RepositoryName
}

export interface FileEntry {
  readonly name: string
  readonly path: string
  readonly kind: "file" | "dir" | "submodule"
  readonly size: number
}

export interface FileContent {
  readonly path: string
  readonly sha: string
  readonly text: string
  readonly note: string
}

export interface FileTree {
  readonly sha: string
  readonly paths: ReadonlyArray<string>
}

export interface Commit {
  readonly sha: string
  readonly author: string
  readonly committedAt: number
  readonly title: string
  readonly body: string
}

export interface CodeHit {
  readonly path: string
  readonly line: number
  readonly text: string
}

export interface Interface {
  /** The gate that goes with the Braid at `url`, when this knows one. Its key must not leave the server. */
  readonly gateOf: (url: string) => Gate | undefined
  /** The repositories that Braid reads from GitHub. */
  readonly repos: Effect.Effect<ReadonlyArray<Repo>, BwfError.ServiceUnavailableError>
  readonly changes: (repo: Repo) => Effect.Effect<Repository, BwfError.ServiceUnavailableError>
  /** Undefined when none of `repos` has it. */
  readonly change: (
    repos: ReadonlyArray<Repo>,
    id: Change.ID,
  ) => Effect.Effect<Change.Detail | undefined, BwfError.ServiceUnavailableError>
  readonly files: (repo: Repo) => Effect.Effect<FileTree | undefined, BwfError.ServiceUnavailableError>
  readonly commits: (
    repo: Repo,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<Commit>, BwfError.ServiceUnavailableError>
  readonly runs: (repo: Repo) => Effect.Effect<Run.List, BwfError.ServiceUnavailableError>
  /** Undefined when none of `repos` has it. */
  readonly run: (
    repos: ReadonlyArray<Repo>,
    id: Run.ID,
  ) => Effect.Effect<Run.Detail | undefined, BwfError.ServiceUnavailableError>
  /** Braid answers for any repository, so check with `run` that the run is in one that may be shown. */
  readonly log: (
    id: Run.ID,
    workflow: string,
    offset: number,
  ) => Effect.Effect<Run.Log | undefined, BwfError.ServiceUnavailableError>
  readonly listFiles: (
    repo: Repo,
    path?: string,
    rev?: string,
  ) => Effect.Effect<
    { readonly sha: string; readonly entries: ReadonlyArray<FileEntry> },
    BwfError.ServiceUnavailableError
  >
  readonly readFile: (
    repo: Repo,
    path: string,
    rev?: string,
  ) => Effect.Effect<FileContent | undefined, BwfError.ServiceUnavailableError>
  readonly searchCode: (
    repo: Repo,
    query: string,
    limit?: number,
  ) => Effect.Effect<{ readonly sha: string; readonly hits: ReadonlyArray<CodeHit> }, BwfError.ServiceUnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@bwf/Braid") {}

const NOT_CONFIGURED = new BwfError.ServiceUnavailableError({ message: "Changes aren't set up on this server." })
const UNREACHABLE = new BwfError.ServiceUnavailableError({ message: "Couldn't load the changes. Try again soon." })
const NO_RUNS = new BwfError.ServiceUnavailableError({ message: "Braid doesn't show what it runs yet." })
const TIMEOUT_MS = 15_000
/** What the diff of one change may weigh, and one file of it, before a file only shows how much changed. */
const MAX_DIFF = 600_000
const MAX_PATCH = 60_000
const MAX_LOG = 8_000
const MAX_ERROR = 4_000
/** A page shows nothing of the gate rather than waiting for it. */
const GATE_TIMEOUT_MS = 4_000
/** What only means something in a terminal, such as colors. */
const COLORS = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu")
/** The marks around a group of lines, which GitHub folds. */
const GROUPS = /^::endgroup::\n?|^::group::/gmu

export const unconfiguredLayer = Layer.succeed(
  Service,
  Service.of({
    gateOf: () => undefined,
    repos: Effect.succeed([]),
    changes: () => Effect.fail(NOT_CONFIGURED),
    change: () => Effect.fail(NOT_CONFIGURED),
    files: () => Effect.fail(NOT_CONFIGURED),
    commits: () => Effect.fail(NOT_CONFIGURED),
    runs: () => Effect.fail(NOT_CONFIGURED),
    run: () => Effect.fail(NOT_CONFIGURED),
    log: () => Effect.fail(NOT_CONFIGURED),
    listFiles: () => Effect.fail(NOT_CONFIGURED),
    readFile: () => Effect.fail(NOT_CONFIGURED),
    searchCode: () => Effect.fail(NOT_CONFIGURED),
  }),
)

const askAt = <S extends Schema.Top & { readonly DecodingServices: never }>(
  hub: Hub,
  operation: string,
  input: Record<string, string | number>,
  schema: S,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const headers = new Headers({
        authorization: `Bearer ${hub.key}`,
        "content-type": "application/json",
      })
      if (hub.access) {
        headers.set("cf-access-client-id", hub.access.clientID)
        headers.set("cf-access-client-secret", hub.access.clientSecret)
      }
      const response = await fetch(`${hub.url}/api/${operation}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
        // Access answers a request it doesn't know with its sign-in page.
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      })
      if (response.status === 404) return undefined
      if (!response.ok) throw new Error(`Braid answered ${response.status} to ${operation}`)
      return Schema.decodeUnknownSync(schema)(await response.json())
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.tapError((cause) => Effect.logWarning(`Braid: ${cause instanceof Error ? cause.message : "no answer"}`)),
    Effect.mapError(() => UNREACHABLE),
  )

export const make = (config: Config): Interface => {
  const ask = <S extends Schema.Top & { readonly DecodingServices: never }>(
    operation: string,
    input: Record<string, string | number>,
    schema: S,
  ) => askAt(config, operation, input, schema)
  const askRuns = <S extends Schema.Top & { readonly DecodingServices: never }>(
    operation: string,
    input: Record<string, string | number>,
    schema: S,
  ) => askAt(config.runs ?? config, operation, input, schema)

  /** Undefined when it has nothing, isn't set up or doesn't answer: changes can be read without it. */
  const askGate = <S extends Schema.Top & { readonly DecodingServices: never }>(repo: Repo, path: string, schema: S) =>
    Effect.gen(function* () {
      const { gate } = config
      if (!gate || gate.repo !== repo.fullName) return undefined
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const url = `${gate.url}${path}`
          const init: RequestInit = {
            headers: { authorization: `Bearer ${gate.key}` },
            redirect: "manual",
            signal: AbortSignal.any([signal, AbortSignal.timeout(GATE_TIMEOUT_MS)]),
          }
          const response = gate.fetch ? await gate.fetch(new Request(url, init)) : await fetch(url, init)
          if (response.status === 404) return undefined
          if (!response.ok) throw new Error(`the gate answered ${response.status}`)
          return Schema.decodeUnknownSync(schema)(await response.json())
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.tapError((cause) => Effect.logWarning(`Braid: ${cause instanceof Error ? cause.message : "no answer"}`)),
        Effect.orElseSucceed(() => undefined),
      )
    })
  const landingOf = Effect.fnUntraced(function* (repo: Repo, sha: string) {
    if (!FULL_SHA.test(sha)) return undefined
    const known = yield* askGate(repo, `/landings/${sha}`, LandingResponseSchema)
    // Without a conversation, a landing sends its reason in place of one, in the name of the tool.
    const key = config.gate?.showsChats && CHAT_REF.exec(known?.landing?.chatRef ?? "")?.[1]
    const chat = key ? yield* askGate(repo, `/context/${key}/messages`, ChatResponseSchema) : undefined
    return { landing: known?.landing, parts: known?.parts, chat: chat?.agent === LANDING_TOOL ? undefined : chat }
  })

  const listRuns = (repo: Repo) =>
    askRuns("list_runs", { repo: repo.name }, RunsResponseSchema).pipe(
      Effect.filterOrFail(
        (found) => found !== undefined,
        () => NO_RUNS,
      ),
    )
  const listChanges = Effect.fnUntraced(function* (repo: Repo) {
    const rows = (yield* ask("list_changes", { repo: repo.name }, ChangesResponseSchema)) ?? []
    yield* Effect.ignore(Effect.tryPromise(async () => config.kept?.set(repo.name, rows)))
    return rows
  })
  const recentChanges = (repo: Repo) =>
    Effect.tryPromise(async () =>
      Schema.decodeUnknownSync(ChangesResponseSchema)(await config.kept?.get(repo.name)),
    ).pipe(Effect.catch(() => listChanges(repo)))
  /** What lies around a change. A Braid that can't say what it runs still knows its changes. */
  const around = (repo: Repo, rows: ReturnType<typeof listChanges>) =>
    Effect.all(
      {
        rows,
        runs: listRuns(repo).pipe(
          Effect.map((found) => found.runs),
          Effect.orElseSucceed(() => undefined),
        ),
        landings: askGate(repo, "/landings", LandingsResponseSchema).pipe(Effect.map((found) => found ?? [])),
        now: Clock.currentTimeMillis,
      },
      { concurrency: 3 },
    )

  return Service.of({
    gateOf: (url) =>
      [config.url, config.runs?.url].some((known) => known && sameAddress(known, url)) ? config.gate : undefined,
    repos: ask("list_repos", {}, ReposResponseSchema).pipe(
      Effect.map((repos) =>
        (repos ?? []).flatMap((repo) =>
          isRepositoryName(repo.full_name) ? [{ name: repo.repo, fullName: repo.full_name }] : [],
        ),
      ),
    ),
    changes: (repo) =>
      around(repo, listChanges(repo)).pipe(
        Effect.map((known) => ({
          changes: known.rows.map((row) => new Change.Summary(summaryOf(repo, row, known))),
          main: mainOf(repo, known),
        })),
      ),
    change: (repos, id) =>
      Effect.gen(function* () {
        const [row] = yield* Effect.all(
          [
            ask("get_change", { change: id }, DetailRow),
            // With one repository it is clear which list is needed, so it doesn't have to wait for the change.
            repos.length === 1 ? Effect.ignore(recentChanges(repos[0])) : Effect.void,
          ],
          { concurrency: 2 },
        )
        const repo = repos.find((item) => item.name === row?.repo)
        if (!row || !repo) return undefined
        const failed = row.failed_checks ?? row.checks.filter((check) => check.exit_code !== 0).length
        const [known, sent] = yield* Effect.all([around(repo, recentChanges(repo)), landingOf(repo, row.commit)], {
          concurrency: 2,
        })
        const summary = summaryOf(repo, row, known, failed)
        const ran =
          summary.status === "failed" && summary.run
            ? yield* askRuns("get_run", { run: summary.run }, RunResponseSchema).pipe(
                Effect.orElseSucceed(() => undefined),
              )
            : undefined
        const words = wordsOf(row)
        return new Change.Detail({
          ...summary,
          picture: summary.picture ?? words.proof.find(isPicture),
          sha: row.commit,
          ...words,
          parts: sent?.parts?.map((part) => new Change.Part(part)),
          landing: sent?.landing ? landingShown(sent.landing) : undefined,
          chat:
            sent?.chat &&
            new Change.Chat({ ...sent.chat, messages: sent.chat.messages.map((said) => new Change.Message(said)) }),
          failure: summary.status === "failed" ? failureOf(row, ran, sent?.landing ?? undefined) : undefined,
          commits: row.commits.map(
            (commit) => new Change.Commit({ sha: commit.sha, title: commit.title, createdAt: commit.at }),
          ),
          checks: row.checks.map(
            (check) =>
              new Change.Check({
                name: check.name,
                command: check.command,
                passed: check.exit_code === 0,
                durationMs: check.duration_ms,
                log: check.log.replaceAll(COLORS, "").replaceAll(GROUPS, "").slice(-MAX_LOG),
              }),
          ),
          patches: filesOf(row.diff),
          guide: row.guide.map((chapter) => new Change.Chapter(chapter)),
          discussions: discussionsOf(row),
        })
      }),
    runs: (repo) =>
      listRuns(repo).pipe(
        Effect.map(
          ({ runs, locks }) =>
            new Run.List({
              runs: runs.map(
                (row) =>
                  new Run.Summary({
                    ...runOf(repo, row),
                    workflows: row.workflows.map((item) => new Run.Workflow(workflowOf(item))),
                  }),
              ),
              locks: locks.map((lock) => new Run.Lock(lock)),
            }),
        ),
      ),
    run: (repos, id) =>
      askRuns("get_run", { run: id }, RunResponseSchema).pipe(
        Effect.map((row) => {
          const repo = repos.find((item) => item.name === row?.repo)
          if (!row || !repo) return undefined
          return new Run.Detail({
            ...runOf(repo, row),
            changedPaths: row.changed_paths,
            workflows: row.workflows.map(
              (item) =>
                new Run.WorkflowDetail({
                  ...workflowOf(item),
                  jobs: item.jobs.map(
                    (job) =>
                      new Run.Job({ ...partOf(job), steps: job.steps.map((step) => new Run.Step(partOf(step))) }),
                  ),
                }),
            ),
            annotations: row.annotations.map(
              (note) =>
                new Run.Annotation({
                  ...note,
                  // Braid names the workflow here, and everything else goes by its file.
                  workflow: row.workflows.find((item) => item.name === note.workflow)?.file ?? note.workflow,
                  job: note.job ?? "",
                  step: note.step ?? "",
                }),
            ),
          })
        }),
      ),
    log: (id, workflow, offset) =>
      askRuns("get_run_log", { run: id, workflow, offset }, LogResponseSchema).pipe(
        Effect.map((log) => log && new Run.Log({ ...log, text: log.text.replaceAll(COLORS, "") })),
      ),
    files: (repo) =>
      ask("list_tree", { repo: repo.name }, FileTreeResponseSchema).pipe(
        Effect.map((tree) => tree && { sha: tree.sha, paths: tree.paths }),
      ),
    commits: (repo, limit = 100) =>
      ask("list_commits", { repo: repo.name, limit }, CommitRowsResponseSchema).pipe(
        Effect.map((rows) =>
          (rows ?? []).map((row) => ({
            sha: row.sha,
            author: row.author,
            committedAt: row.committed_at,
            title: row.title,
            body: row.body,
          })),
        ),
      ),
    listFiles: (repo, path = "", rev = "") =>
      ask("list_files", { repo: repo.name, path, rev }, ListFilesResponseSchema).pipe(
        Effect.map((found) => found ?? { sha: "", entries: [] }),
      ),
    readFile: (repo, path, rev = "") => ask("read_file", { repo: repo.name, path, rev }, ReadFileResponseSchema),
    searchCode: (repo, query, limit = 30) =>
      ask("search_code", { repo: repo.name, query, limit }, SearchCodeResponseSchema).pipe(
        Effect.map((found) => found ?? { sha: "", hits: [] }),
      ),
  })
}

export const layer = (config: Config) => Layer.succeed(Service, make(config))

/** Adapts a Braid client to the read-only `GitHubRepoRead.Reader` contract used by Coordinator tools. */
export function asRepoReader(
  client: Interface,
  hubUrl: string,
  fallback?: GitHubRepoRead.Reader,
): GitHubRepoRead.Reader {
  const baseUrl = hubUrl.replace(/\/+$/u, "")
  const findRepo = async (fullName: GitHub.RepositoryName) => {
    const repos = await Effect.runPromise(client.repos)
    return repos.find((item) => item.fullName === fullName)
  }

  return {
    listFiles: async ({ repo, path, ref }) => {
      const target = await findRepo(repo)
      if (!target) {
        if (fallback) return fallback.listFiles({ repo, path, ref })
        throw new Error(`Repository ${repo} is not available in this space's Braid source.`)
      }
      const res = await Effect.runPromise(client.listFiles(target, path ?? "", ref ?? ""))
      return res.entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        type: entry.kind,
        size: entry.size,
      }))
    },
    readFile: async ({ repo, path, ref, startLine, endLine }) => {
      const target = await findRepo(repo)
      if (!target) {
        if (fallback) return fallback.readFile({ repo, path, ref, startLine, endLine })
        throw new Error(`Repository ${repo} is not available in this space's Braid source.`)
      }
      const file = await Effect.runPromise(client.readFile(target, path, ref ?? ""))
      if (!file || (!file.text && file.note)) {
        throw new Error(file?.note || `File not found: ${path}`)
      }
      const lines = file.text.split("\n")
      const totalLines = lines.length
      const start = Math.max(1, Math.trunc(startLine ?? 1))
      const end = Math.min(totalLines, Math.trunc(endLine ?? Math.min(totalLines, start + 249)))
      const content = start > totalLines ? "" : lines.slice(start - 1, end).join("\n")
      return {
        path: file.path,
        sha: file.sha,
        ref,
        totalLines,
        startLine: start,
        endLine: Math.max(start, end),
        content,
      }
    },
    searchCode: async ({ repo, query, perPage }) => {
      const target = await findRepo(repo)
      if (!target) {
        if (fallback) return fallback.searchCode({ repo, query, perPage })
        throw new Error(`Repository ${repo} is not available in this space's Braid source.`)
      }
      const res = await Effect.runPromise(client.searchCode(target, query, perPage ?? 30))
      return res.hits.map((hit) => ({
        path: hit.path,
        sha: res.sha,
        url: `${baseUrl}/code/${encodeURIComponent(target.name)}?path=${encodeURIComponent(hit.path)}`,
      }))
    },
    listPullRequests: async ({ repo, state, perPage }) => {
      const target = await findRepo(repo)
      if (!target) {
        if (fallback) return fallback.listPullRequests({ repo, state, perPage })
        throw new Error(`Repository ${repo} is not available in this space's Braid source.`)
      }
      const found = await Effect.runPromise(client.changes(target))
      const wanted = state ?? "open"
      const filtered = found.changes.filter((change) => {
        const isOpen =
          change.status === "open" ||
          change.status === "ready" ||
          change.status === "checking" ||
          change.status === "fixing" ||
          change.status === "blocked"
        if (wanted === "open") return isOpen
        if (wanted === "closed") return !isOpen
        return true
      })
      return filtered.slice(0, perPage ?? 20).map((change, idx) => ({
        number: idx + 1,
        title: change.title,
        state: change.status,
        draft: change.status === "parked",
        headBranch: change.branch ?? "",
        baseBranch: "main",
        author: change.author,
        url: `${baseUrl}/changes/${encodeURIComponent(change.id)}`,
      }))
    },
  }
}

// ---------------------------------------------------------------------------------------------

const isRepositoryName = Schema.is(GitHub.RepositoryName)
const ReposResponseSchema = Schema.Array(Schema.Struct({ repo: Schema.String, full_name: Schema.String }))
const FileTreeResponseSchema = Schema.Struct({
  sha: Schema.String,
  paths: Schema.Array(Schema.String),
})
const CommitRowsResponseSchema = Schema.Array(
  Schema.Struct({
    sha: Schema.String,
    author: Schema.String,
    committed_at: Schema.Number,
    title: Schema.String,
    body: Schema.String,
  }),
)

const Row = Schema.Struct({
  id: Change.ID,
  repo: Schema.String,
  title: Schema.String,
  state: Schema.String,
  agent: Schema.String,
  author: Schema.String,
  commit: Schema.String,
  branch: Schema.String,
  landed_at: Schema.Number,
  added: Schema.Number,
  removed: Schema.Number,
  files: Schema.Number,
  /** Optional for compatibility with Braid servers that do not report failed check counts. */
  failed_checks: Schema.optionalKey(Schema.Number),
})
const ChangesResponseSchema = Schema.Array(Row)
const DetailRow = Schema.Struct({
  ...Row.fields,
  body: Schema.String,
  commits: Schema.Array(Schema.Struct({ sha: Schema.String, title: Schema.String, at: Schema.Number })),
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      command: Schema.String,
      exit_code: Schema.Number,
      duration_ms: Schema.Number,
      log: Schema.String,
    }),
  ),
  diff: Schema.String,
  guide: Schema.Array(Schema.Struct({ title: Schema.String, text: Schema.String, files: Schema.Array(Schema.String) })),
  findings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      by: Schema.String,
      at: Schema.Number,
      path: Schema.String,
      line: Schema.Number,
      priority: Schema.String,
      title: Schema.String,
      body: Schema.String,
      resolved: Schema.Boolean,
    }),
  ),
  notes: Schema.Array(
    Schema.Struct({
      by: Schema.String,
      at: Schema.Number,
      path: Schema.String,
      line: Schema.Number,
      finding: Schema.String,
      text: Schema.String,
    }),
  ),
  transcript: Schema.String,
})

const Part = Schema.Struct({
  name: Schema.String,
  status: Schema.Union([Run.Status, Schema.Literal("finished")]),
  duration_ms: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const WorkflowRow = Schema.Struct({
  ...Part.fields,
  file: Schema.String,
  reason: Schema.String,
  matched: Schema.Array(Schema.String),
})
const RunRow = Schema.Struct({
  id: Run.ID,
  repo: Schema.String,
  domain: Schema.String,
  from: Schema.String,
  to: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  started_at: Schema.Number,
  finished_at: Schema.NullOr(Schema.Number),
  dry_run: Schema.Boolean,
})
const RunSummaryRow = Schema.Struct({ ...RunRow.fields, workflows: Schema.Array(WorkflowRow) })
const RunsResponseSchema = Schema.Struct({
  runs: Schema.Array(RunSummaryRow),
  locks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      run: Run.ID,
      workflow: Schema.String,
      since: Schema.Number,
      alive: Schema.Boolean,
    }),
  ),
})
const RunResponseSchema = Schema.Struct({
  ...RunRow.fields,
  changed_paths: Schema.Array(Schema.String),
  workflows: Schema.Array(
    Schema.Struct({
      ...WorkflowRow.fields,
      jobs: Schema.Array(Schema.Struct({ ...Part.fields, steps: Schema.Array(Part) })),
    }),
  ),
  annotations: Schema.Array(
    Schema.Struct({
      level: Schema.Literals(["error", "warning", "notice"]),
      message: Schema.String,
      workflow: Schema.String,
      job: Schema.optionalKey(Schema.NullOr(Schema.String)),
      step: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
})
const LogResponseSchema = Schema.Struct({ text: Schema.String, next: Schema.Number, done: Schema.Boolean })
const ListFilesResponseSchema = Schema.Struct({
  sha: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      kind: Schema.Literals(["file", "dir", "submodule"]),
      size: Schema.Number,
    }),
  ),
})
const ReadFileResponseSchema = Schema.Struct({
  path: Schema.String,
  sha: Schema.String,
  text: Schema.String,
  note: Schema.String,
})
const SearchCodeResponseSchema = Schema.Struct({
  sha: Schema.String,
  hits: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      line: Schema.Number,
      text: Schema.String,
    }),
  ),
})

const FULL_SHA = /^[0-9a-f]{40}$/u
const CHAT_REF = /^r2:\/\/bwf-context\/([0-9a-f]{64})$/u
const LANDING_TOOL = "bwf-cli"
const Link = Schema.Struct({ label: Schema.String, url: Schema.String })
const LandingRow = Schema.Struct({
  commitSha: Schema.String,
  reason: Schema.String,
  agent: Schema.String,
  landedAt: Schema.String,
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      command: Schema.String,
      passed: Schema.Boolean,
      durationMs: Schema.NullOr(Schema.Number),
    }),
  ),
  merges: Schema.Array(
    Schema.Struct({ path: Schema.String, name: Schema.String, by: Schema.Literals(["function", "agent"]) }),
  ),
  chatRef: Schema.NullOr(Schema.String),
  undone: Schema.NullOr(
    Schema.Struct({
      check: Schema.String,
      reason: Schema.String,
      issue: Schema.NullOr(Schema.Struct({ key: Schema.String, url: Schema.String })),
    }),
  ),
})
const LandingResponseSchema = Schema.Struct({
  landing: Schema.NullOr(LandingRow),
  parts: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        change: Schema.Literals(["added", "changed", "renamed", "moved", "removed"]),
        kind: Schema.String,
        name: Schema.String,
        previousName: Schema.optionalKey(Schema.String),
        path: Schema.String,
        previousPath: Schema.optionalKey(Schema.String),
        line: Schema.Number,
        endLine: Schema.Number,
      }),
    ),
  ),
})
const ShownRow = Schema.Struct({
  text: Schema.String,
  media: Schema.optionalKey(Schema.String),
  missing: Schema.optionalKey(Schema.String),
})
const EntryRow = Schema.Struct({
  title: Schema.String,
  audience: Schema.Literals(["people", "docs", "nobody"]),
  unnoticed: Schema.optionalKey(Schema.String),
  why: Schema.Struct({ words: Schema.String, who: Schema.String, link: Schema.optionalKey(Schema.String) }),
  before: Schema.optionalKey(ShownRow),
  now: Schema.Array(ShownRow),
  tried: Schema.Array(Schema.Struct({ text: Schema.String, evidence: Schema.String })),
  spotlight: Schema.optionalKey(
    Schema.Array(Schema.Struct({ title: Schema.String, text: Schema.String, media: Schema.String })),
  ),
  partOf: Schema.optionalKey(Schema.String),
})
const LandedRow = Schema.Struct({
  commitSha: Schema.String,
  proofs: Schema.Array(Link),
  // A gate from before entries doesn't send any.
  entry: Schema.optionalKey(Schema.NullOr(EntryRow)),
})
const LandingsResponseSchema = Schema.Array(LandedRow)
const ChatResponseSchema = Schema.Struct({
  agent: Schema.String,
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String,
      at: Schema.String,
    }),
  ),
  wrote: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String, message: Schema.String })),
})

const landingShown = (row: typeof LandingRow.Type) =>
  new Change.Landing({
    reason: row.reason,
    agent: row.agent,
    landedAt: Date.parse(row.landedAt),
    checks: row.checks.map((check) => new Change.AuthorCheck({ ...check, durationMs: check.durationMs ?? undefined })),
    merged: row.merges.map((item) => new Change.Merged(item)),
  })

export const isPicture = (proof: { readonly url: string }) => /\.(?:png|jpe?g|webp|gif)(?:\?|$)/iu.test(proof.url)

const runOf = (repo: Repo, row: typeof RunRow.Type) => ({
  id: row.id,
  repo: repo.fullName,
  domain: row.domain,
  from: row.from,
  to: row.to,
  title: row.title ?? "",
  startedAt: row.started_at,
  finishedAt: row.finished_at ?? undefined,
  dryRun: row.dry_run,
})
const partOf = (row: typeof Part.Type) => ({
  name: row.name,
  // A step of a running job has only a log, which doesn't say how the step ended. The job went on, so it didn't fail it.
  status: row.status === "finished" ? "success" : row.status,
  durationMs: row.duration_ms ?? undefined,
})
const workflowOf = (row: typeof WorkflowRow.Type) => ({
  ...partOf(row),
  file: row.file,
  reason: row.reason,
  matched: row.matched,
})

const statuses = new Map<string, Change.Status>([
  ["branch", "open"],
  ["proposed", "open"],
  ["approved", "ready"],
  ["merged", "merged"],
  ["admitted", "checking"],
  ["re_queued", "checking"],
  ["verified", "passed"],
  ["quarantined", "failed"],
  ["fixing", "fixing"],
  ["needs_hil", "blocked"],
  ["fix_forward", "blocked"],
  ["waiting", "parked"],
  ["abandoned", "closed"],
  ["rejected", "closed"],
])

/** The other changes of its repository and what Braid ran, which is undefined when Braid doesn't say. */
interface Around {
  readonly rows: ReadonlyArray<typeof Row.Type>
  readonly runs: ReadonlyArray<typeof RunSummaryRow.Type> | undefined
  /** The newest ones that went through the gate. */
  readonly landings: ReadonlyArray<typeof LandedRow.Type>
  readonly now: number
}

const summaryOf = (repo: Repo, row: typeof Row.Type, known: Around, failed = row.failed_checks ?? 0) => {
  const run = runFor(row, known)
  const undoes = known.rows.find((other) => sameCommit(undoneBy(row), other.commit))
  return {
    id: row.id,
    repo: repo.fullName,
    title: undoes ? `Undo "${undoes.title}"` : row.title,
    status: statusOf(row, known, run, failed),
    author: row.author || row.agent,
    branch: row.branch || undefined,
    updatedAt: row.landed_at,
    added: row.added,
    removed: row.removed,
    files: row.files,
    run: run?.id,
    undoneBy: undoing(row, known)?.id,
    picture: pictureOf(row, known),
    entry: entryOf(row, known),
  }
}

const sameAddress = (a: string, b: string) => a.replace(/\/+$/u, "") === b.replace(/\/+$/u, "")

const landedWith = (row: typeof Row.Type, { landings }: Around) =>
  landings.find((landing) => sameCommit(row.commit, landing.commitSha))

function pictureOf(row: typeof Row.Type, known: Around) {
  const proof = landedWith(row, known)?.proofs.find(isPicture)
  return proof && new Change.Proof(proof)
}

function entryOf(row: typeof Row.Type, known: Around) {
  const entry = landedWith(row, known)?.entry
  if (!entry) return undefined
  return entryShown(entry, known.rows.find((other) => sameCommit(entry.partOf, other.commit))?.id)
}

export const entryShown = (entry: typeof EntryRow.Type, partOf?: Change.ID) =>
  new Change.Entry({
    ...entry,
    before: entry.before && new Change.Shown(entry.before),
    now: entry.now.map((item) => new Change.Shown(item)),
    spotlight: entry.spotlight?.map((step) => new Change.SpotlightStep(step)),
    partOf,
  })

/** Why it failed: what the checks on the main branch marked as errors, or what was kept when it was taken out. */
function failureOf(
  row: typeof DetailRow.Type,
  run: typeof RunResponseSchema.Type | undefined,
  landing: typeof LandingRow.Type | undefined,
) {
  const errors = run?.annotations.filter((note) => note.level === "error") ?? []
  const check = row.checks.find((item) => item.exit_code !== 0)
  const marked = errors.map((note) => note.message).join("\n")
  const error = marked || landing?.undone?.reason || check?.log || ""
  return new Change.Failure({
    check:
      errors[0]?.job ??
      landing?.undone?.check ??
      check?.name ??
      run?.workflows.find((item) => item.status === "failure")?.name,
    error: error.replaceAll(COLORS, "").trim().slice(-MAX_ERROR),
    issue: landing?.undone?.issue ?? undefined,
  })
}

/** How the main branch does, going by the newest result of each workflow that checks it. */
function mainOf(repo: Repo, known: Around) {
  const runs = (known.runs ?? [])
    .filter((run) => !run.dry_run && run.finished_at !== null)
    .map((run) => ({ ...run, workflows: run.workflows.filter((item) => !DELIVERS.test(item.file)) }))
    .toSorted((a, b) => b.started_at - a.started_at)
  const passed = (run: (typeof runs)[number]) =>
    run.workflows.some((item) => item.status === "success") && run.workflows.every((item) => item.status !== "failure")
  const results = (file: string) =>
    runs.flatMap((run) => {
      const status = run.workflows.find((item) => item.file === file)?.status
      return status === "success" || status === "failure" ? [{ run, failed: status === "failure" }] : []
    })

  // For each workflow that fails now, the first run in which it did.
  const broke = [...new Set(runs.flatMap((run) => run.workflows.map((item) => item.file)))]
    .flatMap((file) => {
      const all = results(file)
      const good = all.findIndex((item) => !item.failed)
      const first = all[(good < 0 ? all.length : good) - 1]
      return first ? [first.run] : []
    })
    .toSorted((a, b) => a.started_at - b.started_at)
  const [first] = broke
  if (!first) {
    const stuck = stuckOn(known)
    if (stuck) {
      return new Change.Main({
        repo: repo.fullName,
        status: "broken",
        since: stuck.first.landed_at,
        brokenBy: stuck.first.id,
        lastGood: stuck.good?.commit,
      })
    }
    const last = runs.find(passed)
    if (!last) return new Change.Main({ repo: repo.fullName, status: "unknown" })
    // Healthy since the last time that something failed.
    const fixed = runs.slice(
      0,
      runs.findIndex((run) => run.workflows.some((item) => item.status === "failure")) + 1 || undefined,
    )
    const since = fixed.filter(passed).at(-1) ?? last
    return new Change.Main({
      repo: repo.fullName,
      status: "healthy",
      since: since.finished_at ?? undefined,
      lastGood: last.to,
    })
  }
  const culprits = broke.map((run) => culpritOf(run, known))
  const undone = culprits.every((row) => row && undoing(row, known))
  return new Change.Main({
    repo: repo.fullName,
    status: undone ? "checking" : "broken",
    since: first.finished_at ?? undefined,
    brokenBy: (culprits.find((row) => row && !undoing(row, known)) ?? culprits[0])?.id,
    lastGood: runs.find((run) => run.started_at < first.started_at && passed(run))?.to,
  })
}

/** The first of the newest landed changes that Braid gave up on without a run, and the last good one before it. */
function stuckOn(known: Around) {
  const judged = known.rows
    .flatMap((row) => {
      const run = runFor(row, known)
      if (undoing(row, known)) return []
      if (!run && statuses.get(row.state) === "blocked") return landedWith(row, known) ? [{ row, good: false }] : []
      return statusOf(row, known, run, row.failed_checks ?? 0) === "passed" ? [{ row, good: true }] : []
    })
    .toSorted((a, b) => b.row.landed_at - a.row.landed_at)
  const at = judged.findIndex(({ good }) => good)
  const first = judged[(at < 0 ? judged.length : at) - 1]
  return first && { first: first.row, good: judged[at]?.row }
}

/** The change that a failed run is about: the one that was taken out for it, or the last one in it. */
function culpritOf(run: typeof RunSummaryRow.Type, known: Around) {
  const within = known.rows.filter((row) => {
    const landed = known.rows.toSorted((a, b) => a.landed_at - b.landed_at)
    const place = (commit: string) => landed.findIndex((other) => sameCommit(commit, other.commit))
    const [from, at, to] = [place(run.from), place(row.commit), place(run.to)]
    return sameCommit(run.to, row.commit) || (from >= 0 && from < at && at <= to)
  })
  return within.find((row) => undoing(row, known)) ?? within.find((row) => sameCommit(run.to, row.commit))
}

/** How long Braid may take to begin with a change, when it doesn't say what it runs. */
const BEGINS_MS = 60 * 60_000

/** These bring the code somewhere. When one fails, the code can still be fine. */
const DELIVERS = /^(?:deploy|release|publish)/u

function statusOf(
  row: typeof Row.Type,
  known: Around,
  run: typeof RunSummaryRow.Type | undefined,
  failed: number,
): Change.Status {
  const status = statuses.get(row.state) ?? "merged"
  // Braid calls a change verified once a later one passes, even if its own checks failed. A run with it in it says more.
  if (status === "passed" && failed > 0 && !(run && checksPassed(run))) return "failed"
  // Nobody has to bring in what the gate already let onto the main branch. How that one does is said by `mainOf`.
  const stuck = status === "blocked" && !landedWith(row, known)
  if (stuck || (status !== "blocked" && status !== "checking" && status !== "merged")) return status
  if (undoing(row, known)) return "failed"
  // What is admitted stays so for good in a repository where nothing checks it.
  if (!run) return status === "checking" && !known.runs && known.now - row.landed_at < BEGINS_MS ? "checking" : "merged"
  if (run.finished_at === null) return run.workflows.some((item) => item.status === "stopped") ? "merged" : "checking"
  if (checksOf(run).some((item) => item.status === "failure")) return "failed"
  return checksPassed(run) ? "passed" : "merged"
}

const checksOf = (run: typeof RunSummaryRow.Type) => run.workflows.filter((item) => !DELIVERS.test(item.file))

const checksPassed = (run: typeof RunSummaryRow.Type) =>
  run.finished_at !== null &&
  checksOf(run).some((item) => item.status === "success") &&
  checksOf(run).every((item) => item.status !== "failure")

/** The newest run with this change in it. A run is about every change after one commit, up to and with another. */
function runFor(row: typeof Row.Type, { rows, runs = [] }: Around) {
  const landed = rows.toSorted((a, b) => a.landed_at - b.landed_at)
  const place = (commit: string) => landed.findIndex((other) => sameCommit(commit, other.commit))
  const at = place(row.commit)
  return runs
    .filter((run) => {
      if (run.dry_run) return false
      if (sameCommit(run.to, row.commit)) return true
      const [from, to] = [place(run.from), place(run.to)]
      return from >= 0 && from < at && at <= to
    })
    .toSorted((a, b) => b.started_at - a.started_at)[0]
}

/** One of them can be shorter. */
const sameCommit = (a: string | undefined, b: string) =>
  a !== undefined && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a))

/** The commit that a change of Braid takes back out. */
const undoneBy = (row: { readonly title: string }) => /^revert\(quarantine\): ([0-9a-f]{7,40})$/u.exec(row.title)?.[1]

/** The change that took this one back out. */
const undoing = (row: typeof Row.Type, known: Around) =>
  known.rows.find((other) => sameCommit(undoneBy(other), row.commit))

/** What Braid writes in place of a conversation for a commit that it found on GitHub, with the commit's message below. */
const SYNCED = /^source: github-sync\n(?:[a-z]+: .*\n)*\n?/u
/** The pictures and the evidence of a changelog entry are proof too. */
const PROOF = /^(?:Proof|Before|Now|Tried): (.+?) \| (https:\/\/\S+)$/u
const SESSION = /^Claude-Session: (https:\/\/\S+)$/u
/** Lines at the end of a message that only mean something to tools. */
const TRAILER = /^(?:Co-Authored-By|Signed-off-by|Braid-[A-Za-z-]+): /iu

/** What was written about a change, with what its lines mean. */
export function wordsOf({ body, transcript }: Pick<typeof DetailRow.Type, "body" | "transcript">) {
  const synced = SYNCED.exec(transcript)
  // The title of a commit is the first line of its message.
  const message = synced ? transcript.slice(synced[0].length).split("\n").slice(1).join("\n") : ""
  const proof: Array<Change.Proof> = []
  const rest: Array<string> = []
  let session: string | undefined
  for (const line of (body || message).split("\n")) {
    const [, label, url] = PROOF.exec(line) ?? []
    if (label && url) proof.push(new Change.Proof({ label, url }))
    else if (SESSION.test(line)) session = SESSION.exec(line)?.[1]
    else if (!TRAILER.test(line)) rest.push(line)
  }
  return { description: rest.join("\n").trim(), proof, session, conversation: synced ? "" : transcript }
}

/** Every finding with the notes that answer it, and the other notes by the line that they are about. */
function discussionsOf({ findings, notes }: typeof DetailRow.Type): ReadonlyArray<Change.Discussion> {
  const said = (note: (typeof notes)[number]) =>
    new Change.Comment({ author: note.by, text: note.text, createdAt: note.at })
  const problems = findings.map(
    (finding) =>
      new Change.Discussion({
        id: finding.id,
        path: finding.path || undefined,
        line: finding.line,
        problem: { title: finding.title, priority: finding.priority, resolved: finding.resolved },
        comments: [
          new Change.Comment({ author: finding.by, text: finding.body, createdAt: finding.at }),
          ...notes.filter((note) => note.finding === finding.id).map(said),
        ],
      }),
  )
  const others = Map.groupBy(
    notes.filter((note) => !note.finding),
    (note) => `${note.path}:${note.line}`,
  )
  return [
    ...problems,
    ...Array.from(
      others,
      ([id, [first, ...more]]) =>
        new Change.Discussion({
          id,
          path: first.path || undefined,
          line: first.line,
          comments: [first, ...more].map(said),
        }),
    ),
  ]
}

/** Splits what `git diff` prints into its files. */
export function filesOf(diff: string): ReadonlyArray<Change.File> {
  let room = MAX_DIFF
  return diff
    .split(/^(?=diff --git )/mu)
    .filter((part) => part.startsWith("diff --git "))
    .map((part) => {
      const start = part.search(/^@@ /mu)
      const head = start < 0 ? part : part.slice(0, start)
      const patch = start < 0 ? "" : part.slice(start)
      const lines = patch.split("\n")
      const shown = patch.length > 0 && patch.length <= MAX_PATCH && patch.length <= room
      if (shown) room -= patch.length
      return new Change.File({
        path: pathIn(head),
        added: lines.filter((line) => line.startsWith("+")).length,
        removed: lines.filter((line) => line.startsWith("-")).length,
        created: /^new file mode /mu.test(head),
        patch: shown ? patch : undefined,
      })
    })
}

/** Git quotes a name with unusual letters, and writes a tab after one with spaces. */
function pathIn(head: string) {
  const name =
    /^\+\+\+ "?b\/(.+?)"?\t?$/mu.exec(head)?.[1] ??
    /^--- "?a\/(.+?)"?\t?$/mu.exec(head)?.[1] ??
    /^rename to "?(.+?)"?$/mu.exec(head)?.[1]
  // A file without lines to show has no names of its own, and both halves of the first line are the same.
  return name ?? /^diff --git "?a\/(.+?)"? "?b\/\1"?$/mu.exec(head)?.[1] ?? "Unknown file"
}
