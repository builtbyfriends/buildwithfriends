import { Braid } from "@bwf/core/changes/braid"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { GitHubApp } from "@bwf/core/github/app"
import { Change } from "@bwf/schema/change"
import { Run } from "@bwf/schema/run"
import { Effect, Layer, Option, Schema } from "effect"
import { resolveTenantBraid } from "../braid-repos.js"
import { mcpErr, mcpOk, requireSpaceScope } from "./context.js"
import type { McpArgs, McpContext } from "./context.js"

const decodeChangeID = Schema.decodeUnknownOption(Change.ID)
const decodeRunID = Schema.decodeUnknownOption(Run.ID)
const ChangeToolArgs = Schema.Struct({
  target_space_id: Schema.optionalKey(Schema.String),
  space_id: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Finite),
  change_id: Schema.optionalKey(Schema.String),
  run_id: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  workflow: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(Schema.Finite),
  repo: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
  start_line: Schema.optionalKey(Schema.Finite),
  end_line: Schema.optionalKey(Schema.Finite),
})
const decodeChangeToolArgs = Schema.decodeUnknownOption(ChangeToolArgs)

const DEFAULT_CHANGE_LIMIT = 25
const DEFAULT_RUN_LIMIT = 20
const MAX_LIMIT = 100

function parseLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback
  const n = Math.trunc(raw)
  if (n < 1) return 1
  if (n > MAX_LIMIT) return MAX_LIMIT
  return n
}

function runStatus(run: Pick<Run.Summary, "finishedAt" | "dryRun" | "workflows">): Run.Status {
  if (run.dryRun) return "dry_run"
  if (run.finishedAt === undefined) {
    return run.workflows.some((item) => item.status === "stopped") ? "stopped" : "running"
  }
  if (run.workflows.some((item) => item.status === "failure")) return "failure"
  if (run.workflows.some((item) => item.status === "stopped")) return "stopped"
  if (run.workflows.some((item) => item.status === "success")) return "success"
  return "skipped"
}

function runBraidEffect<A>(
  ctx: McpContext,
  effect: Effect.Effect<A, { readonly message: string }, ControlPlaneStore.Service | GitHubApp.Service | Braid.Service>,
) {
  const layer = Layer.mergeAll(
    Layer.succeed(ControlPlaneStore.Service, ctx.store),
    Layer.succeed(GitHubApp.Service, ctx.github),
    Layer.succeed(Braid.Service, ctx.braid),
  )
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(layer),
      Effect.match({
        onFailure: (error) => ({ ok: false as const, message: error.message }),
        onSuccess: (value) => ({ ok: true as const, value }),
      }),
    ),
  )
}

