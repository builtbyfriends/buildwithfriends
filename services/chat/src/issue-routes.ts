import { IssueStore } from "./issue/store.js"
import { LinearStore } from "./linear/store.js"
import { Rbac } from "@bwf/core/policy/rbac"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Issue } from "@bwf/schema/issue"
import { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"

const decodeRole = Schema.decodeUnknownOption(Tenant.Role)
const decodeCreateIssue = Schema.decodeUnknownOption(Schema.fromJsonString(Issue.CreateInput))
const decodeUpdateIssue = Schema.decodeUnknownOption(Schema.fromJsonString(Issue.UpdateInput))
const decodeBatchUpdate = Schema.decodeUnknownOption(Schema.fromJsonString(Issue.BatchUpdateInput))

const decodeCreateLabel = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String.check(Schema.isNonEmpty()),
      color: Schema.optional(Schema.String),
      groupID: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)
const decodeUpdateLabel = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      color: Schema.optional(Schema.String),
      groupID: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)
const decodeCreateLabelGroup = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String.check(Schema.isNonEmpty()),
      exclusive: Schema.optional(Schema.Boolean),
    }),
  ),
)
const decodeCommentBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      body: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

// Internal DO schemas (accept human-friendly status/priority/label names for agents)
const InternalSaveIssueSchema = Schema.Struct({
  id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  expectedVersion: Schema.optional(Schema.Int),
  projectID: Schema.optional(Schema.NullOr(Schema.String)),
  keyPrefix: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  description: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  priority: Schema.optional(Schema.Union([Schema.Int, Schema.String.check(Schema.isNonEmpty())])),
  assigneeID: Schema.optional(Schema.NullOr(Schema.String)),
  labels: Schema.optional(Schema.Array(Schema.String)),
  addLabels: Schema.optional(Schema.Array(Schema.String)),
  removeLabels: Schema.optional(Schema.Array(Schema.String)),
  parentIssueID: Schema.optional(Schema.NullOr(Schema.String)),
  linkedThreadID: Schema.optional(Schema.NullOr(Schema.String)),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  prURL: Schema.optional(Schema.NullOr(Schema.String)),
  touchedScopes: Schema.optional(Schema.Array(Schema.String)),
  sortOrder: Schema.optional(Schema.String),
})
const decodeInternalSave = Schema.decodeUnknownOption(Schema.fromJsonString(InternalSaveIssueSchema))

const decodeInternalList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.optional(Schema.String),
      statuses: Schema.optional(Schema.Array(Schema.String)),
      priorities: Schema.optional(Schema.Array(Schema.Union([Schema.Int, Schema.String]))),
      assigneeID: Schema.optional(Schema.String),
      labels: Schema.optional(Schema.Array(Schema.String)),
      parentIssueID: Schema.optional(Schema.String),
      query: Schema.optional(Schema.String),
      includeCompleted: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Int),
    }),
  ),
)
const decodeInternalGet = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String.check(Schema.isNonEmpty()),
      includeComments: Schema.optional(Schema.Boolean),
      includeSubIssues: Schema.optional(Schema.Boolean),
    }),
  ),
)
const decodeInternalComment = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      issueID: Schema.String.check(Schema.isNonEmpty()),
      authorID: Schema.String.check(Schema.isNonEmpty()),
      authorRole: Schema.optional(Schema.Literals(["user", "agent"])),
      authorName: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      body: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeInternalDelete = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String.check(Schema.isNonEmpty()),
      expectedVersion: Schema.Int,
      mode: Schema.optional(Schema.Literals(["cancel", "archive"])),
    }),
  ),
)
const decodeInternalOverlaps = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      touchedScopes: Schema.Array(Schema.String),
      projectID: Schema.optional(Schema.String),
      excludeIssueID: Schema.optional(Schema.String),
    }),
  ),
)
const decodeInternalSyncPr = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      branch: Schema.String.check(Schema.isNonEmpty()),
      prURL: Schema.String.check(Schema.isNonEmpty()),
      prState: Schema.Literals(["open", "draft", "merged", "closed"]),
    }),
  ),
)
const decodeInternalUnassignProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  })
}

