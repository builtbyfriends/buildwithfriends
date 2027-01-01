import { AttentionMemory } from "@bwf/core/attention/memory"
import { IssueStore } from "./issue/store.js"
import { LinearDocuments } from "./linear/documents.js"
import { Rbac } from "@bwf/core/policy/rbac"
import { ProjectStore } from "@bwf/core/project/store"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Attention } from "@bwf/schema/attention"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"

const decodeRole = Schema.decodeUnknownOption(Tenant.Role)
const decodePublicMemoryTeach = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.TeachMemoryInput))

const CardStatusSchema = Schema.Literals(["needs_you", "working", "queued", "done", "blocked"])
const MemoryTypeSchema = Schema.Literals(["user", "feedback", "project", "reference"])

const decodeProjectOnly = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ projectID: Schema.String.check(Schema.isNonEmpty()) })),
)
const decodeMemoryRead = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      path: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeMemoryUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      path: Schema.String.check(Schema.isNonEmpty()),
      content: Schema.String,
      memoryType: Schema.optional(MemoryTypeSchema),
      expectedVersion: Schema.Number,
      updatedBy: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeChecklist = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      threadID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Schema.String.check(Schema.isNonEmpty()),
      checklist: Schema.String,
    }),
  ),
)
const decodeChecklistSettle = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      threadID: Schema.String.check(Schema.isNonEmpty()),
      outcome: Schema.Literals(["failed", "stopped"]),
    }),
  ),
)
const DecisionOptionSchema = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String.check(Schema.isNonEmpty()),
  description: Schema.optional(Schema.String),
})
const decodeDecisionCreate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Schema.String.check(Schema.isNonEmpty()),
      threadID: Schema.optional(Schema.String),
      question: Schema.String.check(Schema.isNonEmpty()),
      options: Schema.Array(DecisionOptionSchema),
      expiresAt: Schema.optional(Schema.Number),
    }),
  ),
)
const decodeDecisionClose = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      decisionID: Schema.String.check(Schema.isNonEmpty()),
      resolution: Schema.optional(Schema.String),
    }),
  ),
)
const decodeDecisionAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    // One of the options, or the person's own words.
    Schema.Union([
      Schema.Struct({ optionID: Schema.String.check(Schema.isNonEmpty()) }),
      Schema.Struct({ text: Schema.String.check(Schema.isNonEmpty()) }),
    ]),
  ),
)

const decodeCardStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String.check(Schema.isNonEmpty()),
      status: Schema.optional(CardStatusSchema),
      title: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      description: Schema.optional(Schema.String),
      rank: Schema.optional(Schema.String),
      assigneeID: Schema.optional(Schema.NullOr(Schema.String)),
      mergeFields: Schema.optional(Schema.Boolean),
      expectedVersion: Schema.Int,
    }),
  ),
)
const decodePublicCardUpsert = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      keyPrefix: Schema.optional(Schema.String),
      title: Schema.String.check(Schema.isNonEmpty()),
      description: Schema.optional(Schema.String),
      status: Schema.optional(CardStatusSchema),
      assigneeID: Schema.optional(Schema.NullOr(Schema.String)),
      linkedThreadID: Schema.optional(Schema.NullOr(Schema.String)),
      branch: Schema.optional(Schema.NullOr(Schema.String)),
      prURL: Schema.optional(Schema.NullOr(Schema.String)),
      touchedScopes: Schema.optional(Schema.Array(Schema.String)),
      parentCardID: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)
const decodePublicMemoryUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String.check(Schema.isNonEmpty()),
      content: Schema.String,
      memoryType: Schema.optional(MemoryTypeSchema),
      expectedVersion: Schema.Number,
    }),
  ),
)
const decodePublicThreadSteer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      note: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodePublicProjectSteer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      text: Schema.optional(Schema.String),
      note: Schema.optional(Schema.String),
      sessionID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      session_id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      thread_id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
    }),
  ),
)
const decodePublicThreadSideQuery = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      question: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

