import { AttentionMcp } from "@bwf/core/attention/mcp"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { MemberGate } from "@bwf/core/gateway/member-gate"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { GitHubApp } from "@bwf/core/github/app"
import { BwfApi } from "@bwf/protocol/api"
import { AuthMiddleware, CurrentUser } from "@bwf/protocol/middleware/auth"
import { Attention } from "@bwf/schema/attention"
import { BwfError } from "@bwf/schema/error"
import { Change } from "@bwf/schema/change"
import { Run } from "@bwf/schema/run"
import { Channel } from "@bwf/schema/channel"
import { GitHub } from "@bwf/schema/github"
import { Identifier } from "@bwf/schema/identifier"
import { InviteLink } from "@bwf/schema/invite-link"
import type { Hub } from "@bwf/schema/hub"
import type { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Braid } from "@bwf/schema/braid"
import type { Voice } from "@bwf/schema/voice"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { invalidateMembership } from "./membership-cache.js"
import {
  BraidAiSync,
  BraidUrlPolicy,
  findTenantChange,
  listTenantChanges,
  normalizeBraidUrl,
  resolveTenantBraid,
  tenantBraidClient,
} from "./braid-repos.js"
import { listSources, readSource } from "./source-repos.js"

const USER_UPSERT_TTL_MS = 5 * 60 * 1000
const MAX_UPSERT_CACHE_ENTRIES = 1024
const recentlyUpsertedUsersByStore = new WeakMap<object, Map<string, number>>()

function getUpsertCache(store: object) {
  const existing = recentlyUpsertedUsersByStore.get(store)
  if (existing) return existing
  const created = new Map<string, number>()
  recentlyUpsertedUsersByStore.set(store, created)
  return created
}

function recordUpsertedUser(store: object, cacheKey: string, now: number) {
  const cache = getUpsertCache(store)
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey)
  } else if (cache.size >= MAX_UPSERT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(cacheKey, now)
}

