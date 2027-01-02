import { Artifacts } from "@bwf/core/changes/artifacts"
import { Braid } from "@bwf/core/changes/braid"
import { MemberGate } from "@bwf/core/gateway/member-gate"
import type { GitHubApp } from "@bwf/core/github/app"
import { GitHubRepoRead } from "@bwf/core/github/repo-read"
import type { ProjectStore } from "@bwf/core/project/store"
import { TenantBlobStore } from "@bwf/core/storage/r2-blob-store"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Agent } from "@opencode/schema/agent"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Workspace } from "@opencode/schema/workspace"
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd/effect"
import { DateTime, Effect, Option, Predicate, Schema, Scope } from "effect"
import { makeR2ObjectBucket } from "./adapters.js"
import type { DurableObjectBinding, R2BucketBinding } from "./adapters.js"
import { makeAgentCliRunnerPlugin, routeAgentCliRunnerRequest } from "./agent-cli-runner-plugin.js"
import type { ActiveAccount } from "./agent-cli-runner-plugin.js"
import { ChannelWork, makeChannelWorkPlugin } from "./channel-work.js"
import {
  COORDINATOR_AGENT_ID,
  COORDINATOR_DIRECTORY,
  coordinatorConfig,
  generateSessionNonce,
  makeCoordinatorPlugin,
} from "./coordinator.js"
import { makeWorkspaceProvider, PROVIDER } from "./sandbox-provider.js"
import { makeTelemetryPlugin } from "./telemetry.js"
import { formatSideQueryPrompt } from "./decisions.js"
import { formatWakeEnvelope } from "./envelopes.js"
import type { WakeEnvelopeInput } from "./envelopes.js"
import { endWhenReplaced, ResumableStreamBuffer } from "./live-stream.js"
import type { FencedStorage } from "./live-stream.js"
import { tenantLog } from "./logging.js"
import { SandboxPanels } from "./panels.js"
import { invalidRequest, notEnabled, notFound } from "./refusals.js"
import { listAllSessions } from "./session-pagination.js"
import { steerProjectThread, stopProjectThread } from "./threads.js"
import type { WorkspaceGitConfig } from "./threads.js"

export interface TenantOpenCodeEnv {
  readonly OPENCODE_TENANT: DurableObjectBinding
  readonly SOCIAL_TENANT?: DurableObjectBinding
  readonly APP_SANDBOX: DurableObjectBinding
  readonly AGENT_CLI_RUNNER?: DurableObjectBinding
  readonly TENANT_BLOBS: R2BucketBinding
  readonly GITHUB_APP_ID?: string
  readonly GITHUB_APP_PRIVATE_KEY?: string
  readonly GITHUB_REPO?: string
  readonly CANONICAL_REPO?: string
  readonly ARTIFACTS?: Artifacts.ArtifactsNamespace
}

/**
 * Runtime contract satisfied by upstream `@opencode/sdk/workerd`'s `OpenCodeWorkerd.create(...)` handler.
 * Kept injectable so the Durable Object can be exercised cleanly in unit tests without bundling workerd.
 */
export interface OpenCodeWorkerdHandler {
  readonly fetch: (request: Request) => Promise<Response>
  readonly alarm: () => Promise<void>
  readonly webSocketMessage: (ws: WebSocket, message: string | ArrayBuffer) => void
  readonly webSocketClose: (ws: WebSocket, code: number, reason: string, wasClean: boolean) => void
  readonly webSocketError: (ws: WebSocket, cause: unknown) => void
  /**
   * Creates a session located in an app's sandbox workspace, registering the workspace on first use.
   * Upstream's HTTP API only accepts a directory, so a workspace-located session is created in-process.
   */
  readonly createWorkspaceSession: (input: {
    readonly workspaceID: Workspace.ID
    readonly title: string
  }) => Promise<string>
  /**
   * Stops and deletes a session, then destroys its sandbox workspace with the saved files. What is
   * already gone is skipped, so a delete that failed halfway can be sent again.
   */
  readonly deleteWorkspaceSession: (input: {
    readonly workspaceID: Workspace.ID
    readonly sessionID?: Session.ID
  }) => Promise<void>
  /**
   * Creates a bare container-less Project Coordinator session pinned to the `coordinator` agent.
   * No `workspaceID` is attached, so it never wakes `AppSandboxDO`.
   */
  readonly createCoordinatorSession?: (input: {
    readonly projectID: Project.ID
    readonly title: string
    readonly projectName?: string
    readonly repo?: string
    readonly instructions?: string
    readonly installations?: ReadonlyArray<number>
    readonly repositories?: GitHub.Access["repositories"]
    readonly roomOnly?: boolean
  }) => Promise<string>
  /** Updates a Coordinator session's project metadata while preserving its existing `bwfSessionNonce`. */
  readonly syncCoordinatorSession?: (input: {
    readonly sessionID: Session.ID
    readonly projectID: Project.ID
    readonly projectName: string
    readonly repo?: string
    readonly instructions?: string
    readonly installations?: ReadonlyArray<number>
    readonly repositories?: GitHub.Access["repositories"]
    readonly roomOnly?: boolean
  }) => Promise<void>
  /** Lists all Project Thread sessions belonging to `projectID`. */
  readonly listProjectThreads?: (projectID: string) => Promise<ReadonlyArray<ProjectStore.ProjectThreadSummary>>
  /** Steers a running or idle Project Thread belonging to `projectID`. Returns `false` if not found in project. */
  readonly steerProjectThread?: (input: {
    readonly projectID: string
    readonly sessionID: Session.ID
    readonly note: string
    readonly authorUserID: string
  }) => Promise<boolean>
  /** Stops / interrupts a running Project Thread belonging to `projectID`. Returns `false` if not found in project. */
  readonly stopProjectThread?: (input: {
    readonly projectID: string
    readonly sessionID: Session.ID
  }) => Promise<boolean>
  /** Runs a read-only, non-interrupting side-query against a Project Thread. Returns `undefined` if not found in project. */
  readonly sideQueryProjectThread?: (input: {
    readonly projectID: string
    readonly sessionID: Session.ID
    readonly question: string
    readonly from: string
  }) => Promise<
    | {
        readonly sessionID: Session.ID
        readonly text: string
        readonly tokens: { readonly input: number; readonly output: number }
      }
    | undefined
  >
  /** Delivers a canonical server-attested `<wake>` envelope to a session. */
  readonly wakeSession?: (input: WakeEnvelopeInput & { readonly sessionID: Session.ID }) => Promise<void>
  /** The workspace of the latest session located at exactly this directory. */
  readonly directoryWorkspace: (directory: string) => Promise<string | undefined>
  readonly sessionWorkspace: (sessionID: Session.ID) => Promise<string | undefined>
}

