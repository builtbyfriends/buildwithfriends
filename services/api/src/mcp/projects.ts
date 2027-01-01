import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import { Slug } from "@bwf/schema/schema"
import { Effect, Option, Schema } from "effect"
import { announceInventoryChanged, mcpErr, mcpOk, requireSpaceScope } from "./context.js"
import type { McpArgs, McpContext } from "./context.js"

const decodeSlug = Schema.decodeUnknownOption(Slug)
const decodeProjectStatus = Schema.decodeUnknownOption(Project.Status)
const decodeRepoName = Schema.decodeUnknownOption(GitHub.RepositoryName)

function formatProject(project: Project.Info, includeInstructions: boolean) {
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    status: project.status ?? "in_progress",
    summary: project.summary ?? null,
    repo: project.repo ?? null,
    coordinatorSessionID: project.coordinatorSessionID ?? null,
    ...(includeInstructions ? { instructions: project.instructions ?? null } : null),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  }
}

async function findProjectByRef(
  ctx: McpContext,
  spaceID: Parameters<McpContext["store"]["listProjects"]>[0],
  rawRef: unknown,
): Promise<
  { readonly ok: true; readonly project: Project.Info } | { readonly ok: false; readonly response: Response }
> {
  const ref = typeof rawRef === "string" ? rawRef.trim() : ""
  if (!ref) {
    return { ok: false, response: mcpErr(ctx.rpcID, -32602, "A project ID (prj_*) or slug is required.") }
  }
  const projects = await Effect.runPromise(ctx.store.listProjects(spaceID))
  const match = projects.find((p) => p.id === ref || p.slug.toLowerCase() === ref.toLowerCase())
  if (!match) {
    const available = projects.map((p) => p.slug).join(", ") || "(none)"
    return {
      ok: false,
      response: mcpErr(ctx.rpcID, -32004, `Project "${ref}" not found. Available projects: ${available}`),
    }
  }
  return { ok: true, project: match }
}

