import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import type { Session } from "@opencode/schema/session"
import { Effect, Option, Schema } from "effect"
import type { DurableObjectBinding } from "./adapters.js"
import type { CoordinatorContext, ToolAdder } from "./plugin-context.js"

const MemoryTypeSchema = Schema.Literals(["user", "feedback", "project", "reference"])

const SessionProjectSchema = Schema.Struct({
  bwfProjectID: Schema.String.check(Schema.isNonEmpty()),
})
const decodeSessionProject = Schema.decodeUnknownOption(SessionProjectSchema)

const ListMemoryInput = Schema.Struct({})

const ReadMemoryInput = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
})

const UpdateMemoryInput = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty()),
  content: Schema.String,
  memoryType: Schema.optional(MemoryTypeSchema),
  expectedVersion: Schema.Number,
})

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

export interface MemoryToolDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
}

/**
 * Registers Project Memory CAS (`bwf_memory_*`) tools backed by `TenantSocialDO` SQLite.
 */
export function registerMemoryTools(ctx: CoordinatorContext, editor: ToolAdder, deps: MemoryToolDeps): void {
  function resolveProjectID(sessionID: Session.ID, action: string) {
    return Effect.gen(function* () {
      if (!ctx.session?.get) return yield* Effect.fail(new Tool.Error({ message: `${action} requires session.get.` }))
      const session = yield* ctx.session.get({ sessionID }).pipe(Effect.mapError((cause) => toolError(action, cause)))
      const parsed = decodeSessionProject(session.metadata)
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
    name: "bwf_memory_list",
    description:
      "List MEMORY.md and topic memory files stored for this project, and what the team wrote about it in Linear: the project description and updates, documents (paths in linear/, without their content), and links.",
    input: ListMemoryInput,
    execute: Tool.idempotent((_input: typeof ListMemoryInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_memory_list")
        const content = yield* callSocial("bwf_memory_list", "memory/list", { projectID })
        return { content, metadata: { projectID } }
      }),
    ),
  })

  editor.add({
    name: "bwf_memory_read",
    description:
      "Read MEMORY.md, a topic memory file (returns content and current version for CAS updates), or a read-only document from Linear by its linear/ path.",
    input: ReadMemoryInput,
    execute: Tool.idempotent((input: typeof ReadMemoryInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_memory_read")
        const content = yield* callSocial("bwf_memory_read", "memory/read", { projectID, path: input.path })
        return { content, metadata: { projectID, path: input.path } }
      }),
    ),
  })

  editor.add({
    name: "bwf_memory_update",
    description:
      "Update MEMORY.md or a topic memory file using compare-and-swap (expectedVersion=0 for new files; fails with 409 conflict if someone else wrote first).",
    input: UpdateMemoryInput,
    execute: (input: typeof UpdateMemoryInput.Type, callCtx) =>
      Effect.gen(function* () {
        const projectID = yield* resolveProjectID(callCtx.sessionID, "bwf_memory_update")
        const content = yield* callSocial("bwf_memory_update", "memory/update", {
          ...input,
          projectID,
          updatedBy: callCtx.agent,
        })
        return { content, metadata: { projectID, path: input.path } }
      }),
  })
}