export interface SocialSyncInterface {
  readonly inventoryChanged: (tenantID: Tenant.ID) => Effect.Effect<void>
  readonly unassignProjectIssues?: (tenantID: Tenant.ID, projectID: Project.ID) => Effect.Effect<void>
  readonly syncChannelSession: (
    tenantID: Tenant.ID,
    channelID: Channel.ID,
    openCodeSessionID: string,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly notifyChannelCreated: (
    tenantID: Tenant.ID,
    channel: Channel.Info,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly notifyChannelUpdated: (
    tenantID: Tenant.ID,
    channel: Channel.Info,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly deleteChannel: (
    tenantID: Tenant.ID,
    channelID: Channel.ID,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly syncMemberAccess: (
    tenantID: Tenant.ID,
    userID: User.ID,
    role: Tenant.Role | null,
    id: string,
    phase: MemberGate.Phase,
    deadline?: number,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly readPresenceSummary?: (
    tenantID: Tenant.ID,
    channelID?: Channel.ID,
  ) => Effect.Effect<{ readonly onlineCount: number; readonly inVoiceCount?: number } | undefined>
}

export class SocialSync extends Context.Service<SocialSync, SocialSyncInterface>()("@bwf/SocialSync") {}

export interface OpenCodeBridgeInterface {
  /** Creates an OpenCode session that works inside the given sandbox workspace. */
  readonly createSession: (
    tenantID: Tenant.ID,
    title: string,
    workspaceID: string,
  ) => Effect.Effect<string, BwfError.ServiceUnavailableError>
  /** Creates a bare container-less Coordinator session for a Project. */
  readonly createCoordinatorSession: (
    tenantID: Tenant.ID,
    input: {
      readonly projectID: Project.ID
      readonly title: string
      readonly projectName?: string
      readonly repo?: string
      readonly instructions?: string
      readonly installations?: GitHub.Access["installations"]
      readonly repositories?: GitHub.Access["repositories"]
    },
  ) => Effect.Effect<string, BwfError.ServiceUnavailableError>
  /** Syncs updated project name, repo, or standing instructions to its live Coordinator session. */
  readonly syncCoordinatorSession: (
    tenantID: Tenant.ID,
    input: {
      readonly sessionID: string
      readonly projectID: Project.ID
      readonly projectName: string
      readonly repo?: string
      readonly instructions?: string
      readonly installations?: GitHub.Access["installations"]
      readonly repositories?: GitHub.Access["repositories"]
    },
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
  /** Deletes a session and destroys its sandbox workspace; what is already gone is skipped. */
  readonly deleteSession: (
    tenantID: Tenant.ID,
    workspaceID: string,
    sessionID: string | undefined,
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
}

export class OpenCodeBridge extends Context.Service<OpenCodeBridge, OpenCodeBridgeInterface>()("@bwf/OpenCodeBridge") {}

export interface SandboxGitInterface {
  /** Tells a Build channel's sandbox what it may sign git for, and which repo to clone. */
  readonly configure: (
    tenantID: Tenant.ID,
    channelID: Channel.ID,
    config: GitHub.Access & {
      readonly repo: GitHub.RepositoryName | null
      readonly artifactsRepo?: string
    },
  ) => Effect.Effect<void, BwfError.ServiceUnavailableError>
}

export class SandboxGit extends Context.Service<SandboxGit, SandboxGitInterface>()("@bwf/SandboxGit") {}

function artifactsRepoForChannel(
  braidSource: ControlPlaneStore.BraidSourceRecord | undefined,
  repo: GitHub.RepositoryName | null,
): string | undefined {
  if (!braidSource) return undefined
  const canonicalFullName = braidSource.gateRepo ?? "builtbyfriends/buildwithfriends"
  if (!repo || repo.toLowerCase() === canonicalFullName.toLowerCase()) return "bwf"
  return undefined
}

const syncCoordinator = Effect.fn("EdgeGateway.syncCoordinator")(function* (
  tenantID: Tenant.ID,
  project: Project.Info,
  access: GitHub.Access,
) {
  if (!project.coordinatorSessionID) return
  const openCodeBridge = yield* OpenCodeBridge
  yield* openCodeBridge
    .syncCoordinatorSession(tenantID, {
      sessionID: project.coordinatorSessionID,
      projectID: project.id,
      projectName: project.name,
      repo: project.repo,
      instructions: project.instructions,
      ...access,
    })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Coordinator metadata sync for ${project.id} failed: ${error.message}`),
      ),
    )
})

/**
 * Sends every Build channel and project coordinator of the tenant what it may use on GitHub now. One that misses
 * a change catches up on the next.
 */
export const syncTenantGit = Effect.fn("EdgeGateway.syncTenantGit")(function* (tenantID: Tenant.ID) {
  const store = yield* ControlPlaneStore.Service
  const sandboxGit = yield* SandboxGit
  const access = GitHub.accessOf(yield* store.listGitHubInstallations(tenantID))
  const braidSource = yield* store.getBraidSource(tenantID)
  const channels = (yield* store.listChannels(tenantID)).filter((channel) => channel.kind === "build")
  yield* Effect.forEach(
    channels,
    (channel) => {
      const repo = channel.repo ?? null
      const artifactsRepo = artifactsRepoForChannel(braidSource, repo)
      return sandboxGit
        .configure(tenantID, channel.id, {
          ...access,
          repo,
          ...(artifactsRepo ? { artifactsRepo } : null),
        })
        .pipe(
          Effect.catch((error) => Effect.logWarning(`Git config for ${channel.id} not delivered: ${error.message}`)),
        )
    },
    { concurrency: 8, discard: true },
  )
  const projects = yield* store.listProjects(tenantID)
  yield* Effect.forEach(projects, (project) => syncCoordinator(tenantID, project, access), {
    concurrency: 8,
    discard: true,
  })
})

export interface HubPublisherInterface {
  /**
   * Logs the payloads in the user's hub and sends them to the user's open devices. Never fails the
   * request that caused it: a client that misses an event finds the change in its next snapshot.
   */
  readonly publish: (userID: User.ID, payloads: ReadonlyArray<Hub.Payload>) => Effect.Effect<void>
}

export class HubPublisher extends Context.Service<HubPublisher, HubPublisherInterface>()("@bwf/HubPublisher") {}

// Only run prepare after the control plane validates the actor and target.
// If an owner misses commit, the old grant is already unusable.
const liveAccess = Effect.fn("EdgeGateway.liveAccess")(function* (
  tenantID: Tenant.ID,
  userID: User.ID,
  role: Tenant.Role | null,
) {
  const social = yield* SocialSync
  const hub = yield* HubPublisher
  const id = crypto.randomUUID()
  const update = (phase: MemberGate.Phase, deadline?: number) =>
    social.syncMemberAccess(tenantID, userID, role, id, phase, deadline).pipe(
      Effect.retry({ times: 1 }),
      Effect.timeoutOrElse({
        duration: phase === "prepare" ? MemberGate.prepareTimeout : 5_000,
        orElse: () =>
          Effect.fail(
            new BwfError.ServiceUnavailableError({
              message: phase === "prepare" ? "Membership unchanged. Retry." : "Membership saved. Reconnect to refresh.",
            }),
          ),
      }),
    )
  const event: Hub.Payload = role
    ? { type: "tenant.role_changed", tenantID, role }
    : { type: "tenant.left", tenantID, reason: "removed" }
  return {
    prepare: Clock.currentTimeMillis.pipe(Effect.flatMap((now) => update("prepare", now + MemberGate.prepareTimeout))),
    abort: update("abort").pipe(Effect.ignore),
    commit: (changed: boolean) => {
      invalidateMembership(tenantID, userID)
      const publish = hub.publish(userID, [event]).pipe(Effect.timeoutOption(5_000))
      return update("commit").pipe(Effect.ensuring(changed ? publish : Effect.void))
    },
  }
})

export interface UserHubBridgeInterface {
  readonly listAttention: (
    userID: User.ID,
  ) => Effect.Effect<ReadonlyArray<Attention.Item>, BwfError.ServiceUnavailableError>
  readonly applyAttentionAction: (
    user: User.Info,
    itemID: string,
    input: Attention.ActionInput,
  ) => Effect.Effect<
    Attention.Item | { readonly removed: boolean; readonly id: string },
    BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
  readonly reorderAttention: (
    userID: User.ID,
    input: Attention.ReorderInput,
  ) => Effect.Effect<
    { readonly updated: ReadonlyArray<Attention.Item> },
    BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
}

export class UserHubBridge extends Context.Service<UserHubBridge, UserHubBridgeInterface>()("@bwf/UserHubBridge") {}

export interface TriageBridgeInterface {
  readonly getConfig: (
    user: User.Info,
    query: {
      readonly scope?: Attention.TriageScope
      readonly space_id?: string
      readonly tenant_id?: string
    },
  ) => Effect.Effect<
    Attention.TriageConfigInfo,
    BwfError.ForbiddenError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
  readonly updateConfig: (
    user: User.Info,
    input: Attention.UpdateTriageConfigInput,
  ) => Effect.Effect<
    Attention.TriageConfigInfo,
    BwfError.ForbiddenError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
  readonly classify: (
    user: User.Info,
    input: Attention.TriageClassifyInput,
  ) => Effect.Effect<
    Attention.TriageClassifyResult,
    BwfError.ForbiddenError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >
}

export class TriageBridge extends Context.Service<TriageBridge, TriageBridgeInterface>()("@bwf/TriageBridge") {}

export interface InviteEmailInput {
  readonly to: string
  readonly tenantName: string
  readonly inviterName: string
  readonly role: Tenant.Role
}

export interface InviteMailerInterface {
  readonly sendInvite: (input: InviteEmailInput) => Effect.Effect<boolean>
}

export class InviteMailer extends Context.Service<InviteMailer, InviteMailerInterface>()("@bwf/InviteMailer") {}

export interface VoiceTokenInterface {
  readonly mintToken: (input: {
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly user: User.Author
    readonly role: Tenant.Role
  }) => Effect.Effect<Voice.TokenResponse, BwfError.ServiceUnavailableError>
}

export class VoiceToken extends Context.Service<VoiceToken, VoiceTokenInterface>()("@bwf/VoiceToken") {}

/** Previews an invite link and enriches live links with best-effort space presence from TenantSocialDO. */
export const previewInviteLinkWithPresence = Effect.fn("EdgeGateway.previewInviteLinkWithPresence")(function* (
  code: InviteLink.Code,
  userID?: User.ID,
) {
  const control = yield* ControlPlane.Service
  const socialSync = yield* SocialSync
  const preview = yield* control.previewInviteLink(code, userID)
  if (preview.state !== "live" || !socialSync.readPresenceSummary) return preview
  const voiceChannelID = preview.channel?.kind === "voice" ? preview.channel.id : undefined
  const presence = yield* socialSync.readPresenceSummary(preview.tenantID, voiceChannelID)
  if (!presence) return preview
  return new InviteLink.Preview({
    code: preview.code,
    state: preview.state,
    tenantID: preview.tenantID,
    tenantName: preview.tenantName,
    invitedByName: preview.invitedByName,
    role: preview.role,
    channel: preview.channel,
    member: preview.member,
    memberCount: preview.memberCount,
    onlineCount: presence.onlineCount,
    inVoiceCount: voiceChannelID ? presence.inVoiceCount : undefined,
  })
})

/** Joins the link's tenant and tells the person's open devices. The app and the web page both join this way. */
export const joinWithInviteLink = Effect.fn("EdgeGateway.joinWithInviteLink")(function* (
  userID: User.ID,
  code: InviteLink.Code,
) {
  const control = yield* ControlPlane.Service
  const hub = yield* HubPublisher
  const socialSync = yield* SocialSync
  const joined = yield* control.joinWithInviteLink(userID, code)
  if (joined.joined) {
    invalidateMembership(joined.tenant.id, userID)
    yield* socialSync
      .syncMemberAccess(joined.tenant.id, userID, joined.tenant.role, crypto.randomUUID(), "commit")
      .pipe(Effect.catch(() => Effect.void))
    yield* hub.publish(userID, [{ type: "tenant.joined", tenant: joined.tenant }])
  }
  return joined
})

export const authMiddlewareLayer = Layer.effect(
  AuthMiddleware,
  Effect.gen(function* () {
    const auth = yield* OpenAuth.Service
    const store = yield* ControlPlaneStore.Service
    return AuthMiddleware.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const token = OpenAuth.extractRequestToken(request.headers.authorization, url.searchParams.get("auth_token"))
        if (!token) {
          return yield* new BwfError.UnauthorizedError({ message: "Authentication token required." })
        }
        if (AttentionMcp.isAgentToken(token)) {
          return yield* new BwfError.ForbiddenError({
            message: "Scoped external agent tokens cannot access human control-plane routes.",
          })
        }
        const subject = yield* auth.verifyToken(token)
        const now = yield* Clock.currentTimeMillis
        const method = request.method.toUpperCase()
        const cacheKey = `${subject.userID}:${subject.email}:${subject.name}`
        const lastUpserted = getUpsertCache(store).get(cacheKey)
        const isReadOnly = method === "GET" || method === "HEAD"
        const user =
          isReadOnly && lastUpserted !== undefined && now - lastUpserted < USER_UPSERT_TTL_MS
            ? new User.Info({
                id: subject.userID,
                email: subject.email,
                name: subject.name,
                avatarURL: subject.avatarURL,
                createdAt: lastUpserted,
                updatedAt: lastUpserted,
              })
            : yield* store
                .upsertUser({
                  id: subject.userID,
                  email: subject.email,
                  name: subject.name,
                  avatarURL: subject.avatarURL,
                  now,
                })
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      recordUpsertedUser(store, cacheKey, now)
                    }),
                  ),
                )
        return yield* Effect.provideService(effect, CurrentUser, user)
      }),
    )
  }),
)

const TenantHandlers = HttpApiBuilder.group(BwfApi, "bwf.tenant", (handlers) =>
  handlers
    .handle("tenant.list", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listTenants(user.id)
      }),
    )
    .handle("tenant.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const hub = yield* HubPublisher
        const socialSync = yield* SocialSync
        const created = yield* control.createTenant(user.id, ctx.payload)
        yield* socialSync
          .syncMemberAccess(created.id, user.id, created.role, crypto.randomUUID(), "commit")
          .pipe(Effect.catch(() => Effect.void))
        yield* hub.publish(user.id, [{ type: "tenant.joined", tenant: created }])
        return created
      }),
    )
    .handle("tenant.get", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.getTenant(user.id, ctx.params.tenantID)
      }),
    )
    .handle("tenant.update", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const hub = yield* HubPublisher
        const updated = yield* control.updateTenant(user.id, ctx.params.tenantID, ctx.payload)
        const members = yield* control.listMembers(user.id, ctx.params.tenantID)
        yield* Effect.forEach(
          members,
          (member) => hub.publish(member.userID, [{ type: "tenant.updated", tenant: updated }]),
          {
            concurrency: "unbounded",
            discard: true,
          },
        )
        return updated
      }),
    )
    .handle("tenant.members", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listMembers(user.id, ctx.params.tenantID)
      }),
    )
    .handle("tenant.member.update", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const access = yield* liveAccess(ctx.params.tenantID, ctx.params.userID, ctx.payload.role)
        return yield* control.updateMemberRole(
          user.id,
          ctx.params.tenantID,
          ctx.params.userID,
          ctx.payload.role,
          access,
        )
      }),
    )
    .handle("tenant.member.remove", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const access = yield* liveAccess(ctx.params.tenantID, ctx.params.userID, null)
        return yield* control.removeMember(user.id, ctx.params.tenantID, ctx.params.userID, access)
      }),
    )
    .handle("tenant.landing.clear", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        yield* control.clearLandingChannel(user.id, ctx.params.tenantID)
        return { cleared: true }
      }),
    )
    .handle("tenant.block.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listBlocks(user.id, ctx.params.tenantID)
      }),
    )
    .handle("tenant.block.add", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const access = yield* liveAccess(ctx.params.tenantID, ctx.params.userID, null)
        return yield* control.blockMember(user.id, ctx.params.tenantID, ctx.params.userID, access)
      }),
    )
    .handle("tenant.block.remove", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.unblockMember(user.id, ctx.params.tenantID, ctx.params.userID)
      }),
    )
    .handle("tenant.invite.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listInvites(user.id, ctx.params.tenantID)
      }),
    )
    .handle("tenant.invite.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const mailer = yield* InviteMailer
        const store = yield* ControlPlaneStore.Service
        const hub = yield* HubPublisher
        const tenant = yield* control.getTenant(user.id, ctx.params.tenantID)
        const invite = yield* control.createInvite(user.id, ctx.params.tenantID, ctx.payload)
        const inviter = yield* store.getMembership(tenant.id, user.id)
        // Invites go to an email; only someone who has signed in before has a hub to tell.
        const invitee = yield* store.findUserByEmail(invite.email)
        if (invitee) {
          yield* hub.publish(invitee.id, [
            {
              type: "invite.received",
              invite: new Tenant.PendingInvite({
                id: invite.id,
                tenantID: tenant.id,
                tenantName: tenant.name,
                tenantSlug: tenant.slug,
                email: invite.email,
                role: invite.role,
                invitedBy: invite.invitedBy,
                expiresAt: invite.expiresAt,
                createdAt: invite.createdAt,
              }),
            },
          ])
        }
        const emailDelivered = yield* mailer.sendInvite({
          to: invite.email,
          tenantName: tenant.name,
          inviterName: inviter?.name ?? user.name,
          role: invite.role,
        })
        return new Tenant.Invite({
          id: invite.id,
          tenantID: invite.tenantID,
          email: invite.email,
          role: invite.role,
          invitedBy: invite.invitedBy,
          expiresAt: invite.expiresAt,
          acceptedAt: invite.acceptedAt,
          createdAt: invite.createdAt,
          emailDelivered,
        })
      }),
    )
    .handle("tenant.invite.resend", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const mailer = yield* InviteMailer
        const inviter = yield* control.authorize(user.id, ctx.params.tenantID, "member.manage")
        const tenant = yield* control.getTenant(user.id, ctx.params.tenantID)
        const invites = yield* control.listInvites(user.id, ctx.params.tenantID)
        const invite = invites.find((item) => item.id === ctx.params.inviteID)
        if (!invite) {
          return yield* new BwfError.NotFoundError({
            resource: "invite",
            id: ctx.params.inviteID,
            message: "Invitation not found.",
          })
        }
        const now = yield* Clock.currentTimeMillis
        if (invite.acceptedAt !== undefined) {
          return yield* new BwfError.InvalidRequestError({ message: "This invitation has already been accepted." })
        }
        if (invite.expiresAt <= now) {
          return yield* new BwfError.InvalidRequestError({ message: "This invitation has expired." })
        }
        const emailDelivered = yield* mailer.sendInvite({
          to: invite.email,
          tenantName: tenant.name,
          inviterName: inviter.name,
          role: invite.role,
        })
        return new Tenant.Invite({
          id: invite.id,
          tenantID: invite.tenantID,
          email: invite.email,
          role: invite.role,
          invitedBy: invite.invitedBy,
          expiresAt: invite.expiresAt,
          acceptedAt: invite.acceptedAt,
          createdAt: invite.createdAt,
          emailDelivered,
        })
      }),
    )
    .handle("tenant.invite.cancel", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        const hub = yield* HubPublisher
        const cancelled = yield* control.cancelInvite(user.id, ctx.params.tenantID, ctx.params.inviteID)
        const invitee = cancelled ? yield* store.findUserByEmail(cancelled.email) : undefined
        if (invitee) {
          yield* hub.publish(invitee.id, [
            { type: "invite.cancelled", inviteID: ctx.params.inviteID, tenantID: ctx.params.tenantID },
          ])
        }
        return { removed: cancelled !== undefined }
      }),
    )
    .handle("tenant.invite.mine", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listMyInvites(user.id)
      }),
    )
    .handle("tenant.invite.accept", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const hub = yield* HubPublisher
        const socialSync = yield* SocialSync
        const joined = yield* control.acceptInvite(user.id, ctx.params.inviteID)
        invalidateMembership(joined.id, user.id)
        yield* socialSync
          .syncMemberAccess(joined.id, user.id, joined.role, crypto.randomUUID(), "commit")
          .pipe(Effect.catch(() => Effect.void))
        yield* hub.publish(user.id, [
          { type: "invite.accepted", inviteID: ctx.params.inviteID, tenantID: joined.id },
          { type: "tenant.joined", tenant: joined },
        ])
        return joined
      }),
    ),
)

const InviteLinkHandlers = HttpApiBuilder.group(BwfApi, "bwf.invite-link", (handlers) =>
  handlers
    .handle("invite-link.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listInviteLinks(user.id, ctx.params.tenantID)
      }),
    )
    .handle("invite-link.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.createInviteLink(user.id, ctx.params.tenantID, ctx.payload)
      }),
    )
    .handle("invite-link.cancel", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.cancelInviteLink(user.id, ctx.params.tenantID, ctx.params.code)
      }),
    )
    .handle("invite-link.preview", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        return yield* previewInviteLinkWithPresence(ctx.params.code, user.id)
      }),
    )
    .handle("invite-link.join", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        return yield* joinWithInviteLink(user.id, ctx.params.code)
      }),
    ),
)

const ChannelHandlers = HttpApiBuilder.group(BwfApi, "bwf.channel", (handlers) =>
  handlers
    .handle("channel.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listChannels(user.id, ctx.params.tenantID)
      }),
    )
    .handle("channel.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const socialSync = yield* SocialSync
        const openCodeBridge = yield* OpenCodeBridge
        // Create the channel row first so duplicate slugs or auth failures never strand orphan OpenCode sessions.
        // If a previous Build-channel create failed before binding or syncing its session, retrying the same
        // slug resumes binding and/or re-syncs the existing session cleanly to the social hub.
        const created = yield* control.createChannel(user.id, ctx.params.tenantID, ctx.payload).pipe(
          Effect.catchTag("Bwf.ConflictError", (conflict) =>
            ctx.payload.kind !== "build"
              ? Effect.fail(conflict)
              : Effect.gen(function* () {
                  const existing = (yield* control.listChannels(user.id, ctx.params.tenantID)).find(
                    (ch) => ch.slug === ctx.payload.slug && ch.kind === "build",
                  )
                  if (!existing) return yield* Effect.fail(conflict)
                  return existing
                }),
          ),
        )
        if (created.kind === "build" && !created.openCodeSessionID) {
          // A Build channel is an AI chat with its own compute: the session works in the channel's sandbox
          // workspace, the one the channel's preview origin serves.
          const openCodeSessionID = yield* openCodeBridge.createSession(
            ctx.params.tenantID,
            created.name,
            Channel.workspaceID(created.id),
          )
          const bound = yield* control
            .bindChannelSession(user.id, ctx.params.tenantID, created.id, openCodeSessionID)
            .pipe(Effect.orDie)
          yield* socialSync.syncChannelSession(ctx.params.tenantID, created.id, openCodeSessionID)
          yield* socialSync
            .notifyChannelCreated(ctx.params.tenantID, bound)
            .pipe(Effect.catch((error) => Effect.logWarning(`Creation of ${bound.id} not announced: ${error.message}`)))
          yield* configureChannelGit(bound).pipe(
            Effect.catch((error) => Effect.logWarning(`Git config for ${bound.id} not delivered: ${error.message}`)),
          )
          return bound
        }
        if (created.openCodeSessionID) {
          yield* socialSync.syncChannelSession(ctx.params.tenantID, created.id, created.openCodeSessionID)
        } else {
          yield* socialSync.inventoryChanged(ctx.params.tenantID)
        }
        yield* socialSync
          .notifyChannelCreated(ctx.params.tenantID, created)
          .pipe(Effect.catch((error) => Effect.logWarning(`Creation of ${created.id} not announced: ${error.message}`)))
        return created
      }),
    )
    .handle("channel.setRepo", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "channel.manage")
        const channel = yield* store.getChannel(ctx.params.tenantID, ctx.params.channelID)
        if (!channel || channel.kind !== "build") {
          return yield* new BwfError.NotFoundError({
            resource: "channel",
            id: ctx.params.channelID,
            message: "Build channel not found.",
          })
        }
        const repo = ctx.payload.repo
        if (repo !== null) {
          yield* verifyTenantGitHubRepo(ctx.params.tenantID, repo)
        }
        const updated = yield* control.setChannelRepo(user.id, ctx.params.tenantID, channel.id, repo)
        const social = yield* SocialSync
        yield* social.inventoryChanged(ctx.params.tenantID)
        yield* configureChannelGit(updated)
        return updated
      }),
    )
    .handle("channel.update", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const socialSync = yield* SocialSync
        const updated = yield* control.updateChannel(user.id, ctx.params.tenantID, ctx.params.channelID, ctx.payload)
        yield* socialSync
          .notifyChannelUpdated(ctx.params.tenantID, updated)
          .pipe(Effect.catch((error) => Effect.logWarning(`Update of ${updated.id} not announced: ${error.message}`)))
        return updated
      }),
    )
    .handle("channel.delete", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        const socialSync = yield* SocialSync
        const openCodeBridge = yield* OpenCodeBridge
        yield* control.authorize(user.id, ctx.params.tenantID, "channel.manage")
        const channel = yield* store.getChannel(ctx.params.tenantID, ctx.params.channelID)
        if (!channel) {
          return yield* new BwfError.NotFoundError({
            resource: "channel",
            id: ctx.params.channelID,
            message: "Channel not found.",
          })
        }
        if (channel.kind === "build") {
          // The record goes last: when the teardown fails the channel stays listed, so it can be deleted again.
          yield* openCodeBridge.deleteSession(
            channel.tenantID,
            Channel.workspaceID(channel.id),
            channel.openCodeSessionID,
          )
        }
        const result = yield* control.deleteChannel(user.id, channel.tenantID, channel.id)
        yield* socialSync
          .deleteChannel(channel.tenantID, channel.id)
          .pipe(Effect.catch((error) => Effect.logWarning(`Deletion of ${channel.id} not announced: ${error.message}`)))
        return result
      }),
    )
    .handle("channel.bindSession", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const socialSync = yield* SocialSync
        const bound = yield* control.bindChannelSession(
          user.id,
          ctx.params.tenantID,
          ctx.params.channelID,
          ctx.payload.openCodeSessionID,
        )
        yield* socialSync.syncChannelSession(ctx.params.tenantID, ctx.params.channelID, ctx.payload.openCodeSessionID)
        return bound
      }),
    ),
)

const configureChannelGit = Effect.fn("EdgeGateway.configureChannelGit")(function* (channel: Channel.Info) {
  const store = yield* ControlPlaneStore.Service
  const sandboxGit = yield* SandboxGit
  const access = GitHub.accessOf(yield* store.listGitHubInstallations(channel.tenantID))
  const braidSource = yield* store.getBraidSource(channel.tenantID)
  const repo = channel.repo ?? null
  const artifactsRepo = artifactsRepoForChannel(braidSource, repo)
  yield* sandboxGit.configure(channel.tenantID, channel.id, {
    ...access,
    repo,
    ...(artifactsRepo ? { artifactsRepo } : null),
  })
})

const verifyTenantGitHubRepo = Effect.fn("EdgeGateway.verifyTenantGitHubRepo")(function* (
  tenantID: Tenant.ID,
  repo: GitHub.RepositoryName,
) {
  const store = yield* ControlPlaneStore.Service
  const braidSource = yield* store.getBraidSource(tenantID)
  if (braidSource) {
    const inBraid = yield* tenantBraidClient(braidSource).repos.pipe(
      Effect.map((list) => list.some((item) => item.fullName === repo)),
      Effect.orElseSucceed(() => false),
    )
    if (inBraid) return
  }
  const github = yield* GitHubApp.Service
  const installation = yield* github.repositoryInstallation(repo)
  if (!GitHub.covers(GitHub.accessOf(yield* store.listGitHubInstallations(tenantID)), installation, repo)) {
    return yield* new BwfError.InvalidRequestError({
      message: `This space doesn't use ${repo}. An admin can choose it in Settings, under GitHub, or connect a Braid that has it.`,
    })
  }
})

const ProjectHandlers = HttpApiBuilder.group(BwfApi, "bwf.project", (handlers) =>
  handlers
    .handle("project.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.listProjects(user.id, ctx.params.tenantID)
      }),
    )
    .handle("project.get", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        return yield* control.getProject(user.id, ctx.params.tenantID, ctx.params.projectID)
      }),
    )
    .handle("project.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const openCodeBridge = yield* OpenCodeBridge
        yield* control.authorize(user.id, ctx.params.tenantID, "channel.write")
        if (ctx.payload.repo !== undefined) {
          yield* verifyTenantGitHubRepo(ctx.params.tenantID, ctx.payload.repo)
        }
        // Create the project row first so duplicate slugs or auth failures never strand orphan Coordinator sessions.
        // If a previous create failed before binding its Coordinator session, retrying the same slug resumes binding.
        const created = yield* control.createProject(user.id, ctx.params.tenantID, ctx.payload).pipe(
          Effect.catchTag("Bwf.ConflictError", (conflict) =>
            Effect.gen(function* () {
              const existing = (yield* control.listProjects(user.id, ctx.params.tenantID)).find(
                (project) => project.slug === ctx.payload.slug && !project.coordinatorSessionID,
              )
              if (!existing) return yield* Effect.fail(conflict)
              return existing
            }),
          ),
        )
        if (!created.coordinatorSessionID) {
          const store = yield* ControlPlaneStore.Service
          const access = GitHub.accessOf(yield* store.listGitHubInstallations(ctx.params.tenantID))
          const coordinatorSessionID = yield* openCodeBridge.createCoordinatorSession(ctx.params.tenantID, {
            projectID: created.id,
            title: `${created.name} Coordinator`,
            projectName: created.name,
            repo: created.repo,
            instructions: created.instructions,
            ...access,
          })
          const bound = yield* control
            .bindProjectCoordinatorSession(user.id, ctx.params.tenantID, created.id, coordinatorSessionID)
            .pipe(Effect.orDie)
          const social = yield* SocialSync
          yield* social.inventoryChanged(ctx.params.tenantID)
          return bound
        }
        return created
      }),
    )
    .handle("project.update", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "channel.write")
        if (ctx.payload.repo !== undefined && ctx.payload.repo !== null) {
          yield* verifyTenantGitHubRepo(ctx.params.tenantID, ctx.payload.repo)
        }
        const updated = yield* control.updateProject(user.id, ctx.params.tenantID, ctx.params.projectID, ctx.payload)
        const social = yield* SocialSync
        yield* social.inventoryChanged(ctx.params.tenantID)
        if (updated.coordinatorSessionID) {
          const access = GitHub.accessOf(yield* store.listGitHubInstallations(ctx.params.tenantID))
          yield* syncCoordinator(ctx.params.tenantID, updated, access)
        }
        return updated
      }),
    )
    .handle("project.delete", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const result = yield* control.deleteProject(user.id, ctx.params.tenantID, ctx.params.projectID)
        const social = yield* SocialSync
        if (social.unassignProjectIssues) {
          yield* social.unassignProjectIssues(ctx.params.tenantID, ctx.params.projectID)
        }
        yield* social.inventoryChanged(ctx.params.tenantID)
        return result
      }),
    ),
)