export interface TenantOpenCodeBootContext {
  readonly tenantID: Tenant.ID
  /** Namespace of `AppSandboxDO`, one per app workspace. */
  readonly sandboxes: DurableObjectBinding
  /** Optional namespace of `AgentCliRunnerDO`, one per tenant, for CLI-backed agents. */
  readonly agentCliRunner?: DurableObjectBinding
  /** Returns the user ID of the member currently prompting so AgentCliRunnerDO can prefer their tunnel. */
  readonly getActiveUserID?: () => string | undefined
  /** Filled by the CLI plugin with the account in use of each CLI provider. */
  readonly activeCliAccounts?: Map<string, ActiveAccount | undefined>
  /** Namespace of `TenantSocialDO` for room tools and non-waking checklists. */
  readonly social?: DurableObjectBinding
  readonly blobs: TenantBlobStore.Interface
  readonly githubCredentials?: GitHubApp.Credentials
  readonly getRepoReader?: () => GitHubRepoRead.Reader | undefined
  readonly resolveArtifactsRepo?: (repo?: string | null) => string | undefined
  /** Follows what the agent changes in each channel. */
  readonly channelWork?: ChannelWork
}

export type WorkerdBootFn = (
  ctx: TenantOpenCodeBootContext,
  storage: FencedStorage,
  state: DurableObjectContext,
) => Promise<OpenCodeWorkerdHandler>

export interface DurableObjectContext {
  readonly id: { readonly name?: string; toString(): string }
  readonly storage: FencedStorage
  blockConcurrencyWhile(callback: () => Promise<void>): Promise<void>
}

const decodeSessionID = Schema.decodeUnknownOption(Session.ID)
const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const decodeUserID = Schema.decodeUnknownOption(User.ID)
const decodeWorkspaceSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workspaceID: Workspace.ID, title: Schema.String })),
)

const decodeWorkspaceSessionDelete = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workspaceID: Workspace.ID, sessionID: Schema.optional(Session.ID) })),
)
const decodeCoordinatorSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Project.ID,
      title: Schema.String,
      projectName: Schema.optional(Schema.String),
      repo: Schema.optional(Schema.String),
      instructions: Schema.optional(Schema.String),
      installations: Schema.optional(Schema.Array(Schema.Number)),
      repositories: GitHub.Access.fields.repositories,
      roomOnly: Schema.optional(Schema.Boolean),
    }),
  ),
)

const decodeCoordinatorSessionSync = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sessionID: Session.ID,
      projectID: Project.ID,
      projectName: Schema.String,
      repo: Schema.optional(Schema.String),
      instructions: Schema.optional(Schema.String),
      installations: Schema.optional(Schema.Array(Schema.Number)),
      repositories: GitHub.Access.fields.repositories,
      roomOnly: Schema.optional(Schema.Boolean),
    }),
  ),
)

const decodeSteerProjectThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Session.ID,
      note: Schema.String.check(Schema.isNonEmpty()),
      authorUserID: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

const decodeStopProjectThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Session.ID,
    }),
  ),
)

const decodeSideQueryProjectThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectID: Schema.String.check(Schema.isNonEmpty()),
      sessionID: Session.ID,
      question: Schema.String.check(Schema.isNonEmpty()),
      from: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)