const decodeRoomPost = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Schema.String.check(Schema.isNonEmpty()),
      message: Schema.String.check(Schema.isNonEmpty()),
      kind: Schema.optional(Schema.Literals(["message", "status"])),
      threadID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
    }),
  ),
)
const decodeRoomUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      messageID: Schema.String.check(Schema.isNonEmpty()),
      message: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeRoomReact = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Schema.String.check(Schema.isNonEmpty()),
      messageID: Schema.String.check(Schema.isNonEmpty()),
      emoji: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeRoomStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Schema.String.check(Schema.isNonEmpty()),
      status: Schema.Literals(["active", "waiting_on_user", "blocked", "completed", "snoozed"]),
      summary: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeThreadStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      threadID: Schema.String.check(Schema.isNonEmpty()),
      title: Schema.String.check(Schema.isNonEmpty()),
      status: Schema.Literals(["active", "waiting_on_user", "blocked", "completed", "snoozed"]),
      summary: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

const ONLY_IN_LINEAR = "Files in linear/ are copies of what the team wrote in Linear, and change only there."

function json<T>(status: number, body: T): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export type ProjectChangedResource = "cards" | "memory" | "documents" | "checklists" | "decisions" | "room"

export interface SessionWakeInput {
  readonly sessionID: string
  readonly reason: "mention" | "message-edited" | "decision"
  readonly userID: string
  readonly messageID: string
  readonly sentAt: string
  readonly body: string
  readonly attachments?: ReadonlyArray<string>
}

export interface ProjectThreadSideQueryResult {
  readonly sessionID: string
  readonly text: string
  readonly tokens: { readonly input: number; readonly output: number }
}

export interface ProjectRouteHooks {
  readonly armAlarm?: () => Promise<void>
  readonly wakeSession?: (input: SessionWakeInput) => Promise<void>
  readonly notifyProjectChanged?: (projectID: string, resource: ProjectChangedResource) => void
  readonly steerProjectThread?: (input: {
    readonly projectID: string
    readonly sessionID: string
    readonly note: string
    readonly authorUserID: string
  }) => Promise<boolean>
  readonly stopProjectThread?: (input: { readonly projectID: string; readonly sessionID: string }) => Promise<boolean>
  readonly sideQueryProjectThread?: (input: {
    readonly projectID: string
    readonly sessionID: string
    readonly question: string
    readonly from: string
  }) => Promise<ProjectThreadSideQueryResult | undefined>
  readonly listProjectThreads?: (
    projectID: string,
    sync: boolean,
  ) => Promise<ReadonlyArray<ProjectStore.ProjectThreadSummary> | "unavailable">
  readonly onDecisionChanged?: (decision: ProjectStore.ProjectDecision) => Promise<void>
  readonly onBoardCardChanged?: (card: ProjectStore.BoardCard) => Promise<void>
  readonly onThreadChecklistChanged?: (
    checklist: ProjectStore.ThreadChecklist,
    status?: ProjectStore.RoomStatusKind,
  ) => Promise<void>
  readonly onRoomStatusChanged?: (status: ProjectStore.RoomStatus) => Promise<void>
  readonly onThreadStatusChanged?: (input: {
    readonly projectID: string
    readonly threadID: string
    readonly title: string
    readonly status: ProjectStore.RoomStatusKind
    readonly summary: string
  }) => Promise<void>
}

function projectSnapshot(
  sql: SocialEngine.SqlStorageAdapter,
  projectID: string,
  threads: ProjectStore.ProjectThreadSummary[],
) {
  const encoder = new TextEncoder()
  const status = ProjectStore.getRoomStatus(sql, projectID) ?? null
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (text: string) => controller.enqueue(encoder.encode(text))
      enqueue(`{"projectID":${JSON.stringify(projectID)},"status":${JSON.stringify(status)}`)
      const lists: ReadonlyArray<readonly [string, Iterable<unknown>]> = [
        ["threads", threads],
        ["issues", IssueStore.listIssues(sql, { projectID }).issues],
        ["memory", ProjectStore.memoryFiles(sql, projectID)],
        ["decisions", ProjectStore.decisions(sql, projectID)],
        ["documents", LinearDocuments.list(sql, projectID)],
      ]
      for (const [name, items] of lists) {
        enqueue(`,"${name}":[`)
        let separator = ""
        for (const item of items) {
          enqueue(separator + JSON.stringify(item))
          separator = ","
        }
        enqueue("]")
      }
      enqueue("}")
      controller.close()
    },
  })
  return new Response(stream, {
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  })
}