const NOT_LINKED = new BwfError.InvalidRequestError({ message: "This space isn't connected to that GitHub account." })

/** All that a linked account lets the App read, chosen or not. */
const reachableRepositories = Effect.fn("EdgeGateway.reachableRepositories")(function* (
  tenantID: Tenant.ID,
  installationID: GitHub.InstallationID,
) {
  const store = yield* ControlPlaneStore.Service
  const github = yield* GitHubApp.Service
  const linked = yield* store.listGitHubInstallations(tenantID)
  if (!linked.some((item) => item.id === installationID)) return yield* NOT_LINKED
  return yield* github.installationRepositories(installationID)
})

const GitHubHandlers = HttpApiBuilder.group(BwfApi, "bwf.github", (handlers) =>
  handlers
    .handle("github.get", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        const github = yield* GitHubApp.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.read")
        return new GitHub.Connection({
          installations: yield* store.listGitHubInstallations(ctx.params.tenantID),
          installURL: github.installURL || undefined,
        })
      }),
    )
    .handle("github.connect", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const github = yield* GitHubApp.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        return new GitHub.ConnectStart({ url: yield* github.authorizeURL(ctx.params.tenantID, user.id) })
      }),
    )
    .handle("github.repositories", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        const github = yield* GitHubApp.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "channel.read")
        const installations = yield* store.listGitHubInstallations(ctx.params.tenantID)
        const access = GitHub.accessOf(installations)
        const lists = yield* Effect.forEach(installations, (installation) =>
          installation.allRepositories || installation.repositories.length > 0
            ? github.installationRepositories(installation.id)
            : Effect.succeed([]),
        )
        return lists.flat().filter((repo) => GitHub.covers(access, repo.installationID, repo.fullName))
      }),
    )
    .handle("github.installation.repositories", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        return yield* reachableRepositories(ctx.params.tenantID, ctx.params.installationID)
      }),
    )
    .handle("github.installation.choose", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        const { allRepositories, repositories } = ctx.payload
        // Only what the account has: a name that is free now could be somebody else's later.
        const names = new Set(
          allRepositories || repositories.length === 0
            ? []
            : (yield* reachableRepositories(ctx.params.tenantID, ctx.params.installationID)).map(
                (repo) => repo.fullName,
              ),
        )
        const chosen = yield* store.chooseGitHubRepositories(ctx.params.tenantID, ctx.params.installationID, {
          allRepositories,
          repositories: [...new Set(repositories)].filter((name) => names.has(name)),
        })
        if (!chosen) return yield* NOT_LINKED
        yield* syncTenantGit(ctx.params.tenantID)
        return chosen
      }),
    )
    .handle("github.installation.remove", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        const removed = yield* store.removeGitHubInstallation(ctx.params.tenantID, ctx.params.installationID)
        if (removed) yield* syncTenantGit(ctx.params.tenantID)
        return removed
      }),
    ),
)