const decodeSessionWake = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sessionID: Session.ID,
      reason: Schema.Literals(["mention", "message-edited", "decision"]),
      userID: Schema.String.check(Schema.isNonEmpty()),
      messageID: Schema.String.check(Schema.isNonEmpty()),
      sentAt: Schema.String.check(Schema.isNonEmpty()),
      body: Schema.String.check(Schema.isNonEmpty()),
      attachments: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
)

const StoredBraidSourceSchema = Schema.Struct({
  url: Schema.String.check(Schema.isNonEmpty()),
  apiKey: Schema.String.check(Schema.isNonEmpty()),
  gateUrl: Schema.optional(Schema.String),
  gateKey: Schema.optional(Schema.String),
  gateRepo: Schema.optional(GitHub.RepositoryName),
})
type StoredBraidSource = typeof StoredBraidSourceSchema.Type

const decodeBraidConfigure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ source: Schema.NullOr(StoredBraidSourceSchema) })),
)
const decodeStoredBraidSource = Schema.decodeUnknownOption(StoredBraidSourceSchema)
const BRAID_SOURCE_STORAGE_KEY = "bwf:braid_source"

/**
 * Internal route the Edge Gateway calls over the Durable Object binding. It is unreachable from
 * outside: the gateway only forwards tenant paths under `/api`.
 */
export const WORKSPACE_SESSION_PATH = "/__bwf_internal__/workspace-session"
export const COORDINATOR_SESSION_PATH = "/__bwf_internal__/coordinator-session"
export const PROJECT_THREADS_PATH = "/__bwf_internal__/project-threads"
export const PROJECT_THREAD_STEER_PATH = "/__bwf_internal__/project-threads/steer"
export const PROJECT_THREAD_STOP_PATH = "/__bwf_internal__/project-threads/stop"
export const PROJECT_THREAD_SIDE_QUERY_PATH = "/__bwf_internal__/project-threads/side-query"
export const SESSION_WAKE_PATH = "/__bwf_internal__/session-wake"
export const BRAID_CONFIGURE_PATH = "/__bwf_internal__/braid/configure"

const WORKSPACE_HEADER = "x-opencode-workspace"