export interface IssueRouteHooks {
  readonly notifyIssuesChanged?: (syncSeq: number, issueID?: string, projectID?: string) => void
  readonly onIssueChanged?: (issue: Issue.Info) => Promise<void>
  readonly onIssueOpened?: (issueID: string) => void
  /** What the keys of new issues start with, whatever was asked for. */
  readonly keyPrefix?: string | undefined
}

function writeResultToResponse(
  res: IssueStore.IssueWriteResult,
  hooks: IssueRouteHooks,
  onSuccess?: (issue: Issue.Info) => Promise<void>,
): Promise<Response> {
  if (!res.ok) {
    if (res.status === 409) return Promise.resolve(json(409, res.conflict))
    return Promise.resolve(json(res.status, { message: res.message }))
  }
  hooks.notifyIssuesChanged?.(res.issue.syncSeq, res.issue.id, res.issue.projectID)
  return (async () => {
    await hooks.onIssueChanged?.(res.issue)
    await onSuccess?.(res.issue)
    return json(res.action === "created" ? 201 : 200, res.issue)
  })()
}

export async function handleIssueInternalRoute(
  sql: SocialEngine.SqlStorageAdapter,
  request: Request,
  pathname: string,
  hooks: IssueRouteHooks = {},
): Promise<Response | undefined> {
  if (request.method !== "POST") return undefined

  if (pathname === "/__bwf_internal__/projects/unassign") {
    const input = decodeInternalUnassignProject(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid unassign payload." })
    const res = IssueStore.unassignProjectIssues(sql, input.value.projectID)
    if (res.unassignedCount > 0) {
      hooks.notifyIssuesChanged?.(res.syncSeq, undefined, input.value.projectID)
    }
    return json(200, res)
  }

  if (!pathname.startsWith("/__bwf_internal__/issues/")) return undefined
  const raw = await request.text()

  if (pathname === "/__bwf_internal__/issues/list") {
    const input = decodeInternalList(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue list payload." })
    const v = input.value
    const statuses: Array<Issue.Status> = []
    if (v.statuses) {
      for (const s of v.statuses) {
        const norm = IssueStore.normalizeStatus(s)
        if (!norm) {
          return json(400, {
            message: `Unknown status "${s}". Valid statuses: queued, working, needs_you, blocked, done, canceled.`,
          })
        }
        statuses.push(norm)
      }
    }
    const priorities: Array<Issue.Priority> = []
    if (v.priorities) {
      for (const p of v.priorities) {
        const norm = IssueStore.normalizePriority(p)
        if (norm === undefined) {
          return json(400, {
            message: `Unknown priority "${p}". Valid priorities: 0..4 or none, urgent, high, medium, low.`,
          })
        }
        priorities.push(norm)
      }
    }
    let labelIDs: ReadonlyArray<string> | undefined
    if (v.labels && v.labels.length > 0) {
      const res = IssueStore.resolveLabelRefs(sql, v.labels)
      if (!res.ok) return json(400, { message: res.message })
      labelIDs = res.ids
    }
    const effectiveStatuses =
      statuses.length > 0
        ? statuses
        : v.includeCompleted
          ? undefined
          : (["queued", "working", "needs_you", "blocked"] as ReadonlyArray<Issue.Status>)
    const listed = IssueStore.listIssues(sql, {
      projectID: v.projectID,
      statuses: effectiveStatuses,
      priorities: priorities.length > 0 ? priorities : undefined,
      assigneeID: v.assigneeID,
      labelIDs,
      parentIssueID: v.parentIssueID,
      q: v.query,
      includeCanceled: v.includeCompleted ?? false,
      limit: Math.min(v.limit ?? 50, 200),
    })
    return json(200, {
      headSeq: listed.headSeq,
      totalCount: listed.totalCount,
      issues: listed.issues.map((i) => ({
        id: i.id,
        key: i.key,
        title: i.title,
        status: i.status,
        priority: i.priority,
        projectID: i.projectID,
        assigneeID: i.assigneeID,
        labelIDs: i.labelIDs,
        parentIssueID: i.parentIssueID,
        linkedThreadID: i.linkedThreadID,
        branch: i.branch,
        prURL: i.prURL,
        touchedScopes: i.touchedScopes,
        sortOrder: i.sortOrder,
        version: i.version,
        updatedAt: i.updatedAt,
      })),
    })
  }

  if (pathname === "/__bwf_internal__/issues/get") {
    const input = decodeInternalGet(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue get payload." })
    const detail = IssueStore.getIssueDetail(sql, input.value.id)
    if (!detail) return json(404, { message: `Issue "${input.value.id}" not found.` })
    hooks.onIssueOpened?.(detail.issue.id)
    return json(200, {
      issue: detail.issue,
      subIssues: input.value.includeSubIssues === false ? [] : detail.subIssues,
      comments: input.value.includeComments === false ? [] : detail.comments,
    })
  }

  if (pathname === "/__bwf_internal__/issues/save") {
    const input = decodeInternalSave(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue save payload." })
    const v = input.value

    let status: Issue.Status | undefined
    if (v.status !== undefined) {
      status = IssueStore.normalizeStatus(v.status)
      if (!status) {
        return json(400, {
          message: `Unknown status "${v.status}". Valid statuses: queued, working, needs_you, blocked, done, canceled.`,
        })
      }
    }
    let priority: Issue.Priority | undefined
    if (v.priority !== undefined) {
      priority = IssueStore.normalizePriority(v.priority)
      if (priority === undefined) {
        return json(400, {
          message: `Unknown priority "${v.priority}". Valid priorities: 0..4 or none, urgent, high, medium, low.`,
        })
      }
    }

    if (v.id) {
      const res = IssueStore.updateIssue(sql, v.id, {
        expectedVersion: v.expectedVersion,
        projectID: v.projectID,
        title: v.title,
        description: v.description,
        status,
        priority,
        assigneeID: v.assigneeID,
        labelIDs: v.labels,
        addLabelIDs: v.addLabels,
        removeLabelIDs: v.removeLabels,
        parentIssueID: v.parentIssueID,
        linkedThreadID: v.linkedThreadID,
        branch: v.branch,
        prURL: v.prURL,
        touchedScopes: v.touchedScopes,
        sortOrder: v.sortOrder,
      })
      return writeResultToResponse(res, hooks)
    }

    if (!v.title) return json(400, { message: "Creating a new issue requires `title`." })
    const res = IssueStore.createIssue(sql, {
      projectID: v.projectID,
      keyPrefix: hooks.keyPrefix ?? v.keyPrefix,
      title: v.title,
      description: v.description,
      status,
      priority,
      assigneeID: v.assigneeID,
      labelIDs: v.labels ?? v.addLabels,
      parentIssueID: v.parentIssueID,
      linkedThreadID: v.linkedThreadID,
      branch: v.branch,
      prURL: v.prURL,
      touchedScopes: v.touchedScopes,
      sortOrder: v.sortOrder,
    })
    return writeResultToResponse(res, hooks)
  }

  if (pathname === "/__bwf_internal__/issues/comment") {
    const input = decodeInternalComment(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue comment payload." })
    const res = IssueStore.createComment(sql, input.value.issueID, {
      authorID: input.value.authorID,
      authorRole: input.value.authorRole ?? "agent",
      authorName: input.value.authorName,
      body: input.value.body,
    })
    if (!res.ok) return json(res.status, { message: res.message })
    hooks.notifyIssuesChanged?.(res.syncSeq, res.issue.id, res.issue.projectID)
    return json(201, res.comment)
  }

  if (pathname === "/__bwf_internal__/issues/delete") {
    const input = decodeInternalDelete(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue delete payload." })
    const res = IssueStore.deleteIssue(sql, input.value.id, {
      mode: input.value.mode ?? "cancel",
      expectedVersion: input.value.expectedVersion,
    })
    if (!res.ok) {
      return res.status === 409 ? json(409, res.conflict) : json(res.status, { message: res.message })
    }
    hooks.notifyIssuesChanged?.(res.syncSeq, res.id, res.issue?.projectID)
    if (res.issue) await hooks.onIssueChanged?.(res.issue)
    return json(200, res)
  }

  if (pathname === "/__bwf_internal__/issues/overlaps") {
    const input = decodeInternalOverlaps(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue overlaps payload." })
    return json(200, IssueStore.findOverlappingIssues(sql, input.value))
  }

  if (pathname === "/__bwf_internal__/issues/sync-pr") {
    const input = decodeInternalSyncPr(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid issue PR sync payload." })
    const updated = IssueStore.syncIssuePullRequest(sql, input.value)
    if (updated) {
      hooks.notifyIssuesChanged?.(updated.syncSeq, updated.id, updated.projectID)
      await hooks.onIssueChanged?.(updated)
    }
    return json(200, updated ?? { synced: false })
  }

  return undefined
}

export async function handleIssuePublicRoute(
  sql: SocialEngine.SqlStorageAdapter,
  request: Request,
  url: URL,
  hooks: IssueRouteHooks = {},
): Promise<Response | undefined> {
  const pathname = url.pathname

  // GET /projects/stats — auto-derived Coordinator Project progress
  if (request.method === "GET" && pathname === "/projects/stats") {
    return json(200, { stats: IssueStore.getProjectIssueStats(sql), headSeq: IssueStore.getHeadSeq(sql) })
  }

  // Labels & Label Groups
  if (
    pathname === "/labels" ||
    pathname.startsWith("/labels/") ||
    pathname === "/label-groups" ||
    pathname.startsWith("/label-groups/")
  ) {
    if (request.method === "GET" && pathname === "/labels") {
      return json(200, {
        labels: IssueStore.listLabels(sql),
        labelGroups: IssueStore.listLabelGroups(sql),
        headSeq: IssueStore.getHeadSeq(sql),
      })
    }
    if (request.method === "GET" && pathname === "/label-groups") {
      return json(200, { labelGroups: IssueStore.listLabelGroups(sql), headSeq: IssueStore.getHeadSeq(sql) })
    }

    const roleOpt = decodeRole(request.headers.get("x-bwf-tenant-role"))
    if (Option.isNone(roleOpt) || !Rbac.allows(roleOpt.value, "channel.write")) {
      return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have permission to edit labels." })
    }

    if (request.method === "POST" && pathname === "/labels") {
      const input = decodeCreateLabel(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid label payload." })
      const res = IssueStore.createLabel(sql, input.value)
      if (!res.ok) return json(400, { message: res.message })
      hooks.notifyIssuesChanged?.(res.syncSeq)
      return json(201, res.label)
    }
    if (pathname.startsWith("/labels/")) {
      const labelID = decodeURIComponent(pathname.slice("/labels/".length))
      if (request.method === "PATCH") {
        const input = decodeUpdateLabel(await request.text())
        if (Option.isNone(input)) return json(400, { message: "Invalid label update payload." })
        const res = IssueStore.updateLabel(sql, labelID, input.value)
        if (!res.ok) return json(res.status, { message: res.message })
        hooks.notifyIssuesChanged?.(res.syncSeq)
        return json(200, res.label)
      }
      if (request.method === "DELETE") {
        const res = IssueStore.deleteLabel(sql, labelID)
        if (!res.deleted) return json(404, { message: "Label not found." })
        hooks.notifyIssuesChanged?.(res.syncSeq)
        return json(200, { deleted: true, id: labelID })
      }
    }
    if (request.method === "POST" && pathname === "/label-groups") {
      const input = decodeCreateLabelGroup(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid label group payload." })
      const res = IssueStore.createLabelGroup(sql, input.value)
      if (!res.ok) return json(400, { message: res.message })
      hooks.notifyIssuesChanged?.(res.syncSeq)
      return json(201, res.group)
    }
    if (request.method === "DELETE" && pathname.startsWith("/label-groups/")) {
      const groupID = decodeURIComponent(pathname.slice("/label-groups/".length))
      const res = IssueStore.deleteLabelGroup(sql, groupID)
      if (!res.deleted) return json(404, { message: "Label group not found." })
      hooks.notifyIssuesChanged?.(res.syncSeq)
      return json(200, { deleted: true, id: groupID })
    }
    return undefined
  }

  if (pathname !== "/issues" && !pathname.startsWith("/issues/")) return undefined

  // Read routes
  if (request.method === "GET" && pathname === "/issues") {
    const sp = url.searchParams
    const sinceRaw = sp.get("sinceSeq")
    const sinceSeq = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : undefined
    const limitRaw = sp.get("limit")
    const limit = limitRaw !== null ? Number.parseInt(limitRaw, 10) : undefined
    const statusParams = sp
      .getAll("status")
      .flatMap((s) => s.split(","))
      .filter(Boolean)
    const statuses = statusParams
      .map((s) => IssueStore.normalizeStatus(s))
      .filter((s): s is Issue.Status => s !== undefined)
    const priorityParams = sp
      .getAll("priority")
      .flatMap((p) => p.split(","))
      .filter(Boolean)
    const priorities = priorityParams
      .map((p) => IssueStore.normalizePriority(p))
      .filter((p): p is Issue.Priority => p !== undefined)
    const labelIDs = sp
      .getAll("labelID")
      .flatMap((l) => l.split(","))
      .filter(Boolean)

    return json(
      200,
      IssueStore.listIssues(sql, {
        projectID: sp.get("projectID") ?? undefined,
        statuses: statuses.length > 0 ? statuses : undefined,
        priorities: priorities.length > 0 ? priorities : undefined,
        assigneeID: sp.get("assigneeID") ?? undefined,
        labelIDs: labelIDs.length > 0 ? labelIDs : undefined,
        parentIssueID: sp.get("parentIssueID") ?? undefined,
        q: sp.get("q") ?? undefined,
        includeCanceled: sp.get("includeCanceled") === "1" || sp.get("includeCanceled") === "true",
        includeArchived: sp.get("includeArchived") === "1" || sp.get("includeArchived") === "true",
        sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
    )
  }

  const parts = pathname.slice("/issues/".length).split("/").filter(Boolean)
  if (request.method === "GET" && parts.length === 1) {
    const detail = IssueStore.getIssueDetail(sql, decodeURIComponent(parts[0]))
    if (!detail) return json(404, { message: "Issue not found." })
    hooks.onIssueOpened?.(detail.issue.id)
    return json(200, detail)
  }

  // Write routes require channel.write RBAC
  const roleOpt = decodeRole(request.headers.get("x-bwf-tenant-role"))
  if (Option.isNone(roleOpt) || !Rbac.allows(roleOpt.value, "channel.write")) {
    return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have permission to edit issues." })
  }

  if (request.method === "POST" && pathname === "/issues") {
    const input = decodeCreateIssue(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid issue create payload." })
    const keyPrefix = hooks.keyPrefix ?? input.value.keyPrefix
    return writeResultToResponse(IssueStore.createIssue(sql, { ...input.value, keyPrefix }), hooks)
  }

  if (request.method === "POST" && pathname === "/issues/batch") {
    const input = decodeBatchUpdate(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid issue batch payload." })
    const res = IssueStore.batchUpdateIssues(sql, input.value.items)
    if (!res.ok) {
      return res.status === 409 ? json(409, res.conflict) : json(res.status, { message: res.message })
    }
    hooks.notifyIssuesChanged?.(res.syncSeq)
    await Promise.allSettled(res.issues.map((issue) => hooks.onIssueChanged?.(issue)))
    return json(200, { issues: res.issues, syncSeq: res.syncSeq })
  }

  if (request.method === "POST" && pathname === "/issues/reset") {
    if (!Rbac.allows(roleOpt.value, "tenant.manage")) {
      return json(403, { _tag: "Bwf.ForbiddenError", message: "Only space owners and admins can reset issues." })
    }
    LinearStore.migrate(sql)
    if (LinearStore.connection(sql) !== undefined) {
      return json(409, { message: "Linear sync blocks resetting issue keys. Disconnect Linear first." })
    }
    const res = IssueStore.purgeArchivedAndResetKeys(sql, hooks.keyPrefix ?? "BWF")
    hooks.notifyIssuesChanged?.(res.syncSeq)
    return json(200, res)
  }

  if (parts.length === 1) {
    const idOrKey = decodeURIComponent(parts[0])
    if (request.method === "PATCH") {
      const input = decodeUpdateIssue(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid issue update payload." })
      return writeResultToResponse(IssueStore.updateIssue(sql, idOrKey, input.value), hooks)
    }
    if (request.method === "DELETE") {
      const modeRaw = url.searchParams.get("mode")
      const mode = modeRaw === "archive" || modeRaw === "delete" ? modeRaw : "cancel"
      const verRaw = url.searchParams.get("expectedVersion")
      const expectedVersion = verRaw !== null ? Number.parseInt(verRaw, 10) : undefined
      const res = IssueStore.deleteIssue(sql, idOrKey, {
        mode,
        expectedVersion: Number.isFinite(expectedVersion) ? expectedVersion : undefined,
      })
      if (!res.ok) {
        return res.status === 409 ? json(409, res.conflict) : json(res.status, { message: res.message })
      }
      hooks.notifyIssuesChanged?.(res.syncSeq, res.id, res.issue?.projectID)
      if (res.issue) await hooks.onIssueChanged?.(res.issue)
      return json(200, res)
    }
  }

  if (parts.length === 2 && parts[1] === "comments" && request.method === "POST") {
    const idOrKey = decodeURIComponent(parts[0])
    const input = decodeCommentBody(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid comment payload." })
    const authorID = request.headers.get("x-bwf-user-id")?.trim() || "unknown"
    const res = IssueStore.createComment(sql, idOrKey, { authorID, authorRole: "user", body: input.value.body })
    if (!res.ok) return json(res.status, { message: res.message })
    hooks.notifyIssuesChanged?.(res.syncSeq, res.issue.id, res.issue.projectID)
    return json(201, res.comment)
  }

  if (parts.length === 3 && parts[1] === "comments") {
    const issue = IssueStore.getIssue(sql, decodeURIComponent(parts[0]))
    if (!issue) return json(404, { message: "Issue not found." })
    const commentID = decodeURIComponent(parts[2])
    const actorUserID = request.headers.get("x-bwf-user-id")?.trim()
    if (!actorUserID) return json(401, { _tag: "Bwf.UnauthorizedError", message: "Missing actor user ID." })
    const canModerate = Rbac.allows(roleOpt.value, "tenant.manage")
    if (request.method === "PATCH") {
      const input = decodeCommentBody(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid comment update payload." })
      const res = IssueStore.updateComment(sql, commentID, {
        body: input.value.body,
        expectedIssueID: issue.id,
        actorUserID,
        canModerate,
      })
      if (!res.ok) return json(res.status, { message: res.message })
      hooks.notifyIssuesChanged?.(res.syncSeq, res.comment.issueID)
      return json(200, res.comment)
    }
    if (request.method === "DELETE") {
      const res = IssueStore.deleteComment(sql, commentID, {
        expectedIssueID: issue.id,
        actorUserID,
        canModerate,
      })
      if (res.forbidden) {
        return json(403, { _tag: "Bwf.ForbiddenError", message: "You do not have permission to delete this comment." })
      }
      if (!res.deleted) return json(404, { message: "Comment not found." })
      hooks.notifyIssuesChanged?.(res.syncSeq, res.issueID)
      return json(200, { deleted: true, id: commentID })
    }
  }

  return undefined
}
