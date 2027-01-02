import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { SocialInternalPaths, socialInternalUrl } from "@bwf/protocol/internal/do-rpc"
import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import type { Tenant } from "@bwf/schema/tenant"
import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Workspace } from "@opencode/schema/workspace"
import { Effect, Option, Schema } from "effect"
import type { CoordinatorContext, ToolAdder } from "./plugin-context.js"
import type { DurableObjectBinding } from "./adapters.js"
import { formatRelayEnvelope, formatWakeEnvelope } from "./envelopes.js"
import type { CitedUserMessage } from "./envelopes.js"
import { PROVIDER } from "./sandbox-provider.js"
import { listAllSessions } from "./session-pagination.js"

export const THREAD_READONLY_DIRECTORY = "/project-thread-readonly"

const StartThreadInput = Schema.Struct({
  title: Schema.String.check(Schema.isNonEmpty()),
  brief: Schema.String.check(Schema.isNonEmpty()),
  readonly: Schema.optional(Schema.Boolean),
  branch: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  baseBranch: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  issueID: Schema.optional(Schema.String),
})

const ListThreadsInput = Schema.Struct({})

const ReadThreadInput = Schema.Struct({
  sessionID: Session.ID,
})

const SteerThreadInput = Schema.Struct({
  sessionID: Session.ID,
  note: Schema.String.check(Schema.isNonEmpty()),
})

const StopThreadInput = Schema.Struct({
  sessionID: Session.ID,
})

const RenameThreadInput = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.String.check(Schema.isNonEmpty()),
})

const SessionMetadataSchema = Schema.Struct({
  bwfProjectID: Schema.optional(Schema.String),
  bwfProjectName: Schema.optional(Schema.String),
  bwfProjectRepo: Schema.optional(Schema.String),
  bwfProjectInstructions: Schema.optional(Schema.String),
  bwfGitHubInstallations: Schema.optional(Schema.Array(Schema.Number)),
  bwfGitHubRepositories: GitHub.Access.fields.repositories,
  bwfThreadID: Schema.optional(Schema.String),
  bwfThreadMode: Schema.optional(Schema.Literals(["coding", "readonly"])),
  bwfThreadBranch: Schema.optional(Schema.String),
})

const decodeSessionMeta = Schema.decodeUnknownOption(SessionMetadataSchema)

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

export interface WorkspaceGitConfig {
  readonly repo: string
  readonly branch?: string
  readonly baseBranch?: string
  readonly installations: ReadonlyArray<number>
  readonly repositories?: GitHub.Access["repositories"]
}

export interface ThreadToolDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
  readonly generateNonce: () => string
  readonly ensureWorkspace?: (workspaceID: Workspace.ID, git?: WorkspaceGitConfig) => Effect.Effect<void, unknown>
}

type ThreadCreateInput = NonNullable<Parameters<Plugin.Context["session"]["create"]>[0]>

export interface ThreadSessionOps {
  readonly create: (input: {
    readonly location: { readonly directory: AbsolutePath; readonly workspaceID?: Workspace.ID }
    readonly title: string
    readonly model?: ThreadCreateInput["model"]
    readonly agent?: Agent.ID
    readonly metadata: Readonly<Record<string, string>>
  }) => Effect.Effect<{ readonly id: Session.ID }, unknown>
  readonly prompt: (input: {
    readonly sessionID: Session.ID
    readonly text: string
    readonly delivery?: "queue"
  }) => Effect.Effect<unknown, unknown>
  readonly interrupt: (input: { readonly sessionID: Session.ID }) => Effect.Effect<unknown, unknown>
}

export interface StartProjectThreadInput {
  readonly projectID: string
  readonly title: string
  readonly brief: string
  readonly readonly?: boolean
  readonly branch?: string
  readonly baseBranch?: string
  readonly issueID?: string
  readonly parentSessionID?: Session.ID
  readonly model?: ThreadCreateInput["model"]
  readonly projectName?: string
  readonly repo?: string
  readonly instructions?: string
  readonly installations?: ReadonlyArray<number>
  readonly repositories?: GitHub.Access["repositories"]
  /** Optional server-attested Tier 2 user messages to preserve inside a Coordinator `<relay>`. */
  readonly cited?: ReadonlyArray<CitedUserMessage>
}