/** The apps percent-encode this header, as OpenCode's own server expects. */
function decodeDirectoryHeader(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function json<Body>(status: number, body: Body): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export const listProjectThreads = Effect.fn("TenantOpenCode.listProjectThreads")(function* (
  list: OpenCodeWorkerd.Interface["sessions"]["list"],
  projectID: string,
) {
  const sessions = yield* listAllSessions(list)
  return sessions.flatMap((item): Array<ProjectStore.ProjectThreadSummary> => {
    const meta = item.metadata
    if (!meta || meta.bwfProjectID !== projectID || !Predicate.isString(meta.bwfThreadID)) return []
    return [
      {
        threadID: meta.bwfThreadID,
        sessionID: item.id,
        title: item.title ?? meta.bwfThreadID,
        mode: meta.bwfThreadMode === "readonly" ? "readonly" : "coding",
        branch: Predicate.isString(meta.bwfThreadBranch) ? meta.bwfThreadBranch : undefined,
        updatedAt: DateTime.toEpochMillis(item.time.updated),
      },
    ]
  })
})

interface CoordinatorMetadata {
  bwfProjectID: Project.ID
  bwfRole: "coordinator"
  bwfSessionNonce: string
  bwfRoomOnly?: true
  bwfProjectName?: string
  bwfProjectRepo?: string
  bwfProjectInstructions?: string
  bwfGitHubInstallations?: ReadonlyArray<number>
  bwfGitHubRepositories?: GitHub.Access["repositories"]
}

/** What a Coordinator session knows about its project. What is not known is left out, not saved as undefined. */
function coordinatorMetadata(input: {
  readonly projectID: Project.ID
  readonly nonce: string
  readonly roomOnly: boolean
  readonly projectName: string | undefined
  readonly repo: string | undefined
  readonly instructions: string | undefined
  readonly installations: ReadonlyArray<number> | undefined
  readonly repositories: GitHub.Access["repositories"]
}) {
  const metadata: CoordinatorMetadata = {
    bwfProjectID: input.projectID,
    bwfRole: "coordinator",
    bwfSessionNonce: input.nonce,
  }
  if (input.roomOnly) metadata.bwfRoomOnly = true
  if (input.projectName !== undefined) metadata.bwfProjectName = input.projectName
  if (input.repo !== undefined) metadata.bwfProjectRepo = input.repo
  if (input.instructions !== undefined) metadata.bwfProjectInstructions = input.instructions
  if (input.installations !== undefined) metadata.bwfGitHubInstallations = input.installations
  if (input.repositories !== undefined) metadata.bwfGitHubRepositories = input.repositories
  return { ...metadata }
}

/** Our own types name only the parts that this file uses, so that tests can pass small ones. */
function isDurableStorage(value: unknown): value is OpenCodeWorkerd.CreateOptions["storage"] {
  return Predicate.hasProperty(value, "sql") && Predicate.hasProperty(value, "setAlarm")
}

function isDurableState(value: unknown): value is OpenCodeWorkerd.CreateOptions["state"] {
  return Predicate.hasProperty(value, "acceptWebSocket") && Predicate.hasProperty(value, "getWebSockets")
}

/** The agent's server can't run terminals, so it says there are none; the channels' sandboxes do run them. */
async function withTerminals(response: Response): Promise<Response> {
  // SAFETY: this is the answer of our own OpenCode server to `/api/info`, which is always an object.
  const info = await response.json<{ readonly capabilities?: object }>()
  return json(200, { ...info, capabilities: { ...info.capabilities, persistentPty: true } })
}

export function createWorkerdBoot(): WorkerdBootFn {
  return async (bootCtx, storage, state) => {
    // Loaded here because evaluating OpenCode at the top level uses up Cloudflare's startup CPU
    // limit, and the deploy is then rejected.
    const { OpenCodeWorkerd } = await import("@opencode/sdk/workerd/effect")
    let ensureWorkspaceRef:
      | ((workspaceID: Workspace.ID, git?: WorkspaceGitConfig) => Effect.Effect<void, unknown>)
      | undefined
    if (!isDurableStorage(storage) || !isDurableState(state)) {
      throw new Error("OpenCode needs the storage and the state of a Cloudflare Durable Object.")
    }
    const runtime = await Effect.runPromise(
      OpenCodeWorkerd.create({
        storage,
        state,
        config: coordinatorConfig(),
        plugins: [
          makeTelemetryPlugin({ tenantID: bootCtx.tenantID }),
          ...(bootCtx.channelWork ? [makeChannelWorkPlugin(bootCtx.channelWork)] : []),
          makeCoordinatorPlugin({
            tenantID: bootCtx.tenantID,
            social: bootCtx.social,
            githubCredentials: bootCtx.githubCredentials,
            getRepoReader: bootCtx.getRepoReader,
            ensureWorkspace: (workspaceID, git) =>
              ensureWorkspaceRef ? ensureWorkspaceRef(workspaceID, git) : Effect.void,
          }),
          ...(bootCtx.agentCliRunner
            ? [
                makeAgentCliRunnerPlugin({
                  tenantID: bootCtx.tenantID,
                  agentCliRunner: bootCtx.agentCliRunner,
                  getActiveUserID: bootCtx.getActiveUserID,
                  getDefaultArtifactsRepo: () => bootCtx.resolveArtifactsRepo?.(null),
                  activeAccounts: bootCtx.activeCliAccounts,
                }),
              ]
            : []),
        ],
        workspaceProviders: {
          [PROVIDER]: makeWorkspaceProvider(bootCtx.tenantID, bootCtx.sandboxes, {
            getDefaultArtifactsRepo: () => bootCtx.resolveArtifactsRepo?.(null),
          }),
        },
        log: tenantLog(bootCtx.tenantID),
      }).pipe(Effect.provideService(Scope.Scope, Scope.makeUnsafe())),
    )
    ensureWorkspaceRef = (workspaceID, git) =>
      Effect.gen(function* () {
        if (git) {
          const artifactsRepo = bootCtx.resolveArtifactsRepo?.(git.repo)
          const sandboxID = AgentSandbox.sandboxID(bootCtx.tenantID, workspaceID)
          const stub = bootCtx.sandboxes.get(bootCtx.sandboxes.idFromName(sandboxID.toLowerCase()))
          yield* Effect.tryPromise({
            try: async () => {
              const res = await stub.fetch(
                new Request("https://sandbox.internal/__bwf_internal__/git/configure", {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-bwf-sandbox-internal": "1" },
                  body: JSON.stringify({
                    installations: git.installations,
                    repositories: git.repositories,
                    repo: git.repo,
                    branch: git.branch,
                    baseBranch: git.baseBranch,
                    ...(artifactsRepo ? { artifactsRepo } : null),
                  }),
                }),
              )
              if (!res.ok) throw new Error(`AppSandbox git/configure failed with status ${res.status}.`)
            },
            catch: (cause) => cause,
          })
        }
        yield* runtime.workspace
          .create({ id: workspaceID, provider: PROVIDER })
          .pipe(Effect.catchTag("Workspace.CreateConflict", () => Effect.void))
      })
    return {
      fetch: runtime.fetch,
      alarm: () => Effect.runPromise(runtime.alarm),
      webSocketMessage: runtime.webSocketMessage,
      webSocketClose: runtime.webSocketClose,
      webSocketError: runtime.webSocketError,
      createWorkspaceSession: ({ workspaceID, title }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            // Committing the workspace is instant and wakes no container; an existing one is reused.
            yield* runtime.workspace
              .create({ id: workspaceID, provider: PROVIDER })
              .pipe(Effect.catchTag("Workspace.CreateConflict", () => Effect.void))
            const session = yield* runtime.sessions.create({
              location: { directory: AbsolutePath.make(AgentSandbox.directory(workspaceID)), workspaceID },
              title,
            })
            return session.id
          }),
        ),
      deleteWorkspaceSession: ({ workspaceID, sessionID }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            // The session goes first: removing it stops the agent, which could otherwise wake the sandbox again.
            if (sessionID) {
              yield* runtime.sessions
                .remove({ sessionID })
                .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void))
            }
            yield* runtime.workspace.destroy({ workspaceID })
          }),
        ),
      createCoordinatorSession: ({
        projectID,
        title,
        projectName,
        repo,
        instructions,
        installations,
        repositories,
        roomOnly,
      }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const session = yield* runtime.sessions.create({
              location: { directory: AbsolutePath.make(COORDINATOR_DIRECTORY) },
              title,
              agent: Agent.ID.make(COORDINATOR_AGENT_ID),
              metadata: coordinatorMetadata({
                projectID,
                nonce: generateSessionNonce(),
                roomOnly: roomOnly === true,
                projectName,
                repo,
                instructions,
                installations,
                repositories,
              }),
            })
            return session.id
          }),
        ),
      syncCoordinatorSession: ({
        sessionID,
        projectID,
        projectName,
        repo,
        instructions,
        installations,
        repositories,
        roomOnly,
      }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const existing = yield* runtime.sessions
              .get({ sessionID })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
            if (!existing) return
            const existingMeta = existing.metadata
            const nonce = Predicate.isString(existingMeta?.bwfSessionNonce)
              ? existingMeta.bwfSessionNonce
              : generateSessionNonce()
            yield* runtime.sessions.update({
              sessionID,
              title: `${projectName} Coordinator`,
              metadata: coordinatorMetadata({
                projectID,
                nonce,
                roomOnly: roomOnly ?? existingMeta?.bwfRoomOnly === true,
                projectName,
                repo,
                instructions,
                installations,
                repositories,
              }),
            })
          }),
        ),
      listProjectThreads: (projectID) => Effect.runPromise(listProjectThreads(runtime.sessions.list, projectID)),
      steerProjectThread: (input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const session = yield* runtime.sessions
              .get({ sessionID: input.sessionID })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
            const meta = session?.metadata
            if (!meta || meta.bwfProjectID !== input.projectID) return false
            // Room status items address the project's coordinator by session ID.
            if (meta.bwfRole !== "coordinator" && !Predicate.isString(meta.bwfThreadID)) return false
            yield* steerProjectThread(runtime.sessions, {
              sessionID: input.sessionID,
              note: input.note,
              authorUserID: input.authorUserID,
            })
            return true
          }),
        ),
      stopProjectThread: (input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const session = yield* runtime.sessions
              .get({ sessionID: input.sessionID })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
            const meta = session?.metadata
            if (!meta || meta.bwfProjectID !== input.projectID || !Predicate.isString(meta.bwfThreadID)) {
              return false
            }
            yield* stopProjectThread(runtime.sessions, input.sessionID)
            return true
          }),
        ),
      sideQueryProjectThread: (input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const session = yield* runtime.sessions
              .get({ sessionID: input.sessionID })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined))
            const meta = session?.metadata
            if (!meta || meta.bwfProjectID !== input.projectID || !Predicate.isString(meta.bwfThreadID)) {
              return undefined
            }
            const result = yield* runtime.sessions.generate({
              sessionID: input.sessionID,
              prompt: formatSideQueryPrompt(input.from, input.question),
            })
            return {
              sessionID: input.sessionID,
              text: result.text,
              tokens: {
                input: result.tokens.input,
                output: result.tokens.output,
              },
            }
          }),
        ),
      wakeSession: (input) =>
        Effect.runPromise(
          runtime.sessions
            .prompt({
              sessionID: input.sessionID,
              text: formatWakeEnvelope(input),
              delivery: "queue",
            })
            .pipe(Effect.asVoid),
        ),
      sessionWorkspace: (sessionID) =>
        Effect.runPromise(
          runtime.sessions.get({ sessionID }).pipe(
            Effect.map((session) => session.location.workspaceID),
            Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
          ),
        ),
      directoryWorkspace: (directory) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const latest = yield* runtime.sessions.list({ directory: AbsolutePath.make(directory), limit: 1 })
            if (!latest.data[0]) return undefined
            const session = yield* runtime.sessions.get({ sessionID: latest.data[0].id })
            return session.location.workspaceID
          }),
        ),
    }
  }
}

