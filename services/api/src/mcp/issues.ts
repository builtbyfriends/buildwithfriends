import { Effect } from "effect"
import { asRecord, mcpErr, mcpOk, requireSpaceScope } from "./context.js"
import type { McpArgs, McpContext } from "./context.js"

export async function handleIssueTool(ctx: McpContext, toolName: string, args: McpArgs): Promise<Response | undefined> {
  if (
    toolName !== "save_issue" &&
    toolName !== "list_issues" &&
    toolName !== "get_issue" &&
    toolName !== "comment_issue" &&
    toolName !== "delete_issue"
  ) {
    return undefined
  }

  const permission = toolName === "list_issues" || toolName === "get_issue" ? "tenant.read" : "channel.write"
  const spaceResult = await requireSpaceScope(ctx, toolName, args.target_space_id ?? args.space_id, permission)
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID

  const resolveProjectRef = async (
    raw: unknown,
  ): Promise<{ readonly projectID?: string | null; readonly keyPrefix?: string; readonly error?: string }> => {
    if (raw === undefined) return {}
    if (raw === null || raw === "none") return { projectID: null }
    if (typeof raw !== "string" || !raw.trim()) return {}
    const trimmed = raw.trim()
    if (trimmed === "all") return { projectID: "all" }
    const projects = await Effect.runPromise(ctx.store.listProjects(spaceID))
    const match = projects.find((p) => p.id === trimmed || p.slug.toLowerCase() === trimmed.toLowerCase())
    if (!match) {
      const available = projects.map((p) => p.slug).join(", ") || "(none)"
      return { error: `Unknown project "${trimmed}". Available projects: ${available}` }
    }
    return { projectID: match.id, keyPrefix: match.slug }
  }

  const callIssueInternal = async (path: string, body: McpArgs) => {
    const res = await ctx.targets.forwardSocial(
      spaceID,
      new Request(`https://social.internal/__bwf_internal__/issues/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bwf-tenant-id": spaceID,
        },
        body: JSON.stringify(body),
      }),
    )
    const fallback = { message: `HTTP ${res.status}` }
    const parsed = asRecord(await res.json().catch(() => fallback)) ?? fallback
    if (!res.ok) {
      const msg = typeof parsed.message === "string" ? parsed.message : `Issue request failed (${res.status}).`
      return mcpErr(ctx.rpcID, res.status === 409 ? -32009 : -32000, msg, parsed)
    }
    return mcpOk(ctx.rpcID, parsed)
  }

  if (toolName === "save_issue") {
    const resolved = await resolveProjectRef(args.project)
    if (resolved.error) return mcpErr(ctx.rpcID, -32602, resolved.error)
    return callIssueInternal("save", {
      id: typeof args.id === "string" ? args.id : undefined,
      expectedVersion: typeof args.expectedVersion === "number" ? args.expectedVersion : undefined,
      projectID: resolved.projectID,
      keyPrefix: resolved.keyPrefix,
      title: typeof args.title === "string" ? args.title : undefined,
      description: typeof args.description === "string" ? args.description : undefined,
      status: typeof args.status === "string" ? args.status : undefined,
      priority: typeof args.priority === "number" || typeof args.priority === "string" ? args.priority : undefined,
      assigneeID:
        args.assignee === null
          ? null
          : typeof args.assignee === "string"
            ? args.assignee === "me"
              ? ctx.tokenRecord.userID
              : args.assignee
            : undefined,
      labels: Array.isArray(args.labels) ? args.labels : undefined,
      addLabels: Array.isArray(args.addLabels) ? args.addLabels : undefined,
      removeLabels: Array.isArray(args.removeLabels) ? args.removeLabels : undefined,
      parentIssueID:
        args.parentIssueID === null ? null : typeof args.parentIssueID === "string" ? args.parentIssueID : undefined,
      branch: args.branch === null ? null : typeof args.branch === "string" ? args.branch : undefined,
      prURL: args.prURL === null ? null : typeof args.prURL === "string" ? args.prURL : undefined,
      touchedScopes: Array.isArray(args.touchedScopes) ? args.touchedScopes : undefined,
    })
  }

  if (toolName === "list_issues") {
    const resolved = await resolveProjectRef(args.project)
    if (resolved.error) return mcpErr(ctx.rpcID, -32602, resolved.error)
    return callIssueInternal("list", {
      projectID: resolved.projectID === null ? "none" : resolved.projectID,
      statuses: Array.isArray(args.status) ? args.status : undefined,
      priorities: Array.isArray(args.priority) ? args.priority : undefined,
      assigneeID:
        typeof args.assignee === "string"
          ? args.assignee === "me"
            ? ctx.tokenRecord.userID
            : args.assignee
          : undefined,
      labels: Array.isArray(args.labels) ? args.labels : undefined,
      parentIssueID: typeof args.parentIssueID === "string" ? args.parentIssueID : undefined,
      query: typeof args.query === "string" ? args.query : undefined,
      includeCompleted: typeof args.includeCompleted === "boolean" ? args.includeCompleted : undefined,
      limit: typeof args.limit === "number" ? args.limit : undefined,
    })
  }

  if (toolName === "get_issue") {
    if (typeof args.id !== "string" || !args.id.trim()) {
      return mcpErr(ctx.rpcID, -32602, "get_issue requires `id` (UUID or key).")
    }
    return callIssueInternal("get", {
      id: args.id,
      includeComments: typeof args.includeComments === "boolean" ? args.includeComments : undefined,
      includeSubIssues: typeof args.includeSubIssues === "boolean" ? args.includeSubIssues : undefined,
    })
  }

  if (toolName === "comment_issue") {
    if (
      typeof args.issueID !== "string" ||
      !args.issueID.trim() ||
      typeof args.body !== "string" ||
      !args.body.trim()
    ) {
      return mcpErr(ctx.rpcID, -32602, "comment_issue requires `issueID` and `body`.")
    }
    return callIssueInternal("comment", {
      issueID: args.issueID,
      authorID: ctx.tokenRecord.userID,
      authorRole: "agent",
      body: args.body,
    })
  }

  // delete_issue
  if (typeof args.id !== "string" || !args.id.trim() || typeof args.expectedVersion !== "number") {
    return mcpErr(ctx.rpcID, -32602, "delete_issue requires `id` and `expectedVersion`.")
  }
  if (args.mode !== undefined && args.mode !== "cancel" && args.mode !== "archive") {
    return mcpErr(ctx.rpcID, -32602, "Invalid mode. Valid values: cancel, archive.")
  }
  return callIssueInternal("delete", {
    id: args.id,
    expectedVersion: args.expectedVersion,
    mode: args.mode === "archive" ? "archive" : "cancel",
  })
}