export async function handleChangeTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
): Promise<Response | undefined> {
  if (
    toolName !== "list_changes" &&
    toolName !== "get_change" &&
    toolName !== "list_runs" &&
    toolName !== "get_run" &&
    toolName !== "get_run_log" &&
    toolName !== "list_repo_files" &&
    toolName !== "read_repo_file" &&
    toolName !== "search_repo_code"
  ) {
    return undefined
  }

  const emptyArgs: typeof ChangeToolArgs.Type = {}
  const parsedArgs = Option.getOrElse(decodeChangeToolArgs(args), () => emptyArgs)
  const spaceResult = await requireSpaceScope(
    ctx,
    toolName,
    parsedArgs.target_space_id ?? parsedArgs.space_id,
    "tenant.read",
  )
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID

  if (toolName === "list_changes") {
    const limit = parseLimit(parsedArgs.limit, DEFAULT_CHANGE_LIMIT)
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const found = yield* Effect.forEach(resolved.repos, (entry) => entry.client.changes(entry.repo), {
          concurrency: 4,
        })
        const all = found.flatMap((item) => item.changes).toSorted((a, b) => b.updatedAt - a.updatedAt)
        return {
          connected: resolved.connected,
          repos: resolved.repos.map((entry) => entry.repo.fullName),
          total: all.length,
          changes: all.slice(0, limit),
          main: found.map((item) => item.main),
        }
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      connected: result.value.connected,
      repos: result.value.repos,
      count: result.value.changes.length,
      total: result.value.total,
      changes: result.value.changes,
      main: result.value.main,
    })
  }

  if (toolName === "get_change") {
    const rawID = parsedArgs.change_id ?? parsedArgs.id
    const parsedID = decodeChangeID(rawID?.trim())
    if (Option.isNone(parsedID)) {
      return mcpErr(ctx.rpcID, -32602, "get_change requires a valid `change_id`.")
    }
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        return resolved.repos.length > 0 ? yield* resolved.change(parsedID.value) : undefined
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    if (!result.value) {
      return mcpErr(ctx.rpcID, -32004, `Change "${parsedID.value}" not found.`)
    }
    const change = result.value
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      change: {
        id: change.id,
        repo: change.repo,
        sha: change.sha,
        title: change.title,
        description: change.description,
        status: change.status,
        author: change.author,
        branch: change.branch ?? null,
        updatedAt: change.updatedAt,
        added: change.added,
        removed: change.removed,
        files: change.files,
        run: change.run ?? null,
        undoneBy: change.undoneBy ?? null,
        commits: change.commits,
        checks: change.checks,
        proof: change.proof,
        diffSummary: change.patches.map((file) => ({
          path: file.path,
          added: file.added,
          removed: file.removed,
          created: file.created,
        })),
        discussions: change.discussions,
        session: change.session ?? null,
        parts: change.parts ?? null,
        landing: change.landing ?? null,
        failure: change.failure ?? null,
      },
    })
  }

  if (toolName === "list_runs") {
    const limit = parseLimit(parsedArgs.limit, DEFAULT_RUN_LIMIT)
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const found = yield* Effect.forEach(resolved.repos, (entry) => entry.client.runs(entry.repo), {
          concurrency: 4,
        })
        const allRuns = found.flatMap((item) => item.runs).toSorted((a, b) => b.startedAt - a.startedAt)
        const locks = found.flatMap((item) => item.locks)
        return {
          connected: resolved.connected,
          repos: resolved.repos.map((entry) => entry.repo.fullName),
          total: allRuns.length,
          runs: allRuns.slice(0, limit).map((run) => ({
            id: run.id,
            repo: run.repo,
            domain: run.domain,
            from: run.from,
            to: run.to,
            title: run.title,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            dryRun: run.dryRun,
            workflows: run.workflows,
            status: runStatus(run),
          })),
          locks,
        }
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      connected: result.value.connected,
      repos: result.value.repos,
      count: result.value.runs.length,
      total: result.value.total,
      runs: result.value.runs,
      locks: result.value.locks,
    })
  }

  if (toolName === "get_run") {
    const rawID = parsedArgs.run_id ?? parsedArgs.id
    const parsedID = decodeRunID(rawID?.trim())
    if (Option.isNone(parsedID)) {
      return mcpErr(ctx.rpcID, -32602, "get_run requires a valid `run_id`.")
    }
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const found = resolved.repos.length > 0 ? yield* resolved.run(parsedID.value) : undefined
        return found?.run
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    if (!result.value) {
      return mcpErr(ctx.rpcID, -32004, `Run "${parsedID.value}" not found.`)
    }
    const run = result.value
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      run: {
        id: run.id,
        repo: run.repo,
        domain: run.domain,
        from: run.from,
        to: run.to,
        title: run.title,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        dryRun: run.dryRun,
        changedPaths: run.changedPaths,
        workflows: run.workflows,
        annotations: run.annotations,
        status: runStatus(run),
      },
    })
  }

  if (toolName === "list_repo_files") {
    const repoName = parsedArgs.repo?.trim() ?? ""
    if (!repoName) return mcpErr(ctx.rpcID, -32602, "list_repo_files requires `repo`.")
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const entry = resolved.repos.find((item) => item.repo.fullName === repoName || item.repo.name === repoName)
        if (!entry) return undefined
        const listed = yield* entry.client.listFiles(
          entry.repo,
          parsedArgs.path?.trim() ?? "",
          parsedArgs.ref?.trim() ?? "",
        )
        return { repo: entry.repo.fullName, ...listed }
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    if (!result.value) return mcpErr(ctx.rpcID, -32004, `Repository "${repoName}" is not available in this space.`)
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      repo: result.value.repo,
      sha: result.value.sha,
      path: parsedArgs.path?.trim() ?? "",
      entries: result.value.entries,
    })
  }

  if (toolName === "read_repo_file") {
    const repoName = parsedArgs.repo?.trim() ?? ""
    const filePath = parsedArgs.path?.trim() ?? ""
    if (!repoName || !filePath) return mcpErr(ctx.rpcID, -32602, "read_repo_file requires `repo` and `path`.")
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const entry = resolved.repos.find((item) => item.repo.fullName === repoName || item.repo.name === repoName)
        if (!entry) return { kind: "no_repo" as const }
        const file = yield* entry.client.readFile(entry.repo, filePath, parsedArgs.ref?.trim() ?? "")
        if (!file || (!file.text && file.note)) {
          return { kind: "no_file" as const, note: file?.note ?? `File "${filePath}" not found.` }
        }
        return { kind: "ok" as const, repo: entry.repo.fullName, file }
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    if (result.value.kind === "no_repo") {
      return mcpErr(ctx.rpcID, -32004, `Repository "${repoName}" is not available in this space.`)
    }
    if (result.value.kind === "no_file") {
      return mcpErr(ctx.rpcID, -32004, result.value.note)
    }
    const lines = result.value.file.text.split("\n")
    const totalLines = lines.length
    const startLine = Math.max(1, Math.trunc(parsedArgs.start_line ?? 1))
    const endLine = Math.min(totalLines, Math.trunc(parsedArgs.end_line ?? Math.min(totalLines, startLine + 249)))
    const content = startLine > totalLines ? "" : lines.slice(startLine - 1, endLine).join("\n")
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      repo: result.value.repo,
      path: result.value.file.path,
      sha: result.value.file.sha,
      totalLines,
      startLine,
      endLine: Math.max(startLine, endLine),
      content,
      note: result.value.file.note || undefined,
    })
  }

  if (toolName === "search_repo_code") {
    const repoName = parsedArgs.repo?.trim() ?? ""
    const query = parsedArgs.query?.trim() ?? ""
    if (!repoName || !query) return mcpErr(ctx.rpcID, -32602, "search_repo_code requires `repo` and `query`.")
    const limit = parseLimit(parsedArgs.limit, 30)
    const result = await runBraidEffect(
      ctx,
      Effect.gen(function* () {
        const resolved = yield* resolveTenantBraid(spaceID)
        const entry = resolved.repos.find((item) => item.repo.fullName === repoName || item.repo.name === repoName)
        if (!entry) return undefined
        const found = yield* entry.client.searchCode(entry.repo, query, limit)
        return { repo: entry.repo.fullName, ...found }
      }),
    )
    if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
    if (!result.value) return mcpErr(ctx.rpcID, -32004, `Repository "${repoName}" is not available in this space.`)
    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      repo: result.value.repo,
      sha: result.value.sha,
      query,
      hits: result.value.hits,
    })
  }

  // get_run_log
  const rawID = parsedArgs.run_id ?? parsedArgs.id
  const parsedID = decodeRunID(rawID?.trim())
  const rawWorkflow = parsedArgs.workflow?.trim() ?? ""
  if (Option.isNone(parsedID) || !rawWorkflow) {
    return mcpErr(ctx.rpcID, -32602, "get_run_log requires `run_id` and `workflow`.")
  }
  const offset = parsedArgs.offset !== undefined && parsedArgs.offset >= 0 ? Math.trunc(parsedArgs.offset) : 0

  const result = await runBraidEffect(
    ctx,
    Effect.gen(function* () {
      const resolved = yield* resolveTenantBraid(spaceID)
      const found = resolved.repos.length > 0 ? yield* resolved.run(parsedID.value) : undefined
      if (!found) return { kind: "no_run" as const }
      const match = found.run.workflows.find((item) => item.file === rawWorkflow || item.name === rawWorkflow)
      if (!match) {
        return {
          kind: "no_workflow" as const,
          available: found.run.workflows.map((item) => item.file),
        }
      }
      const log = yield* found.client.log(parsedID.value, match.file, offset)
      if (!log) return { kind: "no_log" as const, workflow: match.file }
      return { kind: "ok" as const, workflow: match.file, log }
    }),
  )
  if (!result.ok) return mcpErr(ctx.rpcID, -32000, result.message)
  if (result.value.kind === "no_run") {
    return mcpErr(ctx.rpcID, -32004, `Run "${parsedID.value}" not found.`)
  }
  if (result.value.kind === "no_workflow") {
    const available = result.value.available.join(", ") || "(none)"
    return mcpErr(
      ctx.rpcID,
      -32004,
      `Workflow "${rawWorkflow}" not found in run "${parsedID.value}". Available workflows: ${available}`,
    )
  }
  if (result.value.kind === "no_log") {
    return mcpErr(
      ctx.rpcID,
      -32004,
      `No log available yet for workflow "${result.value.workflow}" in run "${parsedID.value}".`,
    )
  }
  return mcpOk(ctx.rpcID, {
    space_id: spaceID,
    run_id: parsedID.value,
    workflow: result.value.workflow,
    offset,
    next: result.value.log.next,
    done: result.value.log.done,
    text: result.value.log.text,
  })
}