/**
 * Handles internal Project Board, Memory (CAS), Thread Checklist, Decision Cards, and Hearth Room calls
 * from `TenantOpenCodeDO` over the `SOCIAL_TENANT` Durable Object binding.
 */
export async function handleProjectInternalRoute(
  sql: SocialEngine.SqlStorageAdapter,
  request: Request,
  pathname: string,
  hooks: ProjectRouteHooks = {},
): Promise<Response | undefined> {
  if (request.method !== "POST" || !pathname.startsWith("/__bwf_internal__/")) return undefined

  const raw = await request.text()

  if (pathname === "/__bwf_internal__/memory/list") {
    const input = decodeProjectOnly(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid memory list payload." })
    return json(200, [
      ...ProjectStore.listMemoryFiles(sql, input.value.projectID),
      ...LinearDocuments.list(sql, input.value.projectID).map((document) => ({ ...document, source: "Linear" })),
    ])
  }

  if (pathname === "/__bwf_internal__/memory/read") {
    const input = decodeMemoryRead(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid memory read payload." })
    const file = ProjectStore.readMemory(sql, input.value.projectID, input.value.path)
    if (file) return json(200, file)
    const document = LinearDocuments.list(sql, input.value.projectID).find((item) => item.path === input.value.path)
    if (!document) return json(404, { message: "Memory file not found." })
    const content = LinearDocuments.read(sql, input.value.projectID, document.id)
    return json(200, { ...document, source: "Linear", readOnly: true, content })
  }

  if (pathname === "/__bwf_internal__/memory/update") {
    const input = decodeMemoryUpdate(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid memory update payload." })
    if (input.value.path.startsWith(LinearDocuments.FOLDER)) return json(400, { message: ONLY_IN_LINEAR })
    const result = ProjectStore.updateMemory(sql, input.value)
    if (!result.ok) return json(409, { conflict: true, current: result.current ?? null })
    hooks.notifyProjectChanged?.(input.value.projectID, "memory")
    return json(200, result.file)
  }

  if (pathname === "/__bwf_internal__/thread/checklist") {
    const input = decodeChecklist(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid checklist payload." })
    const checklist = ProjectStore.upsertThreadChecklist(sql, input.value)
    hooks.notifyProjectChanged?.(input.value.projectID, "checklists")
    await hooks.onThreadChecklistChanged?.(checklist)
    return json(200, checklist)
  }

  if (pathname === "/__bwf_internal__/thread/checklist/settle") {
    const input = decodeChecklistSettle(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid checklist settle payload." })
    const settled = ProjectStore.settleStaleThreadChecklist(sql, input.value)
    if (settled) {
      hooks.notifyProjectChanged?.(input.value.projectID, "checklists")
      await hooks.onThreadChecklistChanged?.(settled, input.value.outcome === "failed" ? "blocked" : "completed")
    }
    return json(200, settled ?? { settled: false })
  }

  if (pathname === "/__bwf_internal__/thread/status") {
    const input = decodeThreadStatus(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid thread status payload." })
    hooks.notifyProjectChanged?.(input.value.projectID, "checklists")
    await hooks.onThreadStatusChanged?.(input.value)
    return json(200, { ok: true, ...input.value })
  }

  if (pathname === "/__bwf_internal__/decision/create") {
    const input = decodeDecisionCreate(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid decision create payload." })
    const decision = ProjectStore.createDecision(sql, input.value)
    if (decision.expiresAt !== undefined && hooks.armAlarm) {
      await hooks.armAlarm()
    }
    hooks.notifyProjectChanged?.(input.value.projectID, "decisions")
    await hooks.onDecisionChanged?.(decision)
    return json(200, decision)
  }

  if (pathname === "/__bwf_internal__/decision/close") {
    const input = decodeDecisionClose(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid decision close payload." })
    const closed = ProjectStore.closeDecision(sql, input.value)
    if (!closed) return json(404, { message: "Decision not found." })
    if (hooks.armAlarm) await hooks.armAlarm()
    hooks.notifyProjectChanged?.(input.value.projectID, "decisions")
    await hooks.onDecisionChanged?.(closed)
    return json(200, closed)
  }

  if (pathname === "/__bwf_internal__/decision/list") {
    const input = decodeProjectOnly(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid decision list payload." })
    return json(200, ProjectStore.listDecisions(sql, input.value.projectID))
  }

  if (pathname === "/__bwf_internal__/room/post" || pathname === "/__bwf_internal__/room/reply") {
    const input = decodeRoomPost(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid room post payload." })
    const posted = ProjectStore.postRoomMessage(sql, input.value)
    hooks.notifyProjectChanged?.(input.value.projectID, "room")
    return json(200, posted)
  }

  if (pathname === "/__bwf_internal__/room/update") {
    const input = decodeRoomUpdate(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid room update payload." })
    const updated = ProjectStore.updateRoomMessage(sql, input.value)
    if (!updated) return json(404, { message: "Room message not found." })
    hooks.notifyProjectChanged?.(input.value.projectID, "room")
    return json(200, updated)
  }

  if (pathname === "/__bwf_internal__/room/react" || pathname === "/__bwf_internal__/room/unreact") {
    const input = decodeRoomReact(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid room reaction payload." })
    const updated = ProjectStore.reactRoomMessage(sql, {
      projectID: input.value.projectID,
      messageID: input.value.messageID,
      emoji: input.value.emoji,
      actorID: input.value.sessionID,
      remove: pathname.endsWith("/unreact"),
    })
    if (!updated) return json(404, { message: "Room message not found." })
    hooks.notifyProjectChanged?.(input.value.projectID, "room")
    return json(200, updated)
  }

  if (pathname === "/__bwf_internal__/room/status") {
    const input = decodeRoomStatus(raw)
    if (Option.isNone(input)) return json(400, { message: "Invalid room status payload." })
    const status = ProjectStore.setRoomStatus(sql, input.value)
    hooks.notifyProjectChanged?.(input.value.projectID, "room")
    await hooks.onRoomStatusChanged?.(status)
    return json(200, status)
  }

  return undefined
}

interface CardPatchInput {
  projectID: string
  id: string
  expectedVersion: number
  status?: ProjectStore.CardStatus
  title?: string
  description?: string
  rank?: string
  assigneeID?: string | null
}

/**
 * Handles member-facing Project Board, Memory (CAS), Decisions, and Thread Checklist routes forwarded
 * from `services/api` under `/t/:tenantID/social/projects/:projectID/...`.
 */
export async function handleProjectPublicRoute(
  sql: SocialEngine.SqlStorageAdapter,
  request: Request,
  pathname: string,
  hooks: ProjectRouteHooks = {},
): Promise<Response | undefined> {
  if (!pathname.startsWith("/projects/")) return undefined
  const parts = pathname.slice("/projects/".length).split("/")
  const projectID = parts[0]
  const resource = parts[1]
  if (!projectID || !resource) return undefined

  if (parts.length === 2) {
    if (request.method === "GET" && resource === "cards") {
      return json(200, ProjectStore.listCards(sql, projectID))
    }
    if (request.method === "GET" && resource === "memory") {
      return json(200, ProjectStore.listMemoryFiles(sql, projectID))
    }
    if (request.method === "GET" && resource === "checklists") {
      return json(200, ProjectStore.listThreadChecklists(sql, projectID))
    }
    if (request.method === "GET" && (resource === "threads" || resource === "sync")) {
      if (resource === "sync" && request.headers.get("x-bwf-sync") !== "1") return new Response(null, { status: 404 })
      const liveThreads = hooks.listProjectThreads ? await hooks.listProjectThreads(projectID, resource === "sync") : []
      if (liveThreads === "unavailable") return new Response(null, { status: 503 })
      // Read all Social-owned resources in one synchronous turn after the remote read.
      const merged = [...liveThreads]
      const indices = new Map<string, number[]>()
      liveThreads.forEach((thread, index) => {
        const matches = indices.get(thread.threadID)
        if (matches) return matches.push(index)
        indices.set(thread.threadID, [index])
      })
      for (const cl of ProjectStore.threadChecklists(sql, projectID)) {
        const matches = indices.get(cl.threadID)
        if (matches) {
          for (const index of matches) {
            const thread = merged[index]
            merged[index] = { ...thread, checklist: cl.checklist, updatedAt: Math.max(thread.updatedAt, cl.updatedAt) }
          }
          continue
        }
        const firstLine = cl.checklist.split("\n", 1)[0]?.trim() || cl.threadID
        merged.push({
          threadID: cl.threadID,
          sessionID: cl.sessionID,
          title: firstLine,
          mode: "coding",
          checklist: cl.checklist,
          updatedAt: cl.updatedAt,
        })
      }
      merged.sort((a, b) => b.updatedAt - a.updatedAt)
      if (resource === "sync") return projectSnapshot(sql, projectID, merged)
      return json(200, merged)
    }
    if (request.method === "GET" && resource === "documents") {
      return json(200, LinearDocuments.list(sql, projectID))
    }
    if (request.method === "GET" && resource === "decisions") {
      return json(200, ProjectStore.listDecisions(sql, projectID))
    }
    if (request.method === "GET" && resource === "room") {
      return json(200, {
        messages: ProjectStore.listRoomMessages(sql, projectID),
        status: ProjectStore.getRoomStatus(sql, projectID) ?? null,
      })
    }
  }

  if (parts.length === 3 && resource === "documents" && parts[2] && request.method === "GET") {
    const content = LinearDocuments.read(sql, projectID, parts[2])
    if (content === undefined) {
      return json(
        404,
        new BwfError.NotFoundError({ resource: "document", id: parts[2], message: "Document not found." }),
      )
    }
    return json(200, { id: parts[2], content })
  }

  const roleOpt = decodeRole(request.headers.get("x-bwf-tenant-role"))
  if (Option.isNone(roleOpt) || !Rbac.allows(roleOpt.value, "channel.write")) {
    return json(403, new BwfError.ForbiddenError({ message: "You do not have permission to edit this project." }))
  }

  if (
    parts.length === 3 &&
    resource === "cards" &&
    (parts[2] === "status" || parts[2] === "patch") &&
    request.method === "POST"
  ) {
    if (request.headers.get("x-bwf-sync") !== "1") return new Response(null, { status: 404 })
    const input = decodeCardStatus(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid card status change." })
    const allowFieldMerge = parts[2] === "patch" || input.value.mergeFields === true
    if (!allowFieldMerge) {
      const current = ProjectStore.getCard(sql, projectID, input.value.id)
      if (!current || current.id !== input.value.id || current.version !== input.value.expectedVersion) {
        return json(409, { conflict: true, current: current ?? null })
      }
    }
    // Merge disjoint card fields atomically in one synchronous Social turn; only true
    // same-field collisions against a stale expectedVersion return 409 for quarantine.
    const patch: CardPatchInput = {
      projectID,
      id: input.value.id,
      expectedVersion: input.value.expectedVersion,
    }
    if (input.value.status !== undefined) patch.status = input.value.status
    if (input.value.title !== undefined) patch.title = input.value.title
    if (input.value.description !== undefined) patch.description = input.value.description
    if (input.value.rank !== undefined) patch.rank = input.value.rank
    if (input.value.assigneeID !== undefined) patch.assigneeID = input.value.assigneeID
    const patched = ProjectStore.patchCardFields(sql, patch)
    if (!patched.ok) {
      if (patched.conflictField) {
        return json(409, {
          conflict: true,
          field: patched.conflictField,
          current: patched.current ?? null,
        })
      }
      return json(409, {
        conflict: true,
        current: patched.current ?? null,
      })
    }
    hooks.notifyProjectChanged?.(projectID, "cards")
    return json(200, patched.card)
  }

  if (parts.length === 2 && resource === "steer" && request.method === "POST") {
    if (!Rbac.allows(roleOpt.value, "agent.prompt")) {
      return json(403, new BwfError.ForbiddenError({ message: "You do not have permission to steer project agents." }))
    }
    const input = decodePublicProjectSteer(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid project steer payload." })
    const steerText = (input.value.text ?? input.value.note ?? "").trim()
    if (!steerText) return json(400, { message: "Missing steer text." })
    const userID = request.headers.get("x-bwf-user-id") ?? "member"
    const requestedSessionID = input.value.sessionID ?? input.value.session_id ?? input.value.thread_id
    let forwardedSessionID: string | undefined
    if (requestedSessionID && hooks.steerProjectThread) {
      const ok = await hooks.steerProjectThread({
        projectID,
        sessionID: requestedSessionID,
        note: steerText,
        authorUserID: userID,
      })
      if (ok) forwardedSessionID = requestedSessionID
    }
    hooks.notifyProjectChanged?.(projectID, "checklists")
    const body = {
      ok: true,
      steered: true,
      projectID,
      text: steerText,
    }
    if (forwardedSessionID) return json(200, { ...body, sessionID: forwardedSessionID })
    return json(200, body)
  }

  if (parts.length === 4 && resource === "decisions" && parts[3] === "answer" && request.method === "POST") {
    const decisionID = parts[2]
    if (!decisionID) return json(400, { message: "Missing decision ID." })
    const input = decodeDecisionAnswer(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid decision answer payload." })
    const userID = request.headers.get("x-bwf-user-id") ?? "member"
    const userName = decodeURIComponent(request.headers.get("x-bwf-user-name") ?? "Member")
    const result = ProjectStore.answerDecision(sql, {
      projectID,
      decisionID,
      ...input.value,
      userID,
      userName,
    })
    if (!result.ok) return json(409, { message: result.reason })
    if (hooks.armAlarm) await hooks.armAlarm()
    hooks.notifyProjectChanged?.(projectID, "decisions")
    await hooks.onDecisionChanged?.(result.decision)
    if (hooks.wakeSession) {
      const sentAt = new Date(result.decision.resolvedAt ?? Date.now()).toISOString()
      // The answer is saved by now, so a bot that can't be woken must not make it look refused.
      const wake = hooks.wakeSession({
        sessionID: result.decision.sessionID,
        reason: "decision",
        userID,
        messageID: result.decision.id,
        sentAt,
        body: `Decision "${result.decision.question}" answered by ${userName}: ${result.decision.resolution ?? result.decision.selectedOptionID}`,
      })
      await wake.catch((cause: unknown) => console.error("[projects] could not wake the bot after an answer", cause))
    }
    return json(200, result.decision)
  }

  if (parts.length === 4 && resource === "threads" && request.method === "POST") {
    if (!Rbac.allows(roleOpt.value, "agent.prompt")) {
      return json(403, new BwfError.ForbiddenError({ message: "You do not have permission to control threads." }))
    }
    const sessionID = parts[2]
    const action = parts[3]
    if (!sessionID) return json(400, { message: "Missing thread session ID." })
    const userID = request.headers.get("x-bwf-user-id") ?? "member"

    if (action === "steer") {
      const input = decodePublicThreadSteer(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid thread steer payload." })
      if (!hooks.steerProjectThread) {
        return json(501, new BwfError.ServiceUnavailableError({ message: "Project thread control is not enabled." }))
      }
      const ok = await hooks.steerProjectThread({
        projectID,
        sessionID,
        note: input.value.note,
        authorUserID: userID,
      })
      if (!ok) {
        return json(
          404,
          new BwfError.NotFoundError({
            resource: "thread",
            id: sessionID,
            message: "Thread not found in this project.",
          }),
        )
      }
      return json(200, { ok: true, sessionID })
    }

    if (action === "stop") {
      if (!hooks.stopProjectThread) {
        return json(501, new BwfError.ServiceUnavailableError({ message: "Project thread control is not enabled." }))
      }
      const ok = await hooks.stopProjectThread({ projectID, sessionID })
      if (!ok) {
        return json(
          404,
          new BwfError.NotFoundError({
            resource: "thread",
            id: sessionID,
            message: "Thread not found in this project.",
          }),
        )
      }
      return json(200, { ok: true, sessionID })
    }

    if (action === "side-query") {
      const input = decodePublicThreadSideQuery(await request.text())
      if (Option.isNone(input)) return json(400, { message: "Invalid thread side-query payload." })
      if (!hooks.sideQueryProjectThread) {
        return json(501, new BwfError.ServiceUnavailableError({ message: "Project thread control is not enabled." }))
      }
      const result = await hooks.sideQueryProjectThread({
        projectID,
        sessionID,
        question: input.value.question,
        from: userID,
      })
      if (!result) {
        return json(
          404,
          new BwfError.NotFoundError({
            resource: "thread",
            id: sessionID,
            message: "Thread not found in this project.",
          }),
        )
      }
      return json(200, result)
    }

    return undefined
  }

  if (parts.length === 3 && resource === "memory" && parts[2] === "teach" && request.method === "POST") {
    const parsed = decodePublicMemoryTeach(await request.text())
    if (Option.isNone(parsed)) {
      return json(400, new BwfError.InvalidRequestError({ message: "Invalid teach memory payload." }))
    }
    const input = parsed.value
    const resolved = AttentionMemory.resolveTeachRule(input)
    if (!resolved.ok) {
      return json(400, new BwfError.InvalidRequestError({ message: resolved.message }))
    }
    const ruleLine = resolved.ruleLine
    const delta = resolved.delta
    if (input.remember === false) {
      const body = {
        ok: true,
        saved: false,
        remembered: false,
        trigger: input.trigger,
        rule: ruleLine,
        rule_line: ruleLine,
        file: null,
      }
      if (delta) return json(200, { ...body, delta })
      return json(200, body)
    }
    const path = input.path ?? AttentionMemory.DEFAULT_FEEDBACK_FILE_PATH
    const existing = ProjectStore.readMemory(sql, projectID, path)
    const explicitExpected = input.expectedVersion ?? input.expected_version
    const expectedVersion = explicitExpected ?? existing?.version ?? 0
    const merged = AttentionMemory.mergeStandingRuleMarkdown({
      existingContent: existing?.content,
      ruleLine,
      heading: "# Standing Preference Rules",
    })
    const updatedBy = request.headers.get("x-bwf-user-id") ?? "member"
    const result = ProjectStore.updateMemory(sql, {
      projectID,
      path,
      content: merged.content,
      memoryType: "feedback",
      expectedVersion,
      updatedBy,
    })
    if (!result.ok) {
      return json(409, { conflict: true, current: result.current ?? null })
    }
    hooks.notifyProjectChanged?.(projectID, "memory")
    const body = {
      ok: true,
      saved: true,
      remembered: true,
      trigger: input.trigger,
      rule: ruleLine,
      rule_line: ruleLine,
      version: result.file.version,
      path: result.file.path,
      file: result.file,
    }
    if (delta) return json(200, { ...body, delta })
    return json(200, body)
  }

  if (parts.length !== 2) return undefined

  if (request.method === "POST" && resource === "cards") {
    const input = decodePublicCardUpsert(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid card payload." })
    const card = ProjectStore.upsertCard(sql, { ...input.value, projectID })
    hooks.notifyProjectChanged?.(projectID, "cards")
    await hooks.onBoardCardChanged?.(card)
    return json(200, card)
  }

  if (request.method === "PUT" && resource === "memory") {
    const input = decodePublicMemoryUpdate(await request.text())
    if (Option.isNone(input)) return json(400, { message: "Invalid memory payload." })
    if (input.value.path.startsWith(LinearDocuments.FOLDER)) return json(400, { message: ONLY_IN_LINEAR })
    const updatedBy = request.headers.get("x-bwf-user-id") ?? "member"
    const result = ProjectStore.updateMemory(sql, { ...input.value, projectID, updatedBy })
    if (!result.ok) return json(409, { conflict: true, current: result.current ?? null })
    hooks.notifyProjectChanged?.(projectID, "memory")
    return json(200, result.file)
  }

  return undefined
}