const BraidHandlers = HttpApiBuilder.group(BwfApi, "bwf.braid", (handlers) =>
  handlers
    .handle("braid.status", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.read")
        const record = yield* store.getBraidSource(ctx.params.tenantID)
        if (!record) return new Braid.Connection({ repos: [] })
        const emptyRepos: ReadonlyArray<GitHub.RepositoryName> = []
        const repos = yield* tenantBraidClient(record).repos.pipe(
          Effect.map((list) => list.map((repo) => repo.fullName)),
          Effect.orElseSucceed(() => emptyRepos),
        )
        return new Braid.Connection({
          source: new Braid.Source({
            url: record.url,
            gateUrl: record.gateUrl,
            gateRepo: record.gateRepo,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          }),
          repos,
        })
      }),
    )
    .handle("braid.connect", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        const urlPolicy = yield* Effect.serviceOption(BraidUrlPolicy)
        const urlOpts = Option.isSome(urlPolicy) ? { allowLoopback: urlPolicy.value.allowLoopback } : undefined
        const url = yield* normalizeBraidUrl(ctx.payload.url, urlOpts)
        const apiKey = ctx.payload.key.trim()
        if (!apiKey) {
          return yield* new BwfError.InvalidRequestError({ message: "API key is required." })
        }
        const rawGateUrl = ctx.payload.gateUrl?.trim()
        const gateUrl = rawGateUrl ? yield* normalizeBraidUrl(rawGateUrl, urlOpts) : undefined
        const gateKey = ctx.payload.gateKey?.trim() || undefined
        const discovered = yield* tenantBraidClient({ url, apiKey }).repos.pipe(
          Effect.mapError(
            () =>
              new BwfError.InvalidRequestError({
                message: "Couldn’t connect to Braid. Check the URL and API key.",
              }),
          ),
        )
        const gateRepo =
          ctx.payload.gateRepo ?? (gateUrl && gateKey && discovered.length === 1 ? discovered[0].fullName : undefined)
        const now = yield* Clock.currentTimeMillis
        const saved = yield* store.setBraidSource({
          tenantID: ctx.params.tenantID,
          url,
          apiKey,
          gateUrl,
          gateKey,
          gateRepo,
          addedBy: user.id,
          now,
        })
        const braidAiSync = yield* Effect.serviceOption(BraidAiSync)
        if (Option.isSome(braidAiSync)) {
          yield* braidAiSync.value.configure(ctx.params.tenantID, {
            url: saved.url,
            apiKey: saved.apiKey,
            gateUrl: saved.gateUrl,
            gateKey: saved.gateKey,
            gateRepo: saved.gateRepo,
          })
        }
        yield* syncTenantGit(ctx.params.tenantID)
        return new Braid.Connection({
          source: new Braid.Source({
            url: saved.url,
            gateUrl: saved.gateUrl,
            gateRepo: saved.gateRepo,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
          }),
          repos: discovered.map((repo) => repo.fullName),
        })
      }),
    )
    .handle("braid.disconnect", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.manage")
        const removed = yield* store.removeBraidSource(ctx.params.tenantID)
        if (removed) {
          const braidAiSync = yield* Effect.serviceOption(BraidAiSync)
          if (Option.isSome(braidAiSync)) {
            yield* braidAiSync.value.configure(ctx.params.tenantID, null)
          }
          yield* syncTenantGit(ctx.params.tenantID)
        }
        return removed
      }),
    ),
)