/** Any file operation counts as use. OpenCode owns when a sandbox sleeps, so it has to hear of the panels' too. */
async function touchSandbox(runtime: OpenCodeWorkerdHandler, workspaceID: string): Promise<void> {
  const url = new URL("https://opencode.internal/api/fs/list")
  url.searchParams.set("location[directory]", AgentSandbox.ROOT)
  const response = await runtime.fetch(new Request(url, { headers: { [WORKSPACE_HEADER]: workspaceID } }))
  await response.body?.cancel()
  if (!response.ok) throw new Error(`Waking sandbox ${workspaceID} failed with status ${response.status}.`)
}

export class TenantOpenCodeDO {
  readonly ctx: DurableObjectContext
  readonly env: TenantOpenCodeEnv
  private handler: OpenCodeWorkerdHandler | undefined
  private booting: Promise<OpenCodeWorkerdHandler> | undefined
  private readonly boot: WorkerdBootFn
  private panels: SandboxPanels | undefined
  private work: ChannelWork | undefined
  private readonly streamBuffer = new ResumableStreamBuffer()

  constructor(ctx: DurableObjectContext, env: TenantOpenCodeEnv, boot: WorkerdBootFn = createWorkerdBoot()) {
    this.ctx = ctx
    this.env = env
    this.boot = boot
    void ctx.blockConcurrencyWhile(async () => {
      const tenantOpt = decodeTenantID((ctx.id.name ?? "").toLowerCase())
      if (Option.isNone(tenantOpt)) return
      await this.ensureBooted(tenantOpt.value)
    })
  }