export interface StartedProjectThread {
  readonly threadID: Project.ThreadID
  readonly sessionID: Session.ID
  readonly title: string
  readonly mode: Project.ThreadMode
  readonly branch?: string
  readonly updatedAt: number
}

/**
 * Creates a Project Thread for the Coordinator's `bwf_thread_start` tool, the only way to start one.
 */
export function startProjectThread(
  ops: ThreadSessionOps,
  input: StartProjectThreadInput,
  deps: {
    readonly generateNonce: () => string
    readonly ensureWorkspace?: (workspaceID: Workspace.ID, git?: WorkspaceGitConfig) => Effect.Effect<void, unknown>
  },
): Effect.Effect<StartedProjectThread, unknown> {
  return Effect.gen(function* () {
    const threadID = Project.ThreadID.create()
    const mode: Project.ThreadMode = input.readonly ? "readonly" : "coding"
    const branch = input.readonly ? undefined : (input.branch ?? `bwf/${threadID}`)

    const location = yield* Effect.gen(function* () {
      if (mode === "readonly") {
        return { directory: AbsolutePath.make(THREAD_READONLY_DIRECTORY) }
      }
      const workspaceID = Workspace.ID.make(Project.workspaceID(threadID))
      const gitConfig: WorkspaceGitConfig | undefined = input.repo
        ? {
            repo: input.repo,
            installations: input.installations ?? [],
            repositories: input.repositories,
            ...(branch === undefined ? null : { branch }),
            ...(input.baseBranch === undefined ? null : { baseBranch: input.baseBranch }),
          }
        : undefined
      if (deps.ensureWorkspace) {
        yield* deps.ensureWorkspace(workspaceID, gitConfig)
      }
      return {
        directory: AbsolutePath.make(AgentSandbox.directory(workspaceID)),
        workspaceID,
      }
    })

    const child = yield* ops.create({
      location,
      title: input.title,
      ...(input.model ? { model: input.model } : null),
      ...(mode === "readonly" ? { agent: Agent.ID.make("thread-readonly") } : null),
      metadata: {
        bwfRole: "thread",
        bwfProjectID: input.projectID,
        ...(input.parentSessionID ? { bwfParentSessionID: input.parentSessionID } : null),
        bwfThreadID: threadID,
        bwfThreadMode: mode,
        bwfSessionNonce: deps.generateNonce(),
        ...(branch === undefined ? null : { bwfThreadBranch: branch }),
        ...(input.issueID === undefined ? null : { bwfIssueID: input.issueID }),
        ...(input.projectName ? { bwfProjectName: input.projectName } : null),
        ...(input.repo ? { bwfProjectRepo: input.repo } : null),
        ...(input.instructions ? { bwfProjectInstructions: input.instructions } : null),
      },
    })

    yield* ops.prompt({
      sessionID: child.id,
      text: formatRelayEnvelope({ note: input.brief, cited: input.cited }),
    })

    return {
      threadID,
      sessionID: child.id,
      title: input.title,
      mode,
      ...(branch === undefined ? null : { branch }),
      updatedAt: Date.now(),
    }
  })
}

/** Queues a steering note onto a running or idle Project Thread. */
export function steerProjectThread(
  ops: Pick<ThreadSessionOps, "prompt">,
  input: {
    readonly sessionID: Session.ID
    readonly note: string
    readonly authorUserID?: string
    readonly messageID?: string
    readonly cited?: ReadonlyArray<CitedUserMessage>
  },
): Effect.Effect<void, unknown> {
  const text = input.authorUserID
    ? formatWakeEnvelope({
        reason: "mention",
        userID: input.authorUserID,
        messageID: input.messageID ?? `steer_${Date.now()}`,
        sentAt: new Date().toISOString(),
        body: input.note,
      })
    : formatRelayEnvelope({ note: input.note, cited: input.cited })
  return ops
    .prompt({
      sessionID: input.sessionID,
      text,
      delivery: "queue",
    })
    .pipe(Effect.asVoid)
}