const ChangeHandlers = HttpApiBuilder.group(BwfApi, "bwf.change", (handlers) =>
  handlers
    .handle("change.list", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.read")
        return new Change.List(yield* listTenantChanges(ctx.params.tenantID))
      }),
    )
    .handle("change.get", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        yield* control.authorize(user.id, ctx.params.tenantID, "tenant.read")
        const change = yield* findTenantChange(ctx.params.tenantID, ctx.params.changeID)
        if (!change) {
          return yield* new BwfError.NotFoundError({
            resource: "change",
            id: ctx.params.changeID,
            message: "This change isn't here any more.",
          })
        }
        return change
      }),
    ),
)

const SourceHandlers = HttpApiBuilder.group(BwfApi, "bwf.source", (handlers) =>
  handlers
    .handle("source.list", (ctx) => listSources(ctx.params.tenantID))
    .handle("source.tree", (ctx) =>
      readSource(ctx.params, (source, installation, repo) => source.tree(installation, repo, ctx.query.at)),
    )
    .handle("source.text", (ctx) =>
      readSource(ctx.params, (source, installation, repo) =>
        source.text(installation, repo, ctx.query.at, ctx.query.path),
      ),
    )
    .handle("source.origins", (ctx) =>
      readSource(ctx.params, (source, installation, repo) =>
        source.origins(installation, repo, ctx.query.at, ctx.query.path),
      ),
    )
    .handle("source.landings", (ctx) =>
      readSource(ctx.params, (source, installation, repo) => source.landings(installation, repo, ctx.query.path)),
    )
    .handle("source.parts", (ctx) =>
      readSource(ctx.params, (source, installation, repo) =>
        source.parts(installation, repo, ctx.query.at, ctx.query.path),
      ),
    )
    .handle("source.search", (ctx) =>
      readSource(ctx.params, (source, installation, repo) => source.search(installation, repo, ctx.query.words)),
    ),
)