  private activeUserID: string | undefined
  private readonly activeCliAccounts = new Map<string, ActiveAccount | undefined>()
  private braidSource: StoredBraidSource | undefined
  private cachedBraidReader: GitHubRepoRead.Reader | undefined

  private buildRepoReader(githubCredentials?: GitHubApp.Credentials): GitHubRepoRead.Reader | undefined {
    if (this.cachedBraidReader) return this.cachedBraidReader
    const githubFallback = githubCredentials
      ? GitHubRepoRead.createReader({ credentials: githubCredentials })
      : undefined
    const braidOrGitHub = (() => {
      if (!this.braidSource) return githubFallback
      const source = this.braidSource
      const client = Braid.make({
        url: source.url,
        key: source.apiKey,
        gate:
          source.gateUrl && source.gateKey && source.gateRepo
            ? { url: source.gateUrl, key: source.gateKey, repo: source.gateRepo, showsChats: true }
            : undefined,
      })
      return Braid.asRepoReader(client, source.url, githubFallback)
    })()

    if (!this.env.ARTIFACTS) {
      this.cachedBraidReader = braidOrGitHub
      return braidOrGitHub
    }
    const repoMap = new Map<string, string>()
    const canonicalName = this.env.CANONICAL_REPO ?? "bwf"
    const canonicalFullName = this.braidSource?.gateRepo ?? this.env.GITHUB_REPO ?? "builtbyfriends/buildwithfriends"
    repoMap.set(canonicalFullName, canonicalName)
    repoMap.set(canonicalFullName.toLowerCase(), canonicalName)
    this.cachedBraidReader = Artifacts.createRepoReader({
      artifacts: this.env.ARTIFACTS,
      repoMap,
      hubUrl: this.braidSource?.url,
      fallback: braidOrGitHub,
    })
    return this.cachedBraidReader
  }

  private resolveArtifactsRepo(repo?: string | null): string | undefined {
    if (!this.braidSource) return undefined
    const canonicalName = this.env.CANONICAL_REPO ?? "bwf"
    const canonicalFullName = this.braidSource.gateRepo ?? this.env.GITHUB_REPO ?? "builtbyfriends/buildwithfriends"
    if (!repo || repo.toLowerCase() === canonicalFullName.toLowerCase()) return canonicalName
    return undefined
  }

  private ensureBooted(tenantID: Tenant.ID): Promise<OpenCodeWorkerdHandler> {
    if (this.handler) return Promise.resolve(this.handler)
    if (this.booting) return this.booting
    const pending = (async () => {
      const storedBraid = await this.ctx.storage.get(BRAID_SOURCE_STORAGE_KEY)
      const parsedBraid = decodeStoredBraidSource(storedBraid)
      this.braidSource = Option.isSome(parsedBraid) ? parsedBraid.value : undefined
      this.cachedBraidReader = undefined
      const blobs = await Effect.runPromise(
        TenantBlobStore.Service.pipe(
          Effect.provide(TenantBlobStore.bucketLayer(makeR2ObjectBucket(this.env.TENANT_BLOBS))),
        ),
      )
      const githubCredentials =
        this.env.GITHUB_APP_ID && this.env.GITHUB_APP_PRIVATE_KEY
          ? { appID: this.env.GITHUB_APP_ID, privateKey: this.env.GITHUB_APP_PRIVATE_KEY }
          : undefined
      this.work = this.makeChannelWork(tenantID)
      const built = await this.boot(
        {
          tenantID,
          channelWork: this.work,
          sandboxes: this.env.APP_SANDBOX,
          agentCliRunner: this.env.AGENT_CLI_RUNNER,
          getActiveUserID: () => this.activeUserID,
          activeCliAccounts: this.activeCliAccounts,
          social: this.env.SOCIAL_TENANT,
          blobs,
          githubCredentials,
          getRepoReader: () => this.buildRepoReader(githubCredentials),
          resolveArtifactsRepo: (repo) => this.resolveArtifactsRepo(repo),
        },
        this.ctx.storage,
        this.ctx,
      )
      this.handler = built
      return built
    })()
    const tracked = pending.finally(() => {
      if (this.booting === tracked) this.booting = undefined
    })
    this.booting = tracked
    return tracked
  }

