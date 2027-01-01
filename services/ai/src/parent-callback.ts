import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect, Option, Schema, Stream } from "effect"
import type { Scope } from "effect"
import type { DurableObjectBinding } from "./adapters.js"
import { formatSideSessionsEvent } from "./envelopes.js"
import type { CoordinatorContext, ToolAdder } from "./plugin-context.js"

const ParentSendMessageInput = Schema.Struct({
  message: Schema.String.check(Schema.isNonEmpty()),
  visibility: Schema.Literals(["posted_to_shared_channel", "sent_to_shared_agent"]),
  live_status: Schema.optional(Schema.Literal("update")),
})

const ThreadWorkerMetadataSchema = Schema.Struct({
  bwfRole: Schema.Literal("thread"),
  bwfProjectID: Schema.String.check(Schema.isNonEmpty()),
  bwfThreadID: Schema.String.check(Schema.isNonEmpty()),
  bwfParentSessionID: Session.ID,
  bwfThreadBranch: Schema.optional(Schema.String),
})

const decodeThreadWorkerMeta = Schema.decodeUnknownOption(ThreadWorkerMetadataSchema)

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

export interface ParentCallbackDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
}

/**
 * Registers the Thread Worker `@parent` callback tool with its 3-lane reporting contract:
 * - Lane 1 (`visibility="posted_to_shared_channel"`, no `live_status`): owner-facing report that wakes the Coordinator.
 * - Lane 2 (`visibility="sent_to_shared_agent"`): 1-line Coordinator-only note that wakes the Coordinator.
 * - Lane 3 (`visibility="posted_to_shared_channel"`, `live_status="update"`): non-waking live checklist persisted to `TenantSocialDO`.
 *
 * Also returns a scoped event watcher that settles any stale `✱` steps on `session.execution.failed` or `session.execution.interrupted`.
 */
export function registerParentCallback(
  ctx: CoordinatorContext,
  editor: ToolAdder,
  deps: ParentCallbackDeps,
): Effect.Effect<void, never, Scope.Scope> {
  // Tracks threads that already woke @parent via Lane 1/2 during their current turn so automatic
  // `<side-sessions-event>` wakeups don't double-wake the Coordinator.
  const reportedThisTurn = new Set<string>()

  function postSocial(action: string, path: string, body: object) {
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
    name: "bwf_parent_send_message",
    description:
      "Send a report, Coordinator-only note, or non-waking live_status checklist back to this thread's @parent Coordinator.",
    input: ParentSendMessageInput,
    execute: (input: typeof ParentSendMessageInput.Type, callCtx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session
          .get({ sessionID: callCtx.sessionID })
          .pipe(Effect.mapError((cause) => toolError("bwf_parent_send_message", cause)))
        const parsed = decodeThreadWorkerMeta(session.metadata)
        if (Option.isNone(parsed)) {
          return yield* Effect.fail(
            new Tool.Error({
              message: "bwf_parent_send_message can only be called from a Project Thread session targeting @parent.",
            }),
          )
        }
        const meta = parsed.value

        // Lane 3: Live checklist update — persisted directly to TenantSocialDO; wakes nobody.
        if (input.visibility === "posted_to_shared_channel" && input.live_status === "update") {
          const content = yield* postSocial("bwf_parent_send_message", "thread/checklist", {
            projectID: meta.bwfProjectID,
            threadID: meta.bwfThreadID,
            sessionID: callCtx.sessionID,
            checklist: input.message,
          })
          return {
            content,
            metadata: {
              lane: "live_status",
              wokeParent: false,
              projectID: meta.bwfProjectID,
              threadID: meta.bwfThreadID,
            },
          }
        }

        // Lane 1 (owner-facing report) or Lane 2 (Coordinator-only note) — wakes @parent via synthetic delivery.
        const tag = input.visibility === "posted_to_shared_channel" ? "thread-report" : "thread-note"
        const envelope = [
          `<${tag} thread_id="${meta.bwfThreadID}" session_id="${callCtx.sessionID}" visibility="${input.visibility}">`,
          input.message,
          `</${tag}>`,
        ].join("\n")

        yield* ctx.session
          .synthetic({
            sessionID: meta.bwfParentSessionID,
            text: envelope,
          })
          .pipe(Effect.mapError((cause) => toolError("bwf_parent_send_message", cause)))
        reportedThisTurn.add(callCtx.sessionID)

        return {
          content:
            input.visibility === "posted_to_shared_channel"
              ? `Delivered owner report to @parent (${meta.bwfParentSessionID}).`
              : `Delivered Coordinator-only note to @parent (${meta.bwfParentSessionID}).`,
          metadata: {
            lane: input.visibility,
            wokeParent: true,
            parentSessionID: meta.bwfParentSessionID,
            threadID: meta.bwfThreadID,
          },
        }
      }),
  })

  return Effect.gen(function* () {
    if (!ctx.event?.subscribe) return
    const stream = ctx.event.subscribe({
      types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    })
    yield* stream.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const session = yield* ctx.session
            .get({ sessionID: event.data.sessionID })
            .pipe(Effect.catch(() => Effect.undefined))
          const parsed = decodeThreadWorkerMeta(session?.metadata)
          if (Option.isNone(parsed)) return
          const meta = parsed.value
          const alreadyReported = reportedThisTurn.delete(event.data.sessionID)

          if (deps.social && event.type !== "session.execution.succeeded") {
            const settleOutcome = event.type === "session.execution.failed" ? "failed" : "stopped"
            yield* postSocial("settle_checklist", "thread/checklist/settle", {
              projectID: meta.bwfProjectID,
              threadID: meta.bwfThreadID,
              outcome: settleOutcome,
            }).pipe(Effect.catch(() => Effect.void))
          }

          if (alreadyReported && event.type === "session.execution.succeeded") return

          const outcome =
            event.type === "session.execution.succeeded"
              ? ("succeeded" as const)
              : event.type === "session.execution.failed"
                ? ("failed" as const)
                : ("stopped" as const)
          const wakeup = formatSideSessionsEvent({
            threadID: meta.bwfThreadID,
            sessionID: event.data.sessionID,
            title: session?.title ?? meta.bwfThreadID,
            outcome,
            branch: meta.bwfThreadBranch,
          })
          yield* ctx.session
            .synthetic({
              sessionID: meta.bwfParentSessionID,
              text: wakeup,
            })
            .pipe(Effect.catch(() => Effect.void))
        }),
      ),
      Effect.catch(() => Effect.void),
      Effect.forkScoped,
    )
  })
}
