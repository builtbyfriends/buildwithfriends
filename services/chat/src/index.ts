import { AttentionShortcuts } from "@bwf/core/attention/shortcuts"
import { IssueStore } from "./issue/store.js"
import { LinearClient } from "./linear/client.js"
import { LinearDocuments } from "./linear/documents.js"
import { LinearStore } from "./linear/store.js"
import { LinearSync } from "./linear/sync.js"
import { MemberGate } from "@bwf/core/gateway/member-gate"
import { Rbac } from "@bwf/core/policy/rbac"
import { ProjectStore } from "@bwf/core/project/store"
import { SearchEngine } from "@bwf/core/search/engine"
import { SocialEngine } from "@bwf/core/social/engine"
import { SocialRecovery } from "./social/recovery.js"
import { Attention } from "@bwf/schema/attention"
import { BwfError } from "@bwf/schema/error"
import {
  HubInternalPaths,
  hubInternalUrl,
  OpenCodeInternalPaths,
  opencodeInternalUrl,
  opencodeSessionPromptUrl,
  SocialInternalPaths,
} from "@bwf/protocol/internal/do-rpc"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"
import {
  fanInBoardCard,
  fanInClaimUpdate,
  fanInClearUserClaims,
  fanInDecision,
  fanInIssue,
  fanInMention,
  fanInSpacePoke,
  fanInRoomStatus,
  fanInThreadChecklist,
  fanInThreadStatus,
  isTenantScopedDedupKey,
  pushAttentionToUsers,
} from "./attention-fanin.js"
import { handleHandoffRoute } from "./handoff-routes.js"
import { handleIssueInternalRoute, handleIssuePublicRoute } from "./issue-routes.js"
import type { IssueRouteHooks } from "./issue-routes.js"
import { linearDirectory } from "./linear-directory.js"
import { handleLinearRoute } from "./linear-routes.js"
import { handleMcpInternalRoute } from "./mcp-routes.js"
import { decodeStoredReply, handleOutboundRoute } from "./outbound-routes.js"
import { handleProjectInternalRoute, handleProjectPublicRoute } from "./project-routes.js"
import { handleStagingRoute } from "./staging-routes.js"
import type {
  ProjectChangedResource,
  ProjectRouteHooks,
  ProjectThreadSideQueryResult,
  SessionWakeInput,
} from "./project-routes.js"
import {
  allAttachments,
  broadcastEvents,
  broadcastPresence,
  canReceive,
  deleteChannel,
  handleSocketClose,
  handleSocketMessage,
  handleVoiceInternalRoute,
  notifyChannelCreated,
  sendChat,
  notifyChannelUpdated,
  sendInitialSnapshot,
  syncChannelSession,
  syncMemberAccess,
  readAttachment,
} from "./protocol.js"
import type { SocialHost, SocialSocket } from "./protocol.js"

import { TenantBlobStore } from "@bwf/core/storage/r2-blob-store"
import { handleMediaRoute, makeMediaObjectBucket } from "./media-routes.js"
import type { MediaR2BucketBinding } from "./media-routes.js"

interface FetchableBinding {
  fetch(request: Request): Promise<Response>
}

interface DurableObjectBinding {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): FetchableBinding
}

type SocialHttpError =
  | BwfError.InvalidRequestError
  | BwfError.UnauthorizedError
  | BwfError.ForbiddenError
  | BwfError.NotFoundError
  | BwfError.ServiceUnavailableError

function jsonError(status: number, error: SocialHttpError): Response {
  return new Response(JSON.stringify(error), {
    status,
    headers: { "content-type": "application/json" },
  })
}

interface IssuesChangedEvent {
  type: "issues.changed"
  syncSeq: number
  issueID?: string
  projectID?: string
}

type OutboundAuditPayload = {
  dispatched: boolean
  executed_at: number
  actor_user_id: string
  action_kind: string
  target_provider: string | null
  error?: string
  status?: number
}

function toUrgencyLevel(value: number): Attention.UrgencyLevel {
  return value === 2 || value === 5 || value === 7 || value === 9 ? value : 5
}

export interface SocialEnv {
  readonly SOCIAL_TENANT: DurableObjectBinding
  readonly OPENCODE_TENANT: DurableObjectBinding
  readonly TENANT_BLOBS?: MediaR2BucketBinding
  readonly VOICE_SIGNING_SECRET?: string
  readonly USER_HUB?: DurableObjectBinding
  readonly MCP_SIGNING_SECRET?: string
  readonly HYPERDRIVE?: { readonly connectionString: string }
  /** The BWF app in Linear. Without it, a space connects with an API key only. */
  readonly LINEAR_CLIENT_ID?: string
  readonly LINEAR_CLIENT_SECRET?: string
  readonly LINEAR_API_URL?: string
}

interface DurableObjectContext {
  readonly id: { toString(): string; readonly name?: string }
  readonly storage: MemberGate.Storage & {
    readonly sql: SocialEngine.SqlStorageAdapter
    readonly transactionSync?: <T>(fn: () => T) => T
    readonly setAlarm?: (scheduledTime: number | Date) => Promise<void>
    readonly deleteAlarm?: () => Promise<void>
  }
  blockConcurrencyWhile(callback: () => Promise<void>): Promise<void>
  waitUntil?(promise: Promise<unknown>): void
  acceptWebSocket(ws: SocialSocket): void
  getWebSockets(): Array<SocialSocket>
}