  async fetch(request: Request): Promise<Response> {
    const candidate = request.headers.get("x-bwf-tenant-id") ?? this.ctx.id.name ?? ""
    const tenantOpt = decodeTenantID(candidate.toLowerCase())
    if (Option.isNone(tenantOpt)) {
      return invalidRequest("Missing tenant scope.")
    }
    const pathname = new URL(request.url).pathname
    if (pathname === "/__bwf_internal__/member-events") {
      const user = decodeUserID(request.headers.get("x-bwf-user-id"))
      if (request.method !== "DELETE" || Option.isNone(user)) return new Response(null, { status: 400 })
      if (request.headers.has(MemberGate.header)) {
        return MemberGate.change(this.ctx.storage, user.value, request, (phase) => {
          if (phase === "prepare") return this.panels?.revoke(user.value)
        })
      }
      await this.panels?.revoke(user.value)
      return new Response(null, { status: 204 })
    }
    if (pathname === BRAID_CONFIGURE_PATH) {
      if (request.method !== "POST") return invalidRequest("Use POST to configure Braid source.")
      const parsed = decodeBraidConfigure(await request.text())
      if (Option.isNone(parsed)) return invalidRequest("Invalid Braid source payload.")
      if (parsed.value.source === null) {
        this.braidSource = undefined
        this.cachedBraidReader = undefined
        await this.ctx.storage.delete(BRAID_SOURCE_STORAGE_KEY)
      } else {
        this.braidSource = parsed.value.source
        this.cachedBraidReader = undefined
        await this.ctx.storage.put(BRAID_SOURCE_STORAGE_KEY, parsed.value.source)
      }
      return json(200, { ok: true })
    }
    const runtime = await this.ensureBooted(tenantOpt.value)
    if (pathname === WORKSPACE_SESSION_PATH) {
      if (request.method === "DELETE") {
        const target = decodeWorkspaceSessionDelete(await request.text())
        if (Option.isNone(target)) {
          return invalidRequest("Invalid workspace session request.")
        }
        await runtime.deleteWorkspaceSession(target.value)
        return json(200, { ok: true })
      }
      const input = request.method === "POST" ? decodeWorkspaceSession(await request.text()) : Option.none()
      if (Option.isNone(input)) {
        return invalidRequest("Invalid workspace session request.")
      }
      return json(200, { id: await runtime.createWorkspaceSession(input.value) })
    }
    if (pathname === PROJECT_THREADS_PATH) {
      if (request.method === "GET") {
        const projectID = new URL(request.url).searchParams.get("projectID") ?? ""
        if (!projectID) {
          return invalidRequest("Missing projectID.")
        }
        const threads = runtime.listProjectThreads ? await runtime.listProjectThreads(projectID) : []
        const response = json(200, threads)
        if (request.headers.get("x-bwf-sync") === "1") response.headers.set("x-bwf-sync", "1")
        return response
      }
      return invalidRequest("Method not allowed.", 405)
    }
    if (new URL(request.url).pathname === PROJECT_THREAD_STEER_PATH && request.method === "POST") {
      const input = decodeSteerProjectThread(await request.text())
      if (Option.isNone(input)) {
        return invalidRequest("Invalid project thread steer request.")
      }
      if (!runtime.steerProjectThread) {
        return notEnabled("Project threads are not enabled.")
      }
      const ok = await runtime.steerProjectThread(input.value)
      if (!ok) return notFound("Thread not found in this project.")
      return json(200, { ok: true, sessionID: input.value.sessionID })
    }
    if (new URL(request.url).pathname === PROJECT_THREAD_STOP_PATH && request.method === "POST") {
      const input = decodeStopProjectThread(await request.text())
      if (Option.isNone(input)) {
        return invalidRequest("Invalid project thread stop request.")
      }
      if (!runtime.stopProjectThread) {
        return notEnabled("Project threads are not enabled.")
      }
      const ok = await runtime.stopProjectThread(input.value)
      if (!ok) return notFound("Thread not found in this project.")
      return json(200, { ok: true, sessionID: input.value.sessionID })
    }
    if (new URL(request.url).pathname === PROJECT_THREAD_SIDE_QUERY_PATH && request.method === "POST") {
      const input = decodeSideQueryProjectThread(await request.text())
      if (Option.isNone(input)) {
        return invalidRequest("Invalid project thread side-query request.")
      }
      if (!runtime.sideQueryProjectThread) {
        return notEnabled("Project threads are not enabled.")
      }
      const result = await runtime.sideQueryProjectThread(input.value)
      if (!result) return notFound("Thread not found in this project.")
      return json(200, result)
    }
    if (new URL(request.url).pathname === SESSION_WAKE_PATH && request.method === "POST") {
      const input = decodeSessionWake(await request.text())
      if (Option.isNone(input)) {
        return invalidRequest("Invalid session wake request.")
      }
      if (!runtime.wakeSession) {
        return notEnabled("Session wake is not enabled.")
      }
      this.activeUserID = input.value.userID
      await runtime.wakeSession(input.value)
      return json(200, { ok: true })
    }
    if (pathname === COORDINATOR_SESSION_PATH) {
      if (request.method === "PATCH") {
        const input = decodeCoordinatorSessionSync(await request.text())
        if (Option.isNone(input)) {
          return invalidRequest("Invalid coordinator sync request.")
        }
        if (runtime.syncCoordinatorSession) {
          await runtime.syncCoordinatorSession(input.value)
        }
        return json(200, { ok: true })
      }
      const input = request.method === "POST" ? decodeCoordinatorSession(await request.text()) : Option.none()
      if (Option.isNone(input)) {
        return invalidRequest("Invalid coordinator session request.")
      }
      if (!runtime.createCoordinatorSession) {
        return notEnabled("Coordinator sessions are not enabled.")
      }
      return json(200, { id: await runtime.createCoordinatorSession(input.value) })
    }
    const agentCliRunnerResponse = await routeAgentCliRunnerRequest(
      this.env.AGENT_CLI_RUNNER,
      tenantOpt.value,
      request,
      this.activeCliAccounts,
    )
    if (agentCliRunnerResponse) return agentCliRunnerResponse
    if (request.method === "POST") {
      const actorID = request.headers.get("x-bwf-user-id")
      if (actorID && actorID.length > 0) this.activeUserID = actorID
    }
    const located = await this.locate(runtime, request)
    this.panels ??= this.makePanels(runtime, tenantOpt.value)
    const panel = await this.panels.route(located)
    if (panel) return panel
    const work = await this.work?.route(located)
    if (work) return work
    const response = await runtime.fetch(located)
    if (pathname === "/api/info" && response.ok) return withTerminals(response)
    if (pathname === "/api/event") {
      const user = decodeUserID(request.headers.get("x-bwf-user-id"))
      if (Option.isSome(user) && (await MemberGate.blocked(this.ctx.storage, user.value))) {
        await response.body?.cancel()
        return new Response(null, { status: 503 })
      }
      if (Option.isSome(user) && (await MemberGate.fence(this.ctx.storage, user.value, request))) {
        await response.body?.cancel()
        return new Response(null, { status: 403 })
      }
    }
    const streamed =
      pathname === "/api/event" ? this.streamBuffer.wrap(request, this.panels.events(request, response)) : response
    return endWhenReplaced(streamed, this.ctx.storage)
  }

