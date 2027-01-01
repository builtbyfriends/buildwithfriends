import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import type { Session } from "@opencode/schema/session"
import { Effect, Option, Schema } from "effect"
import type { DurableObjectBinding } from "./adapters.js"
import type { CoordinatorContext, ToolAdder } from "./plugin-context.js"

const SessionProjectSchema = Schema.Struct({
  bwfProjectID: Schema.String.check(Schema.isNonEmpty()),
})
const decodeSessionProject = Schema.decodeUnknownOption(SessionProjectSchema)

const IssueStatusInputSchema = Schema.Union([
  Schema.Literals(["queued", "working", "needs_you", "blocked", "done", "canceled"]),
  Schema.String.check(Schema.isNonEmpty()),
])

const IssuePriorityInputSchema = Schema.Union([
  Schema.Literals([0, 1, 2, 3, 4]),
  Schema.Literals(["none", "urgent", "high", "medium", "low"]),
])

const ListIssuesInput = Schema.Struct({
  project: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  status: Schema.optional(Schema.Array(IssueStatusInputSchema)),
  assignee: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  priority: Schema.optional(Schema.Array(IssuePriorityInputSchema)),
  labels: Schema.optional(Schema.Array(Schema.String.check(Schema.isNonEmpty()))),
  parentIssueID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  query: Schema.optional(Schema.String),
  includeCompleted: Schema.optional(Schema.Boolean),
  limit: Schema.optional(Schema.Int),
})

const GetIssueInput = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  includeComments: Schema.optional(Schema.Boolean),
  includeSubIssues: Schema.optional(Schema.Boolean),
})

const SaveIssueInput = Schema.Struct({
  id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  expectedVersion: Schema.optional(Schema.Int),
  title: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  description: Schema.optional(Schema.String),
  status: Schema.optional(IssueStatusInputSchema),
  priority: Schema.optional(IssuePriorityInputSchema),
  project: Schema.optional(Schema.NullOr(Schema.String)),
  keyPrefix: Schema.optional(Schema.String),
  assignee: Schema.optional(Schema.NullOr(Schema.String)),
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

const CommentIssueInput = Schema.Struct({
  issueID: Schema.String.check(Schema.isNonEmpty()),
  body: Schema.String.check(Schema.isNonEmpty()),
})

const DeleteIssueInput = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  expectedVersion: Schema.Int,
  mode: Schema.optional(Schema.Literals(["cancel", "archive"])),
})

const CheckIssueOverlapsInput = Schema.Struct({
  touchedScopes: Schema.Array(Schema.String),
  project: Schema.optional(Schema.String),
  excludeIssueID: Schema.optional(Schema.String),
})

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

export interface IssueToolDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
}

/**
 * Registers space-wide Issue management tools (`bwf_issue_*`) backed by `TenantSocialDO`.
 * Modeled on Linear's consolidated MCP upsert + human-key resolution + CAS retry semantics.
 */
