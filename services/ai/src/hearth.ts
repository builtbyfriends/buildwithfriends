import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import type { Session } from "@opencode/schema/session"
import { Effect, Option, Schema } from "effect"
import type { Scope } from "effect"
import type { DurableObjectBinding } from "./adapters.js"
import type { CoordinatorContext, ToolAdder } from "./plugin-context.js"

const SessionProjectSchema = Schema.Struct({
  bwfProjectID: Schema.String.check(Schema.isNonEmpty()),
})
const decodeSessionProject = Schema.decodeUnknownOption(SessionProjectSchema)

const CoordinatorRoomMetaSchema = Schema.Struct({
  bwfRole: Schema.optional(Schema.String),
  bwfRoomOnly: Schema.optional(Schema.Boolean),
})
const decodeCoordinatorRoomMeta = Schema.decodeUnknownOption(CoordinatorRoomMetaSchema)

export const HEARTH_STOP_HOOK_ERROR =
  "ERROR: Plain text does NOT reach the user. Use a room tool (bwf_room_post_message, bwf_room_reply, bwf_room_update_message, bwf_room_react) to communicate."

export const MAX_STOP_HOOK_RETRIES = 2

const PostMessageInput = Schema.Struct({
  message: Schema.String.check(Schema.isNonEmpty()),
  kind: Schema.optional(Schema.Literals(["message", "status"])),
})

const ReplyInput = Schema.Struct({
  threadID: Schema.String.check(Schema.isNonEmpty()),
  message: Schema.String.check(Schema.isNonEmpty()),
})

const UpdateMessageInput = Schema.Struct({
  messageID: Schema.String.check(Schema.isNonEmpty()),
  message: Schema.String.check(Schema.isNonEmpty()),
})

const ReactInput = Schema.Struct({
  messageID: Schema.String.check(Schema.isNonEmpty()),
  emoji: Schema.String.check(Schema.isNonEmpty()),
})

const UpdateStatusInput = Schema.Struct({
  status: Schema.Literals(["active", "waiting_on_user", "blocked", "completed", "snoozed"]),
  summary: Schema.String.check(Schema.isNonEmpty()),
})

const NoReplyNeededInput = Schema.Struct({
  reason: Schema.optional(Schema.String),
})

export interface HearthToolDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
  readonly coordinatorAgentID: string
}

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

/**
 * Registers the Coordinator's mutable room tools over the `SOCIAL_TENANT`
 * Durable Object binding, plus the native `experimental.idle` plain-text suppression stop hook.
 */