  private makePanels(runtime: OpenCodeWorkerdHandler, tenantID: Tenant.ID): SandboxPanels {
    const namespace = this.env.APP_SANDBOX
    return new SandboxPanels({
      storage: this.ctx.storage,
      sandbox: (workspaceID) => namespace.get(namespace.idFromName(AgentSandbox.sandboxID(tenantID, workspaceID))),
      directoryWorkspace: async (request) => request.headers.get(WORKSPACE_HEADER) ?? undefined,
      sessionWorkspace: async (sessionID) => {
        const session = decodeSessionID(sessionID)
        return Option.isSome(session) ? runtime.sessionWorkspace(session.value) : undefined
      },
      touch: (workspaceID) => touchSandbox(runtime, workspaceID),
    })
  }

  private makeChannelWork(tenantID: Tenant.ID): ChannelWork {
    const namespace = this.env.APP_SANDBOX
    return new ChannelWork({
      storage: this.ctx.storage,
      sandbox: (workspaceID) => namespace.get(namespace.idFromName(AgentSandbox.sandboxID(tenantID, workspaceID))),
      sessionWorkspace: async (sessionID) => {
        const session = decodeSessionID(sessionID)
        return Option.isSome(session) ? (await this.ensureBooted(tenantID)).sessionWorkspace(session.value) : undefined
      },
      touch: async (workspaceID) => touchSandbox(await this.ensureBooted(tenantID), workspaceID),
      announce: (type, data) => this.panels?.announce(type, data),
    })
  }

  /**
   * Names the sandbox workspace a location request is about. OpenCode's API takes only a directory, which it would look
   * up on the Durable Object itself, where there are no files; our patch to `@opencode/server` reads this header.
   */
  private async locate(runtime: OpenCodeWorkerdHandler, request: Request): Promise<Request> {
    const headers = new Headers(request.headers)
    headers.delete(WORKSPACE_HEADER)
    const directory =
      new URL(request.url).searchParams.get("location[directory]") ||
      decodeDirectoryHeader(request.headers.get("x-opencode-directory") ?? "")
    // Channels made before each had its own directory all work in the sandbox root.
    const workspaceID =
      AgentSandbox.workspaceAt(directory) ??
      (directory === AgentSandbox.ROOT ? await runtime.directoryWorkspace(directory) : undefined)
    if (workspaceID) headers.set(WORKSPACE_HEADER, workspaceID)
    return new Request(request, { headers })
  }

  /** Alarm ownership belongs exclusively to OpenCode's idle workspace suspension scheduler. */
  async alarm(): Promise<void> {
    if (!this.handler) return
    await this.handler.alarm()
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.handler?.webSocketMessage(ws, message)
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    this.handler?.webSocketClose(ws, code, reason, wasClean)
  }

  webSocketError(ws: WebSocket, cause: unknown): void {
    this.handler?.webSocketError(ws, cause)
  }
}

export default {
  fetch(): Response {
    return new Response(JSON.stringify({ service: "bwf-tenant-opencode", ok: true }), {
      headers: { "content-type": "application/json" },
    })
  },
}