const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const decodeUserID = Schema.decodeUnknownOption(User.ID)
const decodeRole = Schema.decodeUnknownOption(Tenant.Role)
const decodeChannelID = Schema.decodeUnknownOption(Channel.ID)
const decodeBindSessionPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      openCodeSessionID: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeChannelCreatedPayload = Schema.decodeUnknownOption(Schema.fromJsonString(Channel.Info))
const decodeMemberSyncPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      role: Schema.NullOr(Tenant.Role),
    }),
  ),
)
const decodeAttentionClaimPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      dedupKey: Schema.String.check(Schema.isNonEmpty()),
      claimed: Schema.Boolean,
      sourceKind: Schema.optional(Attention.SourceKind),
      title: Schema.optional(Schema.String),
      projectID: Schema.optional(Schema.NullOr(Schema.String)),
      threadID: Schema.optional(Schema.NullOr(Schema.String)),
      decisionID: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
)
const decodeSpaceTriageConfigUpdate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      api_key: Schema.optional(Schema.NullOr(Schema.String)),
      base_url: Schema.optional(Schema.NullOr(Schema.String)),
      model: Schema.optional(Schema.NullOr(Schema.String)),
      updated_by: Schema.optional(Schema.String),
    }),
  ),
)
const decodeSpaceTriageRemember = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      project_id: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      rule_line: Schema.String.check(Schema.isNonEmpty()),
      updated_by: Schema.String.check(Schema.isNonEmpty()),
    }),
  ),
)
const decodeAttentionUpsert = Schema.decodeUnknownOption(Schema.fromJsonString(Attention.UpsertInput))
const decodeAttentionItem = Schema.decodeUnknownOption(Attention.Item)
const decodeAttentionClaimByID = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ claimed: Schema.optional(Schema.Boolean) })),
)
const SearchKindSchema = Schema.Literals([
  "channel",
  "project",
  "issue",
  "decision",
  "memory",
  "member",
  "attention",
  "message",
  "room_message",
  "issue_comment",
  "media",
  "thread",
])
const decodeSearchQuery = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      kinds: Schema.optional(Schema.Array(SearchKindSchema)),
      scopeID: Schema.optional(Schema.String),
      author: Schema.optional(Schema.String),
      after: Schema.optional(Schema.Number),
      before: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
      offset: Schema.optional(Schema.Number),
      searchID: Schema.optional(Schema.String),
      now: Schema.optional(Schema.Number),
    }),
  ),
)