export function registerHearthRoom(
  ctx: CoordinatorContext,
  editor: ToolAdder,
  deps: HearthToolDeps,
): Effect.Effect<void, never, Scope.Scope> {
  const roomToolCalled = new Set<string>()
  const retryCounts = new Map<string, number>()

  function resolveProjectID(sessionID: Session.ID, action: string) {
    return Effect.gen(function* () {
      if (!ctx.session?.get) return yield* Effect.fail(new Tool.Error({ message: `${action} requires session.get.` }))
      const session = yield* ctx.session.get({ sessionID }).pipe(Effect.mapError((cause) => toolError(action, cause)))
      const parsed = decodeSessionProject(session?.metadata)
      if (Option.isNone(parsed)) {
        return yield* Effect.fail(new Tool.Error({ message: `${action} requires a project-scoped session.` }))
      }
      return parsed.value.bwfProjectID
    })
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
            new Request(`https://social.internal/__bwf_internal__/room/${path}`, {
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
      if (!response.ok) {
        return yield* Effect.fail(new Tool.Error({ message: `${action} failed (${response.status}).` }))
      }
      return yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => toolError(action, cause),
      })
    })
  }

  editor.add({
    name: "bwf_room_post_message",
    description: "Post a new message or mutable status checklist into the shared project chat.",
    input: PostMessageInput,
    execute: (input: typeof PostMessageInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_post_message")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_post_message", "post", {
          projectID,
          sessionID: callCtx.sessionID,
          message: input.message,
          kind: input.kind ?? "message",
        })
        return { content: text || "Posted message.", metadata: { kind: input.kind ?? "message" } }
      }),
  })

  editor.add({
    name: "bwf_room_reply",
    description: "Reply inside a thread in the shared project chat.",
    input: ReplyInput,
    execute: (input: typeof ReplyInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_reply")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_reply", "reply", {
          projectID,
          sessionID: callCtx.sessionID,
          threadID: input.threadID,
          message: input.message,
        })
        return { content: text || "Posted reply.", metadata: { threadID: input.threadID } }
      }),
  })

  editor.add({
    name: "bwf_room_update_message",
    description: "Edit a previously posted message or checklist in place (full replacement).",
    input: UpdateMessageInput,
    execute: (input: typeof UpdateMessageInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_update_message")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_update_message", "update", {
          projectID,
          sessionID: callCtx.sessionID,
          messageID: input.messageID,
          message: input.message,
        })
        return { content: text || "Updated message.", metadata: { messageID: input.messageID } }
      }),
  })

  editor.add({
    name: "bwf_room_react",
    description: "Add an emoji reaction to a project chat message (also valid as a quiet acknowledgment).",
    input: ReactInput,
    execute: (input: typeof ReactInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_react")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_react", "react", {
          projectID,
          sessionID: callCtx.sessionID,
          messageID: input.messageID,
          emoji: input.emoji,
        })
        return { content: text || `Reacted with ${input.emoji}.`, metadata: { emoji: input.emoji } }
      }),
  })

  editor.add({
    name: "bwf_room_unreact",
    description: "Remove an emoji reaction from a project chat message.",
    input: ReactInput,
    execute: (input: typeof ReactInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_unreact")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_unreact", "unreact", {
          projectID,
          sessionID: callCtx.sessionID,
          messageID: input.messageID,
          emoji: input.emoji,
        })
        return { content: text || `Removed reaction ${input.emoji}.`, metadata: { emoji: input.emoji } }
      }),
  })

  editor.add({
    name: "bwf_room_update_status",
    description: "Update the Coordinator's visible room status indicator.",
    input: UpdateStatusInput,
    execute: (input: typeof UpdateStatusInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_room_update_status")
        roomToolCalled.add(callCtx.sessionID)
        const text = yield* callSocial("bwf_room_update_status", "status", {
          projectID,
          sessionID: callCtx.sessionID,
          status: input.status,
          summary: input.summary,
        })
        return { content: text || `Status updated to ${input.status}.`, metadata: { status: input.status } }
      }),
  })

  editor.add({
    name: "bwf_room_no_reply_needed",
    description:
      "Explicitly close a turn with no user-facing reply (satisfies Hearth's room reply gate for silent/background turns).",
    input: NoReplyNeededInput,
    execute: (input: typeof NoReplyNeededInput.Type, callCtx) =>
      Effect.sync(() => {
        roomToolCalled.add(callCtx.sessionID)
        return {
          content: input.reason ? `No reply needed (${input.reason}).` : "No reply needed.",
          metadata: { silent: true },
        }
      }),
  })

  return Effect.gen(function* () {
    if (!ctx.session?.hook) return
    yield* ctx.session.hook("experimental.idle", (idle) =>
      Effect.gen(function* () {
        const session = yield* ctx.session.get({ sessionID: idle.sessionID }).pipe(Effect.catch(() => Effect.undefined))
        const meta = decodeCoordinatorRoomMeta(session?.metadata)
        // Only suppress plain text when this Coordinator session renders exclusively via room tools.
        if (Option.isNone(meta) || meta.value.bwfRole !== deps.coordinatorAgentID || meta.value.bwfRoomOnly !== true)
          return

        if (roomToolCalled.delete(idle.sessionID)) {
          retryCounts.delete(idle.sessionID)
          return
        }

        const attempts = retryCounts.get(idle.sessionID) ?? 0
        if (attempts >= MAX_STOP_HOOK_RETRIES) {
          retryCounts.delete(idle.sessionID)
          return
        }
        retryCounts.set(idle.sessionID, attempts + 1)
        yield* ctx.session
          .synthetic({
            sessionID: idle.sessionID,
            text: HEARTH_STOP_HOOK_ERROR,
          })
          .pipe(Effect.catch(() => Effect.void))
      }),
    )
  })
}