/** The Braid sources whose runs this person may see in a tenant. */
const runSource = Effect.fn("EdgeGateway.runSource")(function* (tenantID: Tenant.ID) {
  const user = yield* CurrentUser
  const control = yield* ControlPlane.Service
  yield* control.authorize(user.id, tenantID, "tenant.read")
  return yield* resolveTenantBraid(tenantID)
})

const noRun = (id: Run.ID) =>
  new BwfError.NotFoundError({ resource: "run", id, message: "This run isn't here any more." })

const RunHandlers = HttpApiBuilder.group(BwfApi, "bwf.run", (handlers) =>
  handlers
    .handle("run.list", (ctx) =>
      Effect.gen(function* () {
        const resolved = yield* runSource(ctx.params.tenantID)
        const found = yield* Effect.forEach(resolved.repos, (entry) => entry.client.runs(entry.repo), {
          concurrency: 4,
        })
        return new Run.List({
          runs: found.flatMap((item) => item.runs).toSorted((a, b) => b.startedAt - a.startedAt),
          locks: found.flatMap((item) => item.locks),
        })
      }),
    )
    .handle("run.get", (ctx) =>
      Effect.gen(function* () {
        const resolved = yield* runSource(ctx.params.tenantID)
        const found = resolved.repos.length > 0 ? yield* resolved.run(ctx.params.runID) : undefined
        return found?.run ?? (yield* noRun(ctx.params.runID))
      }),
    )
    .handle("run.log", (ctx) =>
      Effect.gen(function* () {
        const resolved = yield* runSource(ctx.params.tenantID)
        const found = resolved.repos.length > 0 ? yield* resolved.run(ctx.params.runID) : undefined
        if (!found?.run.workflows.some((item) => item.file === ctx.query.workflow))
          return yield* noRun(ctx.params.runID)
        const log = yield* found.client.log(ctx.params.runID, ctx.query.workflow, ctx.query.offset)
        return log ?? (yield* noRun(ctx.params.runID))
      }),
    ),
)