function decodeHeaderValue(raw: string | null): string | undefined {
  if (raw === null) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const SOCIAL_SCHEMA_VERSION = "2"

export function ensureSocialDoSchema(sql: SocialEngine.SqlStorageAdapter) {
  try {
    const current = sql
      .exec<{ readonly value: string }>(`SELECT value FROM social_meta WHERE key = 'schema_version' LIMIT 1`)
      .toArray()[0]?.value
    if (current === SOCIAL_SCHEMA_VERSION) return
  } catch {
    // Fresh DO without social_meta yet — run full migrations below.
  }
  SocialEngine.migrateSocialSchema(sql)
  ProjectStore.migrateProjectSchema(sql)
  IssueStore.migrateIssueSchema(sql)
  LinearStore.migrate(sql)
  LinearDocuments.migrate(sql)
  SearchEngine.migrateSearchSchema(sql, "social")
  sql.exec(
    `INSERT INTO social_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    SOCIAL_SCHEMA_VERSION,
  )
}

export class TenantSocialDO {
  readonly ctx: DurableObjectContext
  readonly env: SocialEnv
  private readonly sql: SocialEngine.SqlStorageAdapter & { readonly transactionSync?: <T>(fn: () => T) => T }
  private readonly fallbackBucket = TenantBlobStore.memoryObjectBucket()
  private readonly linearMemory: LinearSync.Memory = { openedAt: new Map() }

  constructor(ctx: DurableObjectContext, env: SocialEnv) {
    this.ctx = ctx
    this.env = env
    this.sql = {
      exec: (query, ...bindings) => this.ctx.storage.sql.exec(query, ...bindings),
      ...(this.ctx.storage.transactionSync
        ? {
            transactionSync: <T>(fn: () => T): T =>
              this.ctx.storage.transactionSync ? this.ctx.storage.transactionSync(fn) : fn(),
          }
        : null),
    }
    void ctx.blockConcurrencyWhile(async () => {
      ensureSocialDoSchema(this.sql)
    })
  }

  private mediaBucket(): TenantBlobStore.ObjectBucket {
    return this.env.TENANT_BLOBS ? makeMediaObjectBucket(this.env.TENANT_BLOBS) : this.fallbackBucket
  }

  private hostFor(tenantID: Tenant.ID): SocialHost {
    return {
      tenantID,
      sql: this.sql,
      getSockets: () => this.ctx.getWebSockets(),
      waitUntil: this.ctx.waitUntil ? (promise) => this.ctx.waitUntil?.(promise) : undefined,
      dispatchAgentPrompt: async (sessionID, payload) => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        const res = await stub.fetch(
          new Request(opencodeSessionPromptUrl(sessionID), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bwf-tenant-id": tenantID,
            },
            body: JSON.stringify(payload),
          }),
        )
        if (!res.ok) {
          throw new Error(`Agent dispatch failed (${res.status}).`)
        }
      },
      onMention: (channelID, message, mentionedUserID) =>
        fanInMention(this.env.USER_HUB, this.sql, tenantID, channelID, message, mentionedUserID),
      onSpacePoke: (input) => fanInSpacePoke(this.env.USER_HUB, this.sql, tenantID, input),
      onAttentionClaim: (input) => fanInClaimUpdate(this.env.USER_HUB, this.sql, tenantID, input),
      onUserDisconnected: (userID) => fanInClearUserClaims(this.env.USER_HUB, this.sql, tenantID, userID),
    }
  }

  private resolveTenantID(request?: Request): Tenant.ID | undefined {
    const fromHeader = request?.headers.get("x-bwf-tenant-id")
    const candidate = fromHeader ?? this.ctx.id.name ?? SocialEngine.getTenantID(this.sql)
    if (!candidate) return undefined
    const parsed = decodeTenantID(candidate.toLowerCase())
    return Option.isSome(parsed) ? parsed.value : undefined
  }

  // The runtime does not always pass the object's name to socket events, so each
  // socket carries the tenant it was opened for.
  private socketTenantID(ws: SocialSocket): Tenant.ID | undefined {
    return readAttachment(ws)?.tenantID ?? this.resolveTenantID()
  }

  private linearHost(tenantID: Tenant.ID): LinearSync.Host | undefined {
    const { HYPERDRIVE, LINEAR_API_URL, LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, OPENCODE_TENANT } = this.env
    if (!HYPERDRIVE) return undefined
    const changed = (type: "inventory.changed" | "linear.changed") => {
      broadcastEvents(this.hostFor(tenantID), [{ type }])
    }
    return {
      sql: this.sql,
      endpoint: { url: LINEAR_API_URL ?? LinearClient.API_URL, fetch: (request) => fetch(request) },
      clientID: LINEAR_CLIENT_ID || undefined,
      clientSecret: LINEAR_CLIENT_SECRET || undefined,
      directory: linearDirectory({
        tenantID,
        connectionString: HYPERDRIVE.connectionString,
        askOpenCode: (request) =>
          OPENCODE_TENANT.get(OPENCODE_TENANT.idFromName(tenantID.toLowerCase())).fetch(request),
      }),
      memory: this.linearMemory,
      online: () => this.ctx.getWebSockets().length > 0,
      issuesChanged: () => this.broadcastIssuesChanged(IssueStore.getHeadSeq(this.sql)),
      projectsChanged: () => changed("inventory.changed"),
      documentsChanged: (projectID) => this.broadcastProjectChanged(projectID, "documents"),
      statusChanged: () => changed("linear.changed"),
    }
  }

  /** Has Linear hear of a change here, a moment later so that quick edits go together. */
  private wakeLinear(delay = 1_000): void {
    if (LinearSync.wake(this.sql, Date.now() + delay)) void this.syncAlarm()
  }

  private async syncAlarm(): Promise<void> {
    const due = [ProjectStore.nextScheduledAlarmAt(this.sql), LinearStore.connection(this.sql)?.nextAt].filter(
      (at) => at !== undefined,
    )
    const nextAlarm = due.length > 0 ? Math.min(...due) : undefined
    if (nextAlarm !== undefined && this.ctx.storage.setAlarm) {
      await this.ctx.storage.setAlarm(nextAlarm)
      return
    }
    if (nextAlarm === undefined && this.ctx.storage.deleteAlarm) {
      await this.ctx.storage.deleteAlarm()
    }
  }

  private async executeDueOutboundActions(
    tenantID: Tenant.ID | undefined,
    now = Date.now(),
  ): Promise<ReadonlyArray<ProjectStore.PendingOutboundAction>> {
    const due = ProjectStore.claimDueOutboundActions(this.sql, now)
    if (due.length === 0) return []
    const host = tenantID ? this.hostFor(tenantID) : undefined
    for (const action of due) {
      const executedAt = action.executedAt ?? now
      const auditPayload: OutboundAuditPayload = {
        dispatched: true,
        executed_at: executedAt,
        actor_user_id: action.actorUserID,
        action_kind: action.actionKind,
        target_provider: action.targetProvider ?? null,
      }
      if (action.actionKind === "reply") {
        const failure = tenantID
          ? await this.deliverReply(tenantID, action).catch((cause: unknown) =>
              cause instanceof Error ? cause.message : "The reply could not be delivered.",
            )
          : "The space is unknown."
        auditPayload.dispatched = failure === undefined
        if (failure !== undefined) auditPayload.error = failure
      }
      const auditJSON = ProjectStore.recordOutboundAuditResult(
        this.sql,
        action.id,
        auditPayload,
        action.claimedAt,
        executedAt,
      )
      if (auditJSON !== null && host) {
        broadcastEvents(host, [
          {
            type: "outbound.executed",
            id: action.id,
            tenant_id: action.tenantID,
            actor_user_id: action.actorUserID,
            action_kind: action.actionKind,
            executed_at: executedAt,
            audit_result_json: auditJSON,
            attention_id: action.attentionID ?? null,
          },
        ])
      }
    }
    return due
  }

  /** Sends a reply whose undo time is over. Gives back why it could not. */
  private async deliverReply(
    tenantID: Tenant.ID,
    action: ProjectStore.PendingOutboundAction,
  ): Promise<string | undefined> {
    const stored = decodeStoredReply(action.payloadJSON)
    const userID = decodeUserID(action.actorUserID)
    // Nothing outside of the space is connected yet.
    if (action.actionKind !== "reply" || Option.isNone(stored) || Option.isNone(userID) || !action.threadID) {
      return "The reply has no destination."
    }
    const { text, project_id: projectID, author } = stored.value
    const failure = await this.deliverText(tenantID, userID.value, author, action, text, projectID)
    if (action.attentionID) {
      // A reply that failed stays with its item, so that nothing the person wrote is lost.
      const change: Attention.ActionInput =
        failure !== undefined
          ? { id: action.attentionID, action: "set_draft", draft_text: text }
          : projectID
            ? { id: action.attentionID, action: "set_bucket", bucket: "in_progress" }
            : { id: action.attentionID, action: "archive" }
      await this.env.USER_HUB?.get(this.env.USER_HUB.idFromName(userID.value)).fetch(
        new Request(hubInternalUrl(HubInternalPaths.attentionAction), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(change),
        }),
      )
    }
    return failure
  }

  private async deliverText(
    tenantID: Tenant.ID,
    userID: User.ID,
    author: { readonly name: string; readonly avatar_url?: string | undefined; readonly role: Tenant.Role },
    action: ProjectStore.PendingOutboundAction,
    text: string,
    projectID: string | undefined,
  ): Promise<string | undefined> {
    if (!SocialEngine.isMember(this.sql, userID)) return "You are no longer in this space."
    if (projectID) {
      // An item names its thread, or the session of the coordinator, which has no thread.
      const thread = ProjectStore.getThreadChecklist(this.sql, projectID, action.threadID ?? "")
      const sent = await this.projectHooks(tenantID).steerProjectThread?.({
        projectID,
        sessionID: thread?.sessionID ?? action.threadID ?? "",
        note: text,
        authorUserID: userID,
      })
      return sent ? undefined : "The thread is not there any more."
    }
    const channelID = decodeChannelID(action.threadID)
    if (Option.isNone(channelID)) return "The channel is not there any more."
    let refused: string | undefined
    const chatActor = author.avatar_url
      ? { userID, name: author.name, role: author.role, avatarURL: author.avatar_url }
      : { userID, name: author.name, role: author.role }
    await sendChat(
      this.hostFor(tenantID),
      chatActor,
      { channelID: channelID.value, body: text, clientMessageID: action.id },
      (events) => {
        for (const event of events)
          if (event.type === "chat.error" && event.kind === "delivery") refused = event.message
      },
    )
    return refused
  }

  private broadcastProjectChanged(projectID: string, resource: ProjectChangedResource): void {
    const frame = JSON.stringify({
      events: [{ type: "project.changed", projectID, resource }],
    })
    this.ctx.getWebSockets().forEach((socket) => {
      if (!canReceive(socket)) return
      try {
        socket.send(frame)
      } catch {
        // Ignore closing sockets so remaining members still receive live project updates.
      }
    })
  }

  private broadcastIssuesChanged(syncSeq: number, issueID?: string, projectID?: string): void {
    const event: IssuesChangedEvent = {
      type: "issues.changed",
      syncSeq,
    }
    if (issueID !== undefined) event.issueID = issueID
    if (projectID !== undefined) event.projectID = projectID
    const frame = JSON.stringify({
      type: "events",
      events: [event],
    })
    this.ctx.getWebSockets().forEach((socket) => {
      if (!canReceive(socket)) return
      try {
        socket.send(frame)
      } catch {
        // Ignore closing sockets so remaining members still receive live issue updates.
      }
    })
  }

  private issueHooks(tenantID: Tenant.ID): IssueRouteHooks {
    return {
      notifyIssuesChanged: (syncSeq, issueID, projectID) => {
        this.broadcastIssuesChanged(syncSeq, issueID, projectID)
        this.wakeLinear()
      },
      onIssueOpened: (issueID) => {
        if (LinearSync.opened(this.sql, this.linearMemory, issueID, Date.now())) void this.syncAlarm()
      },
      keyPrefix: LinearStore.connection(this.sql)?.team?.key,
      onIssueChanged: (issue) => fanInIssue(this.env.USER_HUB, this.sql, tenantID, issue),
    }
  }

  private projectHooks(tenantID: Tenant.ID): ProjectRouteHooks {
    return {
      armAlarm: () => this.syncAlarm(),
      notifyProjectChanged: (projectID: string, resource: ProjectChangedResource) => {
        this.broadcastProjectChanged(projectID, resource)
      },
      listProjectThreads: async (projectID: string, sync: boolean) => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        const headers = new Headers({ "x-bwf-tenant-id": tenantID })
        if (sync) headers.set("x-bwf-sync", "1")
        const res = await stub.fetch(
          new Request(opencodeInternalUrl(OpenCodeInternalPaths.projectThreads, { projectID }), {
            method: "GET",
            headers,
          }),
        )
        // An older OpenCode owner only returned the first session page.
        if (!res.ok || (sync && res.headers.get("x-bwf-sync") !== "1")) return "unavailable" as const
        return await res.json<ReadonlyArray<ProjectStore.ProjectThreadSummary>>()
      },
      steerProjectThread: async (input: {
        readonly projectID: string
        readonly sessionID: string
        readonly note: string
        readonly authorUserID: string
      }): Promise<boolean> => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        const res = await stub.fetch(
          new Request(opencodeInternalUrl(OpenCodeInternalPaths.projectThreadsSteer), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bwf-tenant-id": tenantID,
            },
            body: JSON.stringify(input),
          }),
        )
        return res.ok
      },
      stopProjectThread: async (input: {
        readonly projectID: string
        readonly sessionID: string
      }): Promise<boolean> => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        const res = await stub.fetch(
          new Request(opencodeInternalUrl(OpenCodeInternalPaths.projectThreadsStop), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bwf-tenant-id": tenantID,
            },
            body: JSON.stringify(input),
          }),
        )
        return res.ok
      },
      sideQueryProjectThread: async (input: {
        readonly projectID: string
        readonly sessionID: string
        readonly question: string
        readonly from: string
      }): Promise<ProjectThreadSideQueryResult | undefined> => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        const res = await stub.fetch(
          new Request(opencodeInternalUrl(OpenCodeInternalPaths.projectThreadsSideQuery), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bwf-tenant-id": tenantID,
            },
            body: JSON.stringify(input),
          }),
        )
        if (!res.ok) return undefined
        return await res.json<ProjectThreadSideQueryResult>()
      },
      wakeSession: async (input: SessionWakeInput) => {
        const stub = this.env.OPENCODE_TENANT.get(this.env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase()))
        await stub.fetch(
          new Request(opencodeInternalUrl(OpenCodeInternalPaths.sessionWake), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bwf-tenant-id": tenantID,
            },
            body: JSON.stringify(input),
          }),
        )
      },
      onDecisionChanged: (decision) => fanInDecision(this.env.USER_HUB, this.sql, tenantID, decision),
      onBoardCardChanged: (card) => fanInBoardCard(this.env.USER_HUB, this.sql, tenantID, card),
      onThreadChecklistChanged: (checklist, status) =>
        fanInThreadChecklist(this.env.USER_HUB, this.sql, tenantID, checklist, status),
      onRoomStatusChanged: (status) => fanInRoomStatus(this.env.USER_HUB, this.sql, tenantID, status),
      onThreadStatusChanged: (input) => fanInThreadStatus(this.env.USER_HUB, this.sql, tenantID, input),
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    try {
      const expired = ProjectStore.expireDueDecisions(this.sql, now)
      const projectIDs = new Set(expired.map((decision) => decision.projectID))
      projectIDs.forEach((projectID) => this.broadcastProjectChanged(projectID, "decisions"))
      const tenantID = this.resolveTenantID()
      if (tenantID && expired.length > 0) {
        await Promise.allSettled(
          expired.map((decision) => fanInDecision(this.env.USER_HUB, this.sql, tenantID, decision)),
        )
      }
      const expiredMcp = ProjectStore.expireDueMcpDecisions(this.sql, now)
      if (tenantID && expiredMcp.length > 0) {
        const members = SocialEngine.listMemberIDs(this.sql)
        await Promise.allSettled(
          expiredMcp.map((decision) =>
            pushAttentionToUsers(
              this.env.USER_HUB,
              members.length > 0 ? members : [User.ID.make(decision.ownerUserID)],
              {
                actor: "agent",
                epoch: now,
                item: {
                  dedup_key: decision.dedupKey,
                  source_kind: "decision",
                  source_provider: "mcp",
                  space_id: tenantID,
                  decision_id: decision.id,
                  bucket: "done",
                  urgency: toUrgencyLevel(decision.urgency),
                  title: decision.title,
                  summary_context: "Decision expired.",
                  options_json: decision.optionsJSON,
                  hidden: false,
                  expires_at: decision.expiresAt,
                },
              },
            ),
          ),
        )
      }
      await this.executeDueOutboundActions(tenantID, now)
      const linear = tenantID && this.linearHost(tenantID)
      if (linear) await LinearSync.run(linear)
    } finally {
      await this.syncAlarm()
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const tenantID = this.resolveTenantID(request)
    if (!tenantID) {
      return jsonError(400, new BwfError.InvalidRequestError({ message: "Missing tenant scope." }))
    }
    SocialEngine.setTenantID(this.sql, tenantID)
    const actorUserID = decodeUserID(request.headers.get("x-bwf-user-id"))
    const actorRole = decodeRole(request.headers.get("x-bwf-tenant-role"))
    if (Option.isSome(actorUserID) && Option.isSome(actorRole)) {
      SocialEngine.upsertMember(
        this.sql,
        actorUserID.value,
        actorRole.value,
        decodeHeaderValue(request.headers.get("x-bwf-user-name")),
      )
    }

    if (url.pathname === "/heads" || url.pathname.startsWith("/sync/")) {
      if (request.headers.get("x-bwf-sync") !== "1") return new Response(null, { status: 404 })
      const user = decodeUserID(request.headers.get("x-bwf-user-id"))
      const role = decodeRole(request.headers.get("x-bwf-tenant-role"))
      if (Option.isNone(user) || Option.isNone(role)) return new Response(null, { status: 401 })
      if (await MemberGate.fence(this.ctx.storage, user.value, request)) return new Response(null, { status: 403 })
      if (url.pathname === "/heads") {
        if (request.method !== "GET") return new Response(null, { status: 405 })
        return Response.json(
          { tenantID, userID: user.value, channels: SocialRecovery.heads(this.sql) },
          { headers: { "cache-control": "private, no-store" } },
        )
      }
      const channel = decodeChannelID(url.pathname.slice("/sync/".length))
      if (request.method !== "GET" || Option.isNone(channel)) return new Response(null, { status: 400 })
      const cursor = url.searchParams.get("after")
      const match = cursor?.match(/^([a-f0-9]{32}):([0-9]{1,16})$/u)
      if (cursor !== null && cursor !== "head" && (!match || !Number.isSafeInteger(Number(match[2])))) {
        return new Response(null, { status: 400 })
      }
      const afterCursor = match ? { epoch: match[1], head: Number(match[2]) } : undefined
      const after = afterCursor ?? (cursor === "head" ? "head" : undefined)
      const through = url.searchParams.get("alertsThrough")
      if (through !== null && (!afterCursor || !Number.isSafeInteger(Number(through)))) {
        return new Response(null, { status: 400 })
      }
      const result =
        through !== null && afterCursor
          ? SocialRecovery.alerts(this.sql, channel.value, afterCursor, Number(through))
          : SocialRecovery.read(this.sql, channel.value, after)
      if (!result) return new Response(null, { status: 409 })
      const page: Channel.Recovery = {
        userID: user.value,
        tenantID,
        channelID: channel.value,
        ...result,
      }
      return Response.json(page, { headers: { "cache-control": "private, no-store" } })
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.acceptHibernatableSocket(request, tenantID)
    }

    const mediaResponse = await handleMediaRoute({
      sql: this.sql,
      tenantID,
      bucket: this.mediaBucket(),
      request,
      url,
      actorUserID,
      actorRole,
    })
    if (mediaResponse) return mediaResponse

    if (request.method === "GET" && url.pathname === "/shortcuts/prompt") {
      const os = AttentionShortcuts.normalizeOS(url.searchParams.get("os"))
      return new Response(
        JSON.stringify({
          os,
          prompt: AttentionShortcuts.keysForAgents(os),
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )
    }

    if (request.method === "POST" && url.pathname === "/leave") {
      if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
        return jsonError(401, new BwfError.UnauthorizedError({ message: "Missing actor headers." }))
      }
      await syncMemberAccess(this.hostFor(tenantID), actorUserID.value, null)
      if (this.env.USER_HUB) {
        const stub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName(actorUserID.value))
        await stub.fetch(
          new Request("https://hub.internal/internal/publish", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              payloads: [{ type: "tenant.left", tenantID, reason: "removed" }],
            }),
          }),
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          tenant_id: tenantID,
          user_id: actorUserID.value,
          reason: "removed",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )
    }

    if (request.method === "POST" && url.pathname === "/attention/upsert") {
      if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
        return jsonError(401, new BwfError.UnauthorizedError({ message: "Missing actor headers." }))
      }
      if (!Rbac.allows(actorRole.value, "channel.write")) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({
            message: "You do not have permission to upsert attention items in this tenant.",
          }),
        )
      }
      const upsertOpt = decodeAttentionUpsert(await request.text())
      if (Option.isNone(upsertOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid attention upsert payload." }))
      }
      if (!this.env.USER_HUB) {
        return jsonError(503, new BwfError.ServiceUnavailableError({ message: "User hub binding is unavailable." }))
      }
      const enforced: Attention.UpsertInput = {
        ...upsertOpt.value,
        item: {
          ...upsertOpt.value.item,
          space_id: tenantID,
        },
      }
      const stub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName(actorUserID.value))
      return stub.fetch(
        new Request("https://hub.internal/internal/attention/upsert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(enforced),
        }),
      )
    }

    const claimByIDMatch = request.method === "POST" ? /^\/attention\/([^/]+)\/claim$/u.exec(url.pathname) : null
    if (claimByIDMatch?.[1]) {
      if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
        return jsonError(401, new BwfError.UnauthorizedError({ message: "Missing actor headers." }))
      }
      if (!Rbac.allows(actorRole.value, "channel.write")) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({
            message: "You do not have permission to claim attention items in this tenant.",
          }),
        )
      }
      if (!this.env.USER_HUB) {
        return jsonError(503, new BwfError.ServiceUnavailableError({ message: "User hub binding is unavailable." }))
      }
      const rawBody = await request.text()
      const payloadOpt =
        rawBody.trim().length === 0 ? Option.some({ claimed: true }) : decodeAttentionClaimByID(rawBody)
      if (Option.isNone(payloadOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid attention claim payload." }))
      }
      let attentionID: string
      try {
        attentionID = decodeURIComponent(claimByIDMatch[1])
      } catch {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid attention ID encoding." }))
      }
      const lookupCandidateUsers = [
        actorUserID.value,
        ...SocialEngine.listMemberIDs(this.sql).filter((memberID) => memberID !== actorUserID.value),
      ]
      let existing: Attention.Item | undefined
      let foundCrossTenant = false
      for (const memberID of lookupCandidateUsers) {
        const hubStub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName(memberID))
        const existingRes = await hubStub.fetch(
          new Request(`https://hub.internal/internal/attention/${encodeURIComponent(attentionID)}`, {
            method: "GET",
          }),
        )
        if (!existingRes.ok) continue
        const existingOpt = decodeAttentionItem(await existingRes.json())
        if (Option.isNone(existingOpt)) continue
        if (existingOpt.value.space_id === tenantID) {
          existing = existingOpt.value
          break
        }
        if (memberID === actorUserID.value) {
          foundCrossTenant = true
        }
      }
      if (!existing) {
        if (foundCrossTenant) {
          return jsonError(
            403,
            new BwfError.ForbiddenError({ message: "Attention item does not belong to this tenant." }),
          )
        }
        return jsonError(
          404,
          new BwfError.NotFoundError({ resource: "attention", id: attentionID, message: "Attention item not found." }),
        )
      }
      const claimed = payloadOpt.value.claimed ?? true
      const actorName = decodeHeaderValue(request.headers.get("x-bwf-user-name")) ?? "Member"
      const applied = await fanInClaimUpdate(this.env.USER_HUB, this.sql, tenantID, {
        dedupKey: existing.dedup_key,
        claimed,
        actorUserID: actorUserID.value,
        actorName,
        actorRole: actorRole.value,
        verifiedSpaceOwnership: true,
      })
      if (!applied) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({
            message: "Only the current claimant or a space admin/owner can clear this claim.",
          }),
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          id: existing.id,
          dedup_key: existing.dedup_key,
          claimed_by_user_id: claimed ? actorUserID.value : null,
          claimed_by_name: claimed ? actorName : null,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )
    }

    if (request.method === "POST" && url.pathname === "/attention/claim") {
      if (Option.isNone(actorUserID) || Option.isNone(actorRole)) {
        return jsonError(401, new BwfError.UnauthorizedError({ message: "Missing actor headers." }))
      }
      if (!Rbac.allows(actorRole.value, "channel.write")) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({
            message: "You do not have permission to claim attention items in this tenant.",
          }),
        )
      }
      const payloadOpt = decodeAttentionClaimPayload(await request.text())
      if (Option.isNone(payloadOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid attention claim payload." }))
      }
      if (!isTenantScopedDedupKey(payloadOpt.value.dedupKey, tenantID)) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({ message: "Attention item does not belong to this tenant." }),
        )
      }
      const actorName = decodeHeaderValue(request.headers.get("x-bwf-user-name")) ?? "Member"
      const applied = await fanInClaimUpdate(this.env.USER_HUB, this.sql, tenantID, {
        dedupKey: payloadOpt.value.dedupKey,
        claimed: payloadOpt.value.claimed,
        actorUserID: actorUserID.value,
        actorName,
        actorRole: actorRole.value,
      })
      if (!applied) {
        return jsonError(
          403,
          new BwfError.ForbiddenError({
            message: "Only the current claimant or a space admin/owner can clear this claim.",
          }),
        )
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const outboundResponse = await handleOutboundRoute(
      this.sql,
      tenantID,
      request,
      url.pathname,
      actorUserID,
      actorRole,
      {
        armAlarm: () => this.syncAlarm(),
        broadcastOutbound: (events) => broadcastEvents(this.hostFor(tenantID), events),
        executeDueOutbound: (now) => this.executeDueOutboundActions(tenantID, now),
      },
    )
    if (outboundResponse) return outboundResponse

    const handoffResponse = await handleHandoffRoute(
      this.sql,
      this.env.USER_HUB,
      tenantID,
      request,
      url.pathname,
      actorUserID,
      actorRole,
    )
    if (handoffResponse) return handoffResponse

    const mcpInternal = await handleMcpInternalRoute(
      {
        sql: this.sql,
        userHub: this.env.USER_HUB,
        tenantID,
        signingSecret: this.env.MCP_SIGNING_SECRET?.trim() || undefined,
        armAlarm: () => this.syncAlarm(),
      },
      request,
      url,
    )
    if (mcpInternal) return mcpInternal

    if (request.method === "GET" && url.pathname === "/__bwf_internal__/presence-summary") {
      const host = this.hostFor(tenantID)
      const onlineCount = SocialEngine.onlineUsers(allAttachments(host)).length
      const voiceCounts: Record<string, number> = {}
      SocialEngine.listVoiceRooms(this.sql).forEach((room) => {
        const active = room.members.filter((member) => member.connected).length
        if (active > 0) voiceCounts[room.channelID] = active
      })
      return new Response(JSON.stringify({ onlineCount, voiceCounts }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (url.pathname === "/__bwf_internal__/triage/config" || url.pathname === "/internal/triage/config") {
      if (request.method === "GET") {
        const stored = ProjectStore.getSpaceTriageConfig(this.sql)
        return new Response(
          JSON.stringify({
            scope: "space",
            space_id: tenantID,
            enabled: stored?.enabled ?? true,
            api_key: stored?.apiKey ?? null,
            base_url: stored?.baseURL ?? null,
            model: stored?.model ?? null,
            updated_by: stored?.updatedBy ?? null,
            updated_at: stored?.updatedAt ?? 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (request.method === "PUT") {
        const bodyOpt = decodeSpaceTriageConfigUpdate(await request.text())
        if (Option.isNone(bodyOpt)) {
          return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid space triage config payload." }))
        }
        const saved = ProjectStore.upsertSpaceTriageConfig(this.sql, {
          tenantID,
          enabled: bodyOpt.value.enabled,
          apiKey: bodyOpt.value.api_key,
          baseURL: bodyOpt.value.base_url,
          model: bodyOpt.value.model,
          updatedBy: bodyOpt.value.updated_by ?? request.headers.get("x-bwf-user-id") ?? "member",
        })
        return new Response(
          JSON.stringify({
            scope: "space",
            space_id: saved.tenantID,
            enabled: saved.enabled,
            api_key: saved.apiKey,
            base_url: saved.baseURL,
            model: saved.model,
            updated_by: saved.updatedBy,
            updated_at: saved.updatedAt,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
    }

    if (request.method === "POST" && url.pathname === "/__bwf_internal__/triage/remember") {
      const bodyOpt = decodeSpaceTriageRemember(await request.text())
      if (Option.isNone(bodyOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid triage remember payload." }))
      }
      const projectID = bodyOpt.value.project_id?.trim() || "_space_triage"
      const file = ProjectStore.appendStandingPreferenceRule(this.sql, {
        projectID,
        path: bodyOpt.value.path,
        ruleLine: bodyOpt.value.rule_line,
        updatedBy: bodyOpt.value.updated_by,
      })
      this.broadcastProjectChanged(projectID, "memory")
      return new Response(JSON.stringify({ ok: true, file }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (request.method === "POST" && url.pathname === SocialInternalPaths.search) {
      const parsed = decodeSearchQuery(await request.text())
      if (Option.isNone(parsed)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid search payload." }))
      }
      const result = SearchEngine.queryIndex(this.sql, "social", parsed.value)
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      })
    }

    const hooks = this.projectHooks(tenantID)
    if (request.method === "POST" && url.pathname === "/internal/inventory") {
      broadcastEvents(this.hostFor(tenantID), [{ type: "inventory.changed" }])
      if (LinearStore.patch(this.sql, { projectsChanged: true })) this.wakeLinear()
      return new Response(null, { status: 204 })
    }
    const linear = await handleLinearRoute(
      {
        sql: this.sql,
        host: this.linearHost(tenantID),
        tenantID,
        actor: Option.getOrUndefined(actorUserID),
        role: Option.getOrUndefined(actorRole),
        armAlarm: () => this.syncAlarm(),
      },
      request,
      url,
    )
    if (linear) return linear
    const voiceInternal = await handleVoiceInternalRoute(this.hostFor(tenantID), request, url.pathname)
    if (voiceInternal) return voiceInternal

    const issueHooks = this.issueHooks(tenantID)
    const issueInternal = await handleIssueInternalRoute(this.sql, request, url.pathname, issueHooks)
    if (issueInternal) return issueInternal

    const issuePublic = await handleIssuePublicRoute(this.sql, request, url, issueHooks)
    if (issuePublic) return issuePublic

    const projectInternal = await handleProjectInternalRoute(this.sql, request, url.pathname, hooks)
    if (projectInternal) return projectInternal

    const projectPublic = await handleProjectPublicRoute(this.sql, request, url.pathname, hooks)
    if (projectPublic) return projectPublic

    const stagingResponse = await handleStagingRoute(this.sql, tenantID, request, url.pathname, actorRole, {
      broadcastReset: () => {
        broadcastEvents(this.hostFor(tenantID), [{ type: "inventory.changed" }])
        this.broadcastIssuesChanged(IssueStore.getHeadSeq(this.sql))
      },
      broadcastIssuesChanged: (syncSeq) => {
        this.broadcastIssuesChanged(syncSeq)
      },
      broadcastProjectChanged: (projectID, resource) => {
        this.broadcastProjectChanged(projectID, resource)
      },
    })
    if (stagingResponse) return stagingResponse

    if (request.method === "POST" && url.pathname === "/internal/channels") {
      const rawBody = await request.text()
      const channelOpt = decodeChannelCreatedPayload(rawBody)
      if (Option.isNone(channelOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel payload." }))
      }
      if (channelOpt.value.tenantID !== tenantID) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Channel tenant does not match scope." }))
      }
      notifyChannelCreated(this.hostFor(tenantID), channelOpt.value)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (
      request.method === "POST" &&
      url.pathname.startsWith("/internal/channels/") &&
      url.pathname.endsWith("/bind-session")
    ) {
      const rawChannelID = url.pathname.slice("/internal/channels/".length, -"/bind-session".length)
      const channelOpt = decodeChannelID(rawChannelID)
      if (Option.isNone(channelOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel ID." }))
      }
      const rawBody = await request.text()
      const payloadOpt = decodeBindSessionPayload(rawBody)
      if (Option.isNone(payloadOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid session binding payload." }))
      }
      syncChannelSession(this.hostFor(tenantID), channelOpt.value, payloadOpt.value.openCodeSessionID)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (request.method === "PATCH" && url.pathname.startsWith("/internal/channels/")) {
      const channelIDOpt = decodeChannelID(url.pathname.slice("/internal/channels/".length))
      if (Option.isNone(channelIDOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel ID." }))
      }
      const rawBody = await request.text()
      const channelOpt = decodeChannelCreatedPayload(rawBody)
      if (Option.isNone(channelOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel payload." }))
      }
      if (channelOpt.value.tenantID !== tenantID || channelOpt.value.id !== channelIDOpt.value) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Channel does not match route scope." }))
      }
      notifyChannelUpdated(this.hostFor(tenantID), channelOpt.value)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (request.method === "DELETE" && url.pathname.startsWith("/internal/channels/")) {
      const channelOpt = decodeChannelID(url.pathname.slice("/internal/channels/".length))
      if (Option.isNone(channelOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel ID." }))
      }
      deleteChannel(this.hostFor(tenantID), channelOpt.value)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const member = /^\/internal\/members\/([^/]+)\/(sync|change)$/u.exec(url.pathname)
    if (request.method === "POST" && member) {
      const rawUserID = member[1]
      const userOpt = decodeUserID(rawUserID)
      if (Option.isNone(userOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid user ID." }))
      }
      const rawBody = await request.text()
      const payloadOpt = decodeMemberSyncPayload(rawBody)
      if (Option.isNone(payloadOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid member sync payload." }))
      }
      if (member[2] === "change") {
        return MemberGate.change(this.ctx.storage, userOpt.value, request, (phase) =>
          syncMemberAccess(this.hostFor(tenantID), userOpt.value, payloadOpt.value.role, phase),
        )
      }
      if (await MemberGate.blocked(this.ctx.storage, userOpt.value)) return new Response(null, { status: 503 })
      await syncMemberAccess(this.hostFor(tenantID), userOpt.value, payloadOpt.value.role)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    if (request.method === "GET" && url.pathname.startsWith("/messages/")) {
      const channelOpt = decodeChannelID(url.pathname.slice("/messages/".length))
      if (Option.isNone(channelOpt)) {
        return jsonError(400, new BwfError.InvalidRequestError({ message: "Invalid channel ID." }))
      }
      const limitParam = url.searchParams.get("limit")
      const beforeParam = url.searchParams.get("before")
      const beforeID = url.searchParams.get("beforeID") ?? undefined
      const limit = limitParam ? Number(limitParam) : undefined
      const before = beforeParam ? Number(beforeParam) : undefined
      const cursor =
        before !== undefined && Number.isFinite(before)
          ? beforeID
            ? { createdAt: before, id: beforeID }
            : { createdAt: before }
          : undefined
      if (request.headers.get("x-bwf-sync") === "1") {
        if (
          !cursor?.id ||
          !Number.isSafeInteger(cursor.createdAt) ||
          !limit ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100
        ) {
          return new Response(null, { status: 400 })
        }
        const page = SocialRecovery.earlier(
          this.sql,
          channelOpt.value,
          { createdAt: cursor.createdAt, id: cursor.id },
          limit,
        )
        return Response.json(page, { headers: { "cache-control": "private, no-store" } })
      }
      const messages = SocialEngine.listRecentMessages(
        this.sql,
        channelOpt.value,
        limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined,
        cursor,
      )
      return new Response(JSON.stringify(messages), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "private, no-store" },
      })
    }

    return jsonError(
      404,
      new BwfError.NotFoundError({ resource: "route", id: url.pathname, message: "Social route not found." }),
    )
  }

  private async acceptHibernatableSocket(request: Request, tenantID: Tenant.ID): Promise<Response> {
    const userID = decodeUserID(request.headers.get("x-bwf-user-id"))
    const role = decodeRole(request.headers.get("x-bwf-tenant-role"))
    const name = decodeHeaderValue(request.headers.get("x-bwf-user-name")) ?? "Member"
    const avatarURL = decodeHeaderValue(request.headers.get("x-bwf-user-avatar"))
    if (Option.isNone(userID) || Option.isNone(role)) {
      return jsonError(401, new BwfError.UnauthorizedError({ message: "Missing actor headers." }))
    }
    SocialEngine.setTenantID(this.sql, tenantID)
    SocialEngine.upsertMember(this.sql, userID.value, role.value, name)

    if (await MemberGate.blocked(this.ctx.storage, userID.value)) return new Response(null, { status: 503 })
    if (await MemberGate.fence(this.ctx.storage, userID.value, request)) return new Response(null, { status: 403 })
    const pair = new WebSocketPair()
    const client = pair[0]
    const server: SocialSocket = pair[1]
    this.ctx.acceptWebSocket(server)
    const attachment =
      avatarURL === undefined
        ? {
            tenantID,
            userID: userID.value,
            name,
            role: role.value,
          }
        : {
            tenantID,
            userID: userID.value,
            name,
            role: role.value,
            avatarURL,
          }
    server.serializeAttachment(attachment)
    this.wakeLinear(0)
    const host = this.hostFor(tenantID)
    // Include the newly joined socket in the online list sent to existing members,
    // while sending the complete initial presence + voice-roster snapshot to the new socket.
    broadcastPresence(host, { userID: userID.value, skipRecipient: server })
    sendInitialSnapshot(host, server)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: SocialSocket, message: string | ArrayBuffer): Promise<void> {
    const tenantID = this.socketTenantID(ws)
    if (!tenantID) return
    const text = message instanceof ArrayBuffer ? new TextDecoder().decode(message) : message
    await handleSocketMessage(this.hostFor(tenantID), ws, text)
  }

  async webSocketClose(ws: SocialSocket, code: number): Promise<void> {
    // Hibernatable WebSockets require the owner to reply to a peer close.
    if (ws.readyState === WebSocket.CLOSING && code !== 1006) ws.close()
    const tenantID = this.socketTenantID(ws)
    if (!tenantID) return
    await handleSocketClose(this.hostFor(tenantID), ws)
  }

  async webSocketError(ws: SocialSocket): Promise<void> {
    const tenantID = this.socketTenantID(ws)
    if (!tenantID) return
    await handleSocketClose(this.hostFor(tenantID), ws)
  }
}

async function verifyVoiceSecret(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!provided || !expected) return false
  const encoder = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ])
  const bytesA = new Uint8Array(a)
  const bytesB = new Uint8Array(b)
  const diff = bytesA.reduce((acc, value, index) => acc | (value ^ bytesB[index]), 0)
  return diff === 0
}

export default {
  async fetch(request: Request, env: SocialEnv): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/internal/voice" || url.pathname.startsWith("/internal/voice/")) {
      const authorized = await verifyVoiceSecret(request.headers.get("x-bwf-voice-secret"), env.VOICE_SIGNING_SECRET)
      if (!authorized) {
        return jsonError(401, new BwfError.UnauthorizedError({ message: "Invalid voice signing secret." }))
      }
      const rawTenant = request.headers.get("x-bwf-tenant-id")
      const tenantOpt = rawTenant ? decodeTenantID(rawTenant.toLowerCase()) : Option.none()
      if (Option.isNone(tenantOpt)) {
        return jsonError(
          400,
          new BwfError.InvalidRequestError({ message: "Missing or invalid x-bwf-tenant-id header." }),
        )
      }
      const stub = env.SOCIAL_TENANT.get(env.SOCIAL_TENANT.idFromName(tenantOpt.value))
      return stub.fetch(request)
    }

    return new Response(JSON.stringify({ service: "bwf-tenant-social", ok: true }), {
      headers: { "content-type": "application/json" },
    })
  },
}