export async function handleProjectTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
): Promise<Response | undefined> {
  if (
    toolName !== "list_projects" &&
    toolName !== "get_project" &&
    toolName !== "create_project" &&
    toolName !== "update_project" &&
    toolName !== "delete_project"
  ) {
    return undefined
  }

  const permission = toolName === "list_projects" || toolName === "get_project" ? "tenant.read" : "channel.write"
  const spaceResult = await requireSpaceScope(ctx, toolName, args.target_space_id ?? args.space_id, permission)
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID

  if (toolName === "list_projects") {
    const projects = await Effect.runPromise(ctx.store.listProjects(spaceID))
    const statusFilter = Array.isArray(args.status)
      ? new Set(args.status.filter((s): s is string => typeof s === "string").map((s) => s.trim().toLowerCase()))
      : undefined
    const queryFilter =
      typeof args.query === "string" && args.query.trim().length > 0 ? args.query.trim().toLowerCase() : undefined

    const filtered = projects.filter((project) => {
      const effectiveStatus = (project.status ?? "in_progress").toLowerCase()
      if (statusFilter && statusFilter.size > 0 && !statusFilter.has(effectiveStatus)) return false
      if (!queryFilter) return true
      const haystack = `${project.name} ${project.slug} ${project.summary ?? ""}`.toLowerCase()
      return haystack.includes(queryFilter)
    })

    return mcpOk(ctx.rpcID, {
      space_id: spaceID,
      count: filtered.length,
      projects: filtered.map((project) => formatProject(project, false)),
    })
  }

  if (toolName === "get_project") {
    const found = await findProjectByRef(ctx, spaceID, args.project ?? args.id ?? args.slug)
    if (!found.ok) return found.response
    return mcpOk(ctx.rpcID, { project: formatProject(found.project, true) })
  }

  if (toolName === "create_project") {
    const name = typeof args.name === "string" ? args.name.trim() : ""
    const slugOpt = decodeSlug(typeof args.slug === "string" ? args.slug.trim() : args.slug)
    if (!name || Option.isNone(slugOpt)) {
      return mcpErr(ctx.rpcID, -32602, "create_project requires non-empty `name` and valid lowercase `slug`.")
    }
    const statusOpt = args.status === undefined ? Option.none() : decodeProjectStatus(args.status)
    if (args.status !== undefined && Option.isNone(statusOpt)) {
      return mcpErr(
        ctx.rpcID,
        -32602,
        "Invalid status. Valid values: planned, in_progress, paused, completed, canceled.",
      )
    }
    const repoOpt = args.repo === undefined ? Option.none() : decodeRepoName(args.repo)
    if (args.repo !== undefined && Option.isNone(repoOpt)) {
      return mcpErr(ctx.rpcID, -32602, "Invalid repo. Expected GitHub owner/name format.")
    }

    const createdResult = await Effect.runPromise(
      ctx.store
        .createProject({
          id: Project.ID.create(),
          tenantID: spaceID,
          slug: slugOpt.value,
          name,
          status: Option.getOrUndefined(statusOpt),
          summary: typeof args.summary === "string" ? args.summary : undefined,
          instructions: typeof args.instructions === "string" ? args.instructions : undefined,
          repo: Option.getOrUndefined(repoOpt),
          now: ctx.now,
        })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, message: error.message }),
            onSuccess: (project) => ({ ok: true as const, project }),
          }),
        ),
    )
    if (!createdResult.ok) {
      return mcpErr(ctx.rpcID, -32009, createdResult.message)
    }

    await announceInventoryChanged(ctx, spaceID)
    return mcpOk(ctx.rpcID, { project: formatProject(createdResult.project, true) })
  }

  if (toolName === "update_project") {
    const found = await findProjectByRef(ctx, spaceID, args.project ?? args.id ?? args.slug)
    if (!found.ok) return found.response

    const statusOpt = args.status === undefined ? Option.none() : decodeProjectStatus(args.status)
    if (args.status !== undefined && Option.isNone(statusOpt)) {
      return mcpErr(
        ctx.rpcID,
        -32602,
        "Invalid status. Valid values: planned, in_progress, paused, completed, canceled.",
      )
    }
    let repo: GitHub.RepositoryName | null | undefined = undefined
    if (args.repo === null) {
      repo = null
    } else if (args.repo !== undefined) {
      const repoOpt = decodeRepoName(args.repo)
      if (Option.isNone(repoOpt)) {
        return mcpErr(ctx.rpcID, -32602, "Invalid repo. Expected GitHub owner/name format or null.")
      }
      repo = repoOpt.value
    }

    const name = typeof args.name === "string" ? args.name.trim() : undefined
    if (args.name !== undefined && !name) {
      return mcpErr(ctx.rpcID, -32602, "Project name cannot be empty.")
    }

    const updatedResult = await Effect.runPromise(
      ctx.store
        .updateProject({
          tenantID: spaceID,
          projectID: found.project.id,
          name,
          status: Option.getOrUndefined(statusOpt),
          summary: args.summary === null ? null : typeof args.summary === "string" ? args.summary : undefined,
          instructions:
            args.instructions === null ? null : typeof args.instructions === "string" ? args.instructions : undefined,
          repo,
          now: ctx.now,
        })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, message: error.message }),
            onSuccess: (project) => ({ ok: true as const, project }),
          }),
        ),
    )
    if (!updatedResult.ok) {
      return mcpErr(ctx.rpcID, -32004, updatedResult.message)
    }

    await announceInventoryChanged(ctx, spaceID)
    return mcpOk(ctx.rpcID, { project: formatProject(updatedResult.project, true) })
  }

  // delete_project
  const found = await findProjectByRef(ctx, spaceID, args.project ?? args.id ?? args.slug)
  if (!found.ok) return found.response

  const removed = await Effect.runPromise(ctx.store.deleteProject(spaceID, found.project.id))
  if (removed) {
    await ctx.targets
      .forwardSocial(
        spaceID,
        new Request("https://social.internal/__bwf_internal__/projects/unassign", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bwf-tenant-id": spaceID,
          },
          body: JSON.stringify({ projectID: found.project.id }),
        }),
      )
      .catch(() => undefined)
    await announceInventoryChanged(ctx, spaceID)
  }

  return mcpOk(ctx.rpcID, {
    removed,
    project: {
      id: found.project.id,
      slug: found.project.slug,
      name: found.project.name,
    },
  })
}