const VoiceHandlers = HttpApiBuilder.group(BwfApi, "bwf.voice", (handlers) =>
  handlers.handle("voice.token", (ctx) =>
    Effect.gen(function* () {
      const voiceToken = yield* VoiceToken
      const user = yield* CurrentUser
      const control = yield* ControlPlane.Service
      const store = yield* ControlPlaneStore.Service
      const membership = yield* control.authorize(user.id, ctx.payload.tenantID, "voice.join")
      const channel = yield* store.getChannel(ctx.payload.tenantID, ctx.payload.channelID)
      if (!channel || channel.kind !== "voice") {
        return yield* new BwfError.NotFoundError({
          resource: "voice_channel",
          id: ctx.payload.channelID,
          message: "Voice channel not found.",
        })
      }
      return yield* voiceToken.mintToken({
        tenantID: ctx.payload.tenantID,
        channelID: ctx.payload.channelID,
        user: new User.Author({
          userID: user.id,
          name: membership.name,
          avatarURL: user.avatarURL,
        }),
        role: membership.role,
      })
    }),
  ),
)
const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const AttentionHandlers = HttpApiBuilder.group(BwfApi, "bwf.attention", (handlers) =>
  handlers
    .handle("attention.list", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const userHub = yield* UserHubBridge
        return yield* userHub.listAttention(user.id)
      }),
    )
    .handle("attention.action", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const userHub = yield* UserHubBridge
        return yield* userHub.applyAttentionAction(user, ctx.params.itemID, ctx.payload)
      }),
    )
    .handle("attention.restore", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const userHub = yield* UserHubBridge
        const remember = ctx.payload.remember ?? true
        const result = yield* userHub.applyAttentionAction(user, ctx.params.itemID, {
          action: remember ? "restore_and_remember" : "restore",
          remember,
          rule_text: ctx.payload.rule_text,
          rule: ctx.payload.rule,
          scope: ctx.payload.scope,
        })
        if (!("dedup_key" in result)) {
          return yield* new BwfError.ServiceUnavailableError({ message: "Unexpected restore response." })
        }
        return result
      }),
    )
    .handle("attention.reorder", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const userHub = yield* UserHubBridge
        return yield* userHub.reorderAttention(user.id, ctx.payload)
      }),
    )
    .handle("mcp.token.create", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const control = yield* ControlPlane.Service
        const store = yield* ControlPlaneStore.Service
        const rawTenantID = ctx.payload.tenant_id ?? ctx.payload.space_id
        let tenantID: Tenant.ID | undefined
        if (rawTenantID) {
          const parsed = decodeTenantID(rawTenantID)
          if (Option.isNone(parsed)) {
            return yield* new BwfError.InvalidRequestError({ message: "Invalid tenant_id." })
          }
          yield* control.authorize(user.id, parsed.value, "channel.write")
          tenantID = parsed.value
        }
        const generated = yield* Effect.promise(() => AttentionMcp.generateAgentToken())
        const now = yield* Clock.currentTimeMillis
        const expiresAt =
          ctx.payload.expires_in_s !== undefined &&
          Number.isFinite(ctx.payload.expires_in_s) &&
          ctx.payload.expires_in_s > 0
            ? now + Math.round(ctx.payload.expires_in_s * 1000)
            : undefined
        const record = yield* store.createAgentApiToken({
          id: `agt_${Identifier.ascending()}`,
          userID: user.id,
          tenantID,
          name: ctx.payload.name.trim(),
          tokenPrefix: generated.tokenPrefix,
          tokenHash: generated.tokenHash,
          scopes:
            ctx.payload.scopes && ctx.payload.scopes.length > 0 ? ctx.payload.scopes : ["mcp:attention", "secrets:*"],
          expiresAt,
          now,
        })
        return {
          id: record.id,
          name: record.name,
          token: generated.rawToken,
          token_prefix: record.tokenPrefix,
          tenant_id: record.tenantID,
          scopes: [...record.scopes],
          created_at: record.createdAt,
          expires_at: record.expiresAt,
        }
      }),
    )
    .handle("mcp.token.list", () =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const store = yield* ControlPlaneStore.Service
        const records = yield* store.listAgentApiTokens(user.id)
        return records.map(
          (record) =>
            new Attention.AgentTokenInfo({
              id: record.id,
              name: record.name,
              token_prefix: record.tokenPrefix,
              tenant_id: record.tenantID,
              scopes: [...record.scopes],
              created_at: record.createdAt,
              last_used_at: record.lastUsedAt,
              expires_at: record.expiresAt,
              revoked_at: record.revokedAt,
            }),
        )
      }),
    )
    .handle("mcp.token.revoke", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const store = yield* ControlPlaneStore.Service
        const now = yield* Clock.currentTimeMillis
        const revoked = yield* store.revokeAgentApiToken(user.id, ctx.params.tokenID, now)
        if (!revoked) {
          return yield* new BwfError.NotFoundError({
            resource: "agent_api_token",
            id: ctx.params.tokenID,
            message: "Agent API token not found.",
          })
        }
        return { revoked: true, id: ctx.params.tokenID }
      }),
    ),
)

const TriageHandlers = HttpApiBuilder.group(BwfApi, "bwf.triage", (handlers) =>
  handlers
    .handle("triage.config.get", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const bridge = yield* TriageBridge
        return yield* bridge.getConfig(user, ctx.query)
      }),
    )
    .handle("triage.config.update", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const bridge = yield* TriageBridge
        return yield* bridge.updateConfig(user, ctx.payload)
      }),
    )
    .handle("triage.classify", (ctx) =>
      Effect.gen(function* () {
        const user = yield* CurrentUser
        const bridge = yield* TriageBridge
        return yield* bridge.classify(user, ctx.payload)
      }),
    ),
)

export const controlPlaneHandlers = Layer.mergeAll(
  TenantHandlers,
  InviteLinkHandlers,
  ChannelHandlers,
  ProjectHandlers,
  VoiceHandlers,
  GitHubHandlers,
  BraidHandlers,
  ChangeHandlers,
  SourceHandlers,
  RunHandlers,
  AttentionHandlers,
  TriageHandlers,
)