/** Interrupts a running Project Thread. */
export function stopProjectThread(
  ops: Pick<ThreadSessionOps, "interrupt">,
  sessionID: Session.ID,
): Effect.Effect<void, unknown> {
  return ops.interrupt({ sessionID }).pipe(Effect.asVoid)
}

/**
 * Registers the Coordinator's first-class Project Thread tools:
 * `bwf_thread_start`, `bwf_thread_list`, `bwf_thread_read`, `bwf_thread_steer`,
 * `bwf_thread_stop`, and `bwf_thread_rename`.
 */
export function registerThreadTools(ctx: CoordinatorContext, editor: ToolAdder, deps: ThreadToolDeps): void {
  editor.add({
    name: "bwf_thread_start",
    description:
      "Start a first-class Project Thread in this project. Defaults to an isolated coding thread (own AppSandboxDO + Git branch); pass readonly=true for fast read-only exploration.",
    input: StartThreadInput,
    execute: (input: typeof StartThreadInput.Type, callCtx) =>
      Effect.gen(function* () {
        const parent = yield* ctx.session
          .get({ sessionID: callCtx.sessionID })
          .pipe(Effect.mapError((cause) => toolError("bwf_thread_start", cause)))
        const meta = decodeSessionMeta(parent.metadata)
        const projectID = Option.isSome(meta) ? meta.value.bwfProjectID : undefined
        if (!projectID) {
          return yield* Effect.fail(
            new Tool.Error({ message: "bwf_thread_start can only be called from a Project Coordinator session." }),
          )
        }

        const started = yield* startProjectThread(
          ctx.session,
          {
            projectID,
            title: input.title,
            brief: input.brief,
            readonly: input.readonly,
            branch: input.branch,
            baseBranch: input.baseBranch,
            issueID: input.issueID,
            parentSessionID: callCtx.sessionID,
            model: parent.model,
            projectName: Option.isSome(meta) ? meta.value.bwfProjectName : undefined,
            repo: Option.isSome(meta) ? meta.value.bwfProjectRepo : undefined,
            instructions: Option.isSome(meta) ? meta.value.bwfProjectInstructions : undefined,
            installations: Option.isSome(meta) ? meta.value.bwfGitHubInstallations : undefined,
            repositories: Option.isSome(meta) ? meta.value.bwfGitHubRepositories : undefined,
          },
          {
            generateNonce: deps.generateNonce,
            ensureWorkspace: deps.ensureWorkspace,
          },
        ).pipe(Effect.mapError((cause) => toolError("bwf_thread_start", cause)))

        // Seed an initial live checklist entry in TenantSocialDO so the thread appears immediately
        // in the Project's Threads panel and broadcasts `project.changed` over WebSocket.
        if (deps.social) {
          const stub = deps.social.get(deps.social.idFromName(deps.tenantID.toLowerCase()))
          yield* Effect.tryPromise({
            try: () =>
              stub.fetch(
                new Request(socialInternalUrl(SocialInternalPaths.threadChecklist), {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-bwf-tenant-id": deps.tenantID,
                  },
                  body: JSON.stringify({
                    projectID,
                    threadID: started.threadID,
                    sessionID: started.sessionID,
                    checklist: `${input.title}\n\n✱ Starting ${started.mode} thread${started.branch ? ` (${started.branch})` : ""}...`,
                  }),
                }),
              ),
            catch: () => undefined,
          }).pipe(Effect.catch(() => Effect.void))
        }

        return {
          content: `Started ${started.mode} thread "${input.title}" (threadID: ${started.threadID}, sessionID: ${started.sessionID}${started.branch ? `, branch: ${started.branch}` : ""}).`,
          metadata: {
            threadID: started.threadID,
            sessionID: started.sessionID,
            mode: started.mode,
            branch: started.branch,
            provider: PROVIDER,
          },
        }
      }),
  })

  editor.add({
    name: "bwf_thread_list",
    description: "List active and completed Project Threads belonging to this project (live sibling roster).",
    input: ListThreadsInput,
    execute: Tool.idempotent((_input: typeof ListThreadsInput.Type, callCtx) =>
      Effect.gen(function* () {
        const parent = yield* ctx.session
          .get({ sessionID: callCtx.sessionID })
          .pipe(Effect.mapError((cause) => toolError("bwf_thread_list", cause)))
        const meta = decodeSessionMeta(parent.metadata)
        const projectID = Option.isSome(meta) ? meta.value.bwfProjectID : undefined
        const sessions = yield* listAllSessions(ctx.session.list).pipe(
          Effect.mapError((cause) => toolError("bwf_thread_list", cause)),
        )
        const threads = sessions.filter((item) => {
          const m = decodeSessionMeta(item.metadata)
          return Option.isSome(m) && m.value.bwfProjectID === projectID && m.value.bwfThreadID !== undefined
        })
        if (threads.length === 0) {
          return { content: "No threads in this project yet.", metadata: { count: 0 } }
        }
        return {
          content: threads
            .map((t) => {
              const m = decodeSessionMeta(t.metadata)
              const mode = Option.isSome(m) ? (m.value.bwfThreadMode ?? "coding") : "coding"
              const branch = Option.isSome(m) && m.value.bwfThreadBranch ? ` (${m.value.bwfThreadBranch})` : ""
              return `- ${t.id} [${mode}] ${t.title}${branch}`
            })
            .join("\n"),
          metadata: { count: threads.length },
        }
      }),
    ),
  })

  editor.add({
    name: "bwf_thread_read",
    description: "Read a Project Thread's metadata and current state without interrupting it.",
    input: ReadThreadInput,
    execute: Tool.idempotent((input: typeof ReadThreadInput.Type) =>
      Effect.gen(function* () {
        const session = yield* ctx.session
          .get({ sessionID: input.sessionID })
          .pipe(Effect.mapError((cause) => toolError("bwf_thread_read", cause)))
        return {
          content: `Thread "${session.title}" (${session.id})`,
          metadata: { sessionID: session.id, title: session.title, metadata: session.metadata },
        }
      }),
    ),
  })

  editor.add({
    name: "bwf_thread_steer",
    description: "Send a follow-up <relay> brief to steer a running or idle Project Thread.",
    input: SteerThreadInput,
    execute: (input: typeof SteerThreadInput.Type) =>
      Effect.gen(function* () {
        yield* steerProjectThread(ctx.session, {
          sessionID: input.sessionID,
          note: input.note,
        }).pipe(Effect.mapError((cause) => toolError("bwf_thread_steer", cause)))
        return {
          content: `Queued steering brief for thread ${input.sessionID}.`,
          metadata: { sessionID: input.sessionID },
        }
      }),
  })

  editor.add({
    name: "bwf_thread_stop",
    description: "Stop / interrupt a running Project Thread.",
    input: StopThreadInput,
    execute: (input: typeof StopThreadInput.Type) =>
      Effect.gen(function* () {
        yield* stopProjectThread(ctx.session, input.sessionID).pipe(
          Effect.mapError((cause) => toolError("bwf_thread_stop", cause)),
        )
        return {
          content: `Interrupted thread ${input.sessionID}.`,
          metadata: { sessionID: input.sessionID },
        }
      }),
  })

  editor.add({
    name: "bwf_thread_rename",
    description: "Rename a Project Thread.",
    input: RenameThreadInput,
    execute: (input: typeof RenameThreadInput.Type) =>
      Effect.gen(function* () {
        yield* ctx.session
          .update({ sessionID: input.sessionID, title: input.title })
          .pipe(Effect.mapError((cause) => toolError("bwf_thread_rename", cause)))
        return {
          content: `Renamed thread ${input.sessionID} to "${input.title}".`,
          metadata: { sessionID: input.sessionID, title: input.title },
        }
      }),
  })
}