export function registerIssueTools(ctx: CoordinatorContext, editor: ToolAdder, deps: IssueToolDeps): void {
  function optionalSessionProjectID(sessionID: Session.ID) {
    if (!ctx.session?.get) return Effect.succeed<string | undefined>(undefined)
    return ctx.session.get({ sessionID }).pipe(
      Effect.map((session) => {
        const parsed = decodeSessionProject(session.metadata)
        return Option.isSome(parsed) ? parsed.value.bwfProjectID : undefined
      }),
      Effect.catch(() => Effect.undefined),
    )
  }

  /** The model that wrote this message. A session names its own only when someone picked it. */
  function modelOfMessage(sessionID: Session.ID, messageID: string) {
    if (!ctx.session?.context) return Effect.succeed<string | undefined>(undefined)
    return ctx.session.context({ sessionID }).pipe(
      Effect.map((messages) => {
        const message = messages.find((item) => item.id === messageID)
        return message?.type === "assistant" ? message.model.id : undefined
      }),
      Effect.catch(() => Effect.undefined),
    )
  }

  function callSocial(action: string, path: string, body: object) {
    return Effect.gen(function* () {
      if (!deps.social) {
        return yield* Effect.fail(new Tool.Error({ message: "SOCIAL_TENANT binding is not configured." }))
      }
      const stub = deps.social.get(deps.social.idFromName(deps.tenantID.toLowerCase()))
      const response = yield* Effect.tryPromise({
        try: () =>
          stub.fetch(
            new Request(`https://social.internal/__bwf_internal__/${path}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-bwf-tenant-id": deps.tenantID,
              },
              body: JSON.stringify(body),
            }),
          ),
        catch: (cause) => toolError(action, cause),
      })
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => toolError(action, cause),
      })
      if (!response.ok) {
        return yield* Effect.fail(new Tool.Error({ message: `${action} (${response.status}): ${text}` }))
      }
      return text
    })
  }

  editor.add({
    name: "bwf_issue_list",
    description:
      "List issues across the space or scoped to a project. Defaults to current project when in a project session, or pass project='all' / project='none'. Supports status, priority (0..4 or name), assignee, labels, parentIssueID, and query filters.",
    input: ListIssuesInput,
    execute: Tool.idempotent((input: typeof ListIssuesInput.Type, callCtx) =>
      Effect.gen(function* () {
        const sessionProjectID = yield* optionalSessionProjectID(callCtx.sessionID)
        const resolvedProject =
          input.project === undefined || input.project === "current" ? (sessionProjectID ?? "all") : input.project
        const resolvedAssignee = input.assignee === "me" ? callCtx.agent : input.assignee
        const content = yield* callSocial("bwf_issue_list", "issues/list", {
          projectID: resolvedProject,
          statuses: input.status,
          priorities: input.priority,
          assigneeID: resolvedAssignee,
          labels: input.labels,
          parentIssueID: input.parentIssueID,
          query: input.query,
          includeCompleted: input.includeCompleted,
          limit: input.limit,
        })
        return { content, metadata: { project: resolvedProject } }
      }),
    ),
  })

  editor.add({
    name: "bwf_issue_get",
    description:
      "Get complete details for one issue by UUID or human key (e.g. 'DSK-41'), including markdown description, current CAS version, sub-issues, and comments.",
    input: GetIssueInput,
    execute: Tool.idempotent((input: typeof GetIssueInput.Type) =>
      Effect.gen(function* () {
        const content = yield* callSocial("bwf_issue_get", "issues/get", {
          id: input.id,
          includeComments: input.includeComments,
          includeSubIssues: input.includeSubIssues,
        })
        return { content, metadata: { id: input.id } }
      }),
    ),
  })

  editor.add({
    name: "bwf_issue_save",
    description:
      "Create a new issue (omit `id`, provide `title`) or partially update an existing issue (pass `id` or key like 'DSK-41' and `expectedVersion`). Accepts human-friendly status names, priority 0..4 or names, and label names. On 409 CAS conflict, inspect `latest` and retry with `latest.version`.",
    input: SaveIssueInput,
    execute: (input: typeof SaveIssueInput.Type, callCtx) =>
      Effect.gen(function* () {
        const sessionProjectID = yield* optionalSessionProjectID(callCtx.sessionID)
        const projectID =
          input.project !== undefined ? input.project : input.id === undefined ? (sessionProjectID ?? null) : undefined
        const assigneeID = input.assignee === "me" ? callCtx.agent : input.assignee
        const content = yield* callSocial("bwf_issue_save", "issues/save", {
          id: input.id,
          expectedVersion: input.expectedVersion,
          projectID,
          keyPrefix: input.keyPrefix,
          title: input.title,
          description: input.description,
          status: input.status,
          priority: input.priority,
          assigneeID,
          labels: input.labels,
          addLabels: input.addLabels,
          removeLabels: input.removeLabels,
          parentIssueID: input.parentIssueID,
          linkedThreadID: input.linkedThreadID,
          branch: input.branch,
          prURL: input.prURL,
          touchedScopes: input.touchedScopes,
          sortOrder: input.sortOrder,
        })
        return { content, metadata: { id: input.id ?? "created", projectID } }
      }),
  })

  editor.add({
    name: "bwf_issue_comment",
    description: "Post a concise markdown progress or review comment on an issue (by UUID or human key like 'DSK-41').",
    input: CommentIssueInput,
    execute: (input: typeof CommentIssueInput.Type, callCtx) =>
      Effect.gen(function* () {
        const content = yield* callSocial("bwf_issue_comment", "issues/comment", {
          issueID: input.issueID,
          authorID: callCtx.agent,
          authorRole: "agent",
          authorName: yield* modelOfMessage(callCtx.sessionID, callCtx.messageID),
          body: input.body,
        })
        return { content, metadata: { issueID: input.issueID } }
      }),
  })

  editor.add({
    name: "bwf_issue_delete",
    description:
      "Cancel (default) or archive an issue using compare-and-swap `expectedVersion`. Non-destructive; hard deletion is reserved for humans.",
    input: DeleteIssueInput,
    execute: (input: typeof DeleteIssueInput.Type) =>
      Effect.gen(function* () {
        const content = yield* callSocial("bwf_issue_delete", "issues/delete", {
          id: input.id,
          expectedVersion: input.expectedVersion,
          mode: input.mode ?? "cancel",
        })
        return { content, metadata: { id: input.id, mode: input.mode ?? "cancel" } }
      }),
  })

  editor.add({
    name: "bwf_issue_check_overlaps",
    description:
      "Check active issues for overlapping `touchedScopes` before starting a parallel coding thread to prevent merge conflicts.",
    input: CheckIssueOverlapsInput,
    execute: Tool.idempotent((input: typeof CheckIssueOverlapsInput.Type, callCtx) =>
      Effect.gen(function* () {
        const sessionProjectID = yield* optionalSessionProjectID(callCtx.sessionID)
        const projectID = input.project ?? sessionProjectID
        const content = yield* callSocial("bwf_issue_check_overlaps", "issues/overlaps", {
          touchedScopes: input.touchedScopes,
          projectID,
          excludeIssueID: input.excludeIssueID,
        })
        return { content, metadata: { projectID: projectID ?? "all" } }
      }),
    ),
  })
}
