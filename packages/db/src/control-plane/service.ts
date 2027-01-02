export * as ControlPlane from "./service.js"

import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import type { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import { Project } from "@bwf/schema/project"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Clock, Context, Effect, Layer } from "effect"
import { GatewayRouting } from "../gateway/routing.js"
import { Rbac } from "@bwf/core/policy/rbac"
import { ProjectIcon } from "@bwf/core/project/icon"
import { ControlPlaneStore } from "./repository.js"

export interface Config {
  readonly previewDomain: string
}

/** Live connections must stop using the previous role before a membership
 * write. A rejected database transaction releases the same admission hold. */
export interface MemberChange {
  readonly prepare: Effect.Effect<void, BwfError.ServiceUnavailableError>
  readonly abort: Effect.Effect<void>
  readonly commit: (changed: boolean) => Effect.Effect<void, BwfError.ServiceUnavailableError>
}

function changeMember<A, E>(
  access: MemberChange | undefined,
  write: Effect.Effect<A, E>,
  changed: (result: A) => boolean,
) {
  if (!access) return write
  // Let each bounded phase settle even if the caller disconnects. Otherwise
  // abort can overtake preparation or reopen admission before COMMIT.
  return access.prepare.pipe(
    Effect.andThen(write),
    Effect.onError(() => access.abort),
    Effect.tap((result) => access.commit(changed(result))),
    Effect.uninterruptible,
  )
}

export interface Interface {
  readonly authorize: (
    userID: User.ID,
    tenantID: Tenant.ID,
    action: Rbac.Action,
  ) => Effect.Effect<
    {
      readonly tenant: Tenant.Info
      readonly role: Tenant.Role
      readonly landingChannelID?: Channel.ID
      readonly name: string
      readonly email: string
    },
    BwfError.ForbiddenError
  >

  readonly listTenants: (userID: User.ID) => Effect.Effect<ReadonlyArray<Tenant.Summary>>

  readonly createTenant: (
    userID: User.ID,
    input: Tenant.CreateInput,
  ) => Effect.Effect<Tenant.Summary, BwfError.ConflictError>

  readonly getTenant: (userID: User.ID, tenantID: Tenant.ID) => Effect.Effect<Tenant.Summary, BwfError.ForbiddenError>

  readonly updateTenant: (
    userID: User.ID,
    tenantID: Tenant.ID,
    input: Tenant.UpdateInput,
  ) => Effect.Effect<Tenant.Info, BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.ConflictError>

  readonly listMembers: (
    userID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<Tenant.Member>, BwfError.ForbiddenError>

  readonly updateMemberRole: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    targetUserID: User.ID,
    role: Tenant.Role,
    access?: MemberChange,
  ) => Effect.Effect<
    Tenant.Member,
    BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >

  readonly removeMember: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    targetUserID: User.ID,
    access?: MemberChange,
  ) => Effect.Effect<
    { readonly removed: boolean },
    BwfError.ForbiddenError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >

  /** The app opened the space on its landing channel, so the next sign-in shouldn't go there again. */
  readonly clearLandingChannel: (userID: User.ID, tenantID: Tenant.ID) => Effect.Effect<void, BwfError.ForbiddenError>

  /** Removes a member and keeps them from rejoining through an invite link. */
  readonly blockMember: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    targetUserID: User.ID,
    access?: MemberChange,
  ) => Effect.Effect<
    { readonly removed: boolean },
    BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >

  readonly unblockMember: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    targetUserID: User.ID,
  ) => Effect.Effect<{ readonly removed: boolean }, BwfError.ForbiddenError>

  readonly listBlocks: (
    actorID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<Tenant.Block>, BwfError.ForbiddenError>

  readonly createInviteLink: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    input: InviteLink.CreateInput,
  ) => Effect.Effect<InviteLink.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  /** Live links: every one for admins, their own for everyone else. */
  readonly listInviteLinks: (
    actorID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<InviteLink.Info>, BwfError.ForbiddenError>

  readonly cancelInviteLink: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    code: InviteLink.Code,
  ) => Effect.Effect<{ readonly removed: boolean }, BwfError.ForbiddenError>

  /** Holding the code is all it takes to look, so `userID` is only there to say whether they already joined. */
  readonly previewInviteLink: (
    code: InviteLink.Code,
    userID?: User.ID,
  ) => Effect.Effect<InviteLink.Preview, BwfError.NotFoundError>

  readonly joinWithInviteLink: (
    userID: User.ID,
    code: InviteLink.Code,
  ) => Effect.Effect<InviteLink.Joined, BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.InvalidRequestError>

  readonly listInvites: (
    userID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<Tenant.Invite>, BwfError.ForbiddenError>

  /** Invites to any email that the person has linked. */
  readonly listMyInvites: (userID: User.ID) => Effect.Effect<ReadonlyArray<Tenant.PendingInvite>>

  readonly acceptInvite: (
    userID: User.ID,
    inviteID: Tenant.InviteID,
  ) => Effect.Effect<Tenant.Summary, BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.InvalidRequestError>

  readonly createInvite: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    input: Tenant.CreateInviteInput,
  ) => Effect.Effect<Tenant.Invite, BwfError.ForbiddenError | BwfError.ConflictError>

  /** Resolves to the email the invite went to, or undefined when it was already gone. */
  readonly cancelInvite: (
    actorID: User.ID,
    tenantID: Tenant.ID,
    inviteID: Tenant.InviteID,
  ) => Effect.Effect<{ readonly email: string } | undefined, BwfError.ForbiddenError>

  readonly listChannels: (
    userID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<Channel.Info>, BwfError.ForbiddenError>

  readonly listAuthorizedInventory: (tenantID: Tenant.ID) => Effect.Effect<{
    readonly channels: ReadonlyArray<Channel.Info>
    readonly projects: ReadonlyArray<Project.Info>
  }>

  readonly createChannel: (
    userID: User.ID,
    tenantID: Tenant.ID,
    input: Channel.CreateInput,
  ) => Effect.Effect<Channel.Info, BwfError.ForbiddenError | BwfError.ConflictError>

  readonly bindChannelSession: (
    userID: User.ID,
    tenantID: Tenant.ID,
    channelID: Channel.ID,
    openCodeSessionID: string,
  ) => Effect.Effect<Channel.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  readonly setChannelRepo: (
    userID: User.ID,
    tenantID: Tenant.ID,
    channelID: Channel.ID,
    repo: GitHub.RepositoryName | null,
  ) => Effect.Effect<Channel.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  readonly updateChannel: (
    userID: User.ID,
    tenantID: Tenant.ID,
    channelID: Channel.ID,
    input: Channel.UpdateInput,
  ) => Effect.Effect<
    Channel.Info,
    BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.ConflictError | BwfError.InvalidRequestError
  >

  /** Deletes only the channel's record; the caller first tears down a Build channel's session and compute. */
  readonly deleteChannel: (
    userID: User.ID,
    tenantID: Tenant.ID,
    channelID: Channel.ID,
  ) => Effect.Effect<{ readonly removed: boolean }, BwfError.ForbiddenError>

  readonly listProjects: (
    userID: User.ID,
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<Project.Info>, BwfError.ForbiddenError>

  readonly getProject: (
    userID: User.ID,
    tenantID: Tenant.ID,
    projectID: Project.ID,
  ) => Effect.Effect<Project.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  readonly createProject: (
    userID: User.ID,
    tenantID: Tenant.ID,
    input: Project.CreateInput,
  ) => Effect.Effect<Project.Info, BwfError.ForbiddenError | BwfError.ConflictError>

  readonly updateProject: (
    userID: User.ID,
    tenantID: Tenant.ID,
    projectID: Project.ID,
    input: Project.UpdateInput,
  ) => Effect.Effect<Project.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  readonly bindProjectCoordinatorSession: (
    userID: User.ID,
    tenantID: Tenant.ID,
    projectID: Project.ID,
    coordinatorSessionID: string,
  ) => Effect.Effect<Project.Info, BwfError.ForbiddenError | BwfError.NotFoundError>

  readonly deleteProject: (
    userID: User.ID,
    tenantID: Tenant.ID,
    projectID: Project.ID,
  ) => Effect.Effect<{ readonly removed: boolean }, BwfError.ForbiddenError>
}

export class Service extends Context.Service<Service, Interface>()("@bwf/ControlPlane") {}

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_INVITES_PAUSE_MS = 24 * 60 * 60 * 1000

// A Build channel is an AI chat with its own compute; its preview origin serves whatever runs there.
function withPreview(channel: Channel.Info, previewDomain: string): Channel.Info {
  if (channel.kind !== "build") return channel
  return new Channel.Info({
    id: channel.id,
    tenantID: channel.tenantID,
    slug: channel.slug,
    name: channel.name,
    kind: channel.kind,
    openCodeSessionID: channel.openCodeSessionID,
    previewURL: `https://${GatewayRouting.previewHostname(channel.id, channel.tenantID, previewDomain)}`,
    repo: channel.repo,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
  })
}

export const layer = (config: Config) => {
  const decorateChannel = (channel: Channel.Info) => withPreview(channel, config.previewDomain)
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* ControlPlaneStore.Service

      const authorize = Effect.fn("ControlPlane.authorize")(function* (
        userID: User.ID,
        tenantID: Tenant.ID,
        action: Rbac.Action,
      ) {
        const membership = yield* store.getMembership(tenantID, userID)
        if (!membership) {
          return yield* new BwfError.ForbiddenError({ message: "Not a member of this tenant." })
        }
        yield* Rbac.requirePermission(membership.role, action)
        return membership
      })

      const countOwners = (tenantID: Tenant.ID) =>
        store.listMembers(tenantID).pipe(Effect.map((members) => members.filter((m) => m.role === "owner").length))

      return Service.of({
        authorize,

        listTenants: (userID) => store.listTenantsForUser(userID),

        createTenant: Effect.fn("ControlPlane.createTenant")(function* (userID, input) {
          const now = yield* Clock.currentTimeMillis
          return yield* store.createTenantWithOwner({
            id: Tenant.ID.create(),
            slug: input.slug,
            name: input.name,
            ownerID: userID,
            defaultChannels: [
              { id: Channel.ID.create(), slug: Slug.make("general"), name: "General", kind: "text" },
              { id: Channel.ID.create(), slug: Slug.make("voice"), name: "General", kind: "voice" },
            ],
            now,
          })
        }),

        getTenant: Effect.fn("ControlPlane.getTenant")(function* (userID, tenantID) {
          const membership = yield* authorize(userID, tenantID, "tenant.read")
          return new Tenant.Summary({
            id: membership.tenant.id,
            slug: membership.tenant.slug,
            name: membership.tenant.name,
            plan: membership.tenant.plan,
            role: membership.role,
            landingChannelID: membership.landingChannelID,
            invitesPausedUntil: membership.tenant.invitesPausedUntil,
            createdAt: membership.tenant.createdAt,
            updatedAt: membership.tenant.updatedAt,
          })
        }),

        updateTenant: Effect.fn("ControlPlane.updateTenant")(function* (userID, tenantID, input) {
          yield* authorize(userID, tenantID, "tenant.manage")
          const now = yield* Clock.currentTimeMillis
          const invitesPausedUntil =
            input.invitesPausedUntil === undefined
              ? undefined
              : input.invitesPausedUntil === null || input.invitesPausedUntil <= now
                ? null
                : Math.min(input.invitesPausedUntil, now + MAX_INVITES_PAUSE_MS)
          return yield* store.updateTenant({
            tenantID,
            name: input.name,
            slug: input.slug,
            invitesPausedUntil,
            now,
          })
        }),

        listMembers: Effect.fn("ControlPlane.listMembers")(function* (userID, tenantID) {
          yield* authorize(userID, tenantID, "tenant.read")
          return yield* store.listMembers(tenantID)
        }),

        updateMemberRole: Effect.fn("ControlPlane.updateMemberRole")(
          function* (actorID, tenantID, targetUserID, role, access) {
            const actor = yield* authorize(actorID, tenantID, "member.manage")
            if (role === "owner" && actor.role !== "owner") {
              return yield* new BwfError.ForbiddenError({ message: "Only an owner can grant the owner role." })
            }
            const target = yield* store.getMembership(tenantID, targetUserID)
            if (!target) {
              return yield* new BwfError.NotFoundError({
                resource: "member",
                id: targetUserID,
                message: "Member not found.",
              })
            }
            if (target.role === "owner" && actor.role !== "owner") {
              return yield* new BwfError.ForbiddenError({ message: "Only an owner can change another owner's role." })
            }
            if (target.role === "owner" && role !== "owner" && (yield* countOwners(tenantID)) <= 1) {
              return yield* new BwfError.InvalidRequestError({
                message: "Tenant must retain at least one owner.",
                field: "role",
              })
            }
            const now = yield* Clock.currentTimeMillis
            return yield* changeMember(
              access,
              store.updateMemberRole({ tenantID, userID: targetUserID, role, now }),
              () => target.role !== role,
            )
          },
        ),

        removeMember: Effect.fn("ControlPlane.removeMember")(function* (actorID, tenantID, targetUserID, access) {
          const actor = yield* authorize(actorID, tenantID, "member.manage")
          const target = yield* store.getMembership(tenantID, targetUserID)
          if (!target) {
            return { removed: false }
          }
          if (target.role === "owner" && actor.role !== "owner") {
            return yield* new BwfError.ForbiddenError({ message: "Only an owner can remove a tenant owner." })
          }
          if (target.role === "owner" && (yield* countOwners(tenantID)) <= 1) {
            return yield* new BwfError.InvalidRequestError({
              message: "Tenant must retain at least one owner.",
            })
          }
          const removed = yield* changeMember(access, store.removeMember(tenantID, targetUserID), (removed) => removed)
          return { removed }
        }),

        clearLandingChannel: Effect.fn("ControlPlane.clearLandingChannel")(function* (userID, tenantID) {
          yield* authorize(userID, tenantID, "tenant.read")
          yield* store.clearLandingChannel(tenantID, userID)
        }),

        blockMember: Effect.fn("ControlPlane.blockMember")(function* (actorID, tenantID, targetUserID, access) {
          const actor = yield* authorize(actorID, tenantID, "member.manage")
          const target = yield* store.getMembership(tenantID, targetUserID)
          if (target?.role === "owner" && actor.role !== "owner") {
            return yield* new BwfError.ForbiddenError({ message: "Only an owner can remove a tenant owner." })
          }
          if (target?.role === "owner" && (yield* countOwners(tenantID)) <= 1) {
            return yield* new BwfError.InvalidRequestError({ message: "Tenant must retain at least one owner." })
          }
          const now = yield* Clock.currentTimeMillis
          return yield* changeMember(
            access,
            store.blockMember({ tenantID, userID: targetUserID, blockedBy: actorID, now }),
            (block) => block.removed,
          )
        }),

        unblockMember: Effect.fn("ControlPlane.unblockMember")(function* (actorID, tenantID, targetUserID) {
          yield* authorize(actorID, tenantID, "member.manage")
          return { removed: yield* store.unblockMember(tenantID, targetUserID) }
        }),

        listBlocks: Effect.fn("ControlPlane.listBlocks")(function* (actorID, tenantID) {
          yield* authorize(actorID, tenantID, "member.manage")
          return yield* store.listBlocks(tenantID)
        }),

        createInviteLink: Effect.fn("ControlPlane.createInviteLink")(function* (actorID, tenantID, input) {
          const actor = yield* authorize(actorID, tenantID, "invite.link")
          const role = input.role ?? (actor.role === "viewer" ? "viewer" : "member")
          // Otherwise a viewer could make themselves a member with a second account.
          if (actor.role === "viewer" && role !== "viewer") {
            return yield* new BwfError.ForbiddenError({ message: "Viewers can only invite viewers." })
          }
          if (input.channelID && !(yield* store.getChannel(tenantID, input.channelID))) {
            return yield* new BwfError.NotFoundError({
              resource: "channel",
              id: input.channelID,
              message: "Channel not found.",
            })
          }
          const now = yield* Clock.currentTimeMillis
          const lifetime =
            input.expiresIn === null
              ? undefined
              : input.expiresIn === undefined
                ? INVITE_TTL_MS
                : input.expiresIn * 1000
          // Hand back their link of the same kind while most of its life is left, so sharing
          // twice doesn't leave two links to keep track of. A link with limited uses is always new.
          const reusable = (yield* store.listInviteLinks(tenantID, now)).find(
            (link) =>
              input.maxUses === undefined &&
              link.maxUses === undefined &&
              link.createdBy === actorID &&
              link.role === role &&
              link.channelID === input.channelID &&
              (link.expiresAt === undefined ? undefined : link.expiresAt - link.createdAt) === lifetime &&
              (lifetime === undefined || now - link.createdAt < lifetime / 2),
          )
          if (reusable) return reusable
          return yield* store.createInviteLink({
            code: InviteLink.Code.create(),
            tenantID,
            channelID: input.channelID,
            role,
            createdBy: actorID,
            expiresAt: lifetime === undefined ? undefined : now + lifetime,
            maxUses: input.maxUses,
            now,
          })
        }),

        listInviteLinks: Effect.fn("ControlPlane.listInviteLinks")(function* (actorID, tenantID) {
          const actor = yield* authorize(actorID, tenantID, "invite.link")
          const now = yield* Clock.currentTimeMillis
          const links = yield* store.listInviteLinks(tenantID, now)
          if (Rbac.allows(actor.role, "member.manage")) return links
          return links.filter((link) => link.createdBy === actorID)
        }),

        cancelInviteLink: Effect.fn("ControlPlane.cancelInviteLink")(function* (actorID, tenantID, code) {
          const actor = yield* authorize(actorID, tenantID, "invite.link")
          const found = yield* store.getInviteLink(code)
          if (!found || found.link.tenantID !== tenantID) return { removed: false }
          if (found.link.createdBy !== actorID && !Rbac.allows(actor.role, "member.manage")) {
            return yield* new BwfError.ForbiddenError({ message: "Only its maker or an admin can cancel this link." })
          }
          const now = yield* Clock.currentTimeMillis
          return { removed: yield* store.cancelInviteLink(code, now) }
        }),

        previewInviteLink: Effect.fn("ControlPlane.previewInviteLink")(function* (code, userID) {
          const found = yield* store.getInviteLink(code)
          if (!found) {
            return yield* new BwfError.NotFoundError({
              resource: "invite-link",
              id: code,
              message: "This invite link doesn't exist. Check that you have all of it.",
            })
          }
          const now = yield* Clock.currentTimeMillis
          return new InviteLink.Preview({
            code,
            state: InviteLink.state(found.link, now, found.invitesPausedUntil),
            tenantID: found.link.tenantID,
            tenantName: found.tenantName,
            invitedByName: found.link.createdByName,
            role: found.link.role,
            channel: found.channel,
            member: userID ? Boolean(yield* store.getMembership(found.link.tenantID, userID)) : undefined,
            memberCount: found.memberCount,
          })
        }),

        joinWithInviteLink: Effect.fn("ControlPlane.joinWithInviteLink")(function* (userID, code) {
          const now = yield* Clock.currentTimeMillis
          return yield* store.joinWithInviteLink({ code, userID, now })
        }),

        listInvites: Effect.fn("ControlPlane.listInvites")(function* (userID, tenantID) {
          // Who is invited is an email, and only those who invite see it.
          yield* authorize(userID, tenantID, "member.manage")
          return yield* store.listInvitesForTenant(tenantID)
        }),

        listMyInvites: Effect.fn("ControlPlane.listMyInvites")(function* (userID) {
          const now = yield* Clock.currentTimeMillis
          const linked = yield* store.listUserEmails(userID)
          if (linked.length === 0) return []
          return yield* store.listPendingInvitesForEmails(
            linked.map((one) => one.email),
            now,
          )
        }),

        acceptInvite: Effect.fn("ControlPlane.acceptInvite")(function* (userID, inviteID) {
          const now = yield* Clock.currentTimeMillis
          const linked = yield* store.listUserEmails(userID)
          return yield* store.acceptInvite({ inviteID, userID, emails: linked.map((one) => one.email), now })
        }),

        createInvite: Effect.fn("ControlPlane.createInvite")(function* (actorID, tenantID, input) {
          const actor = yield* authorize(actorID, tenantID, "member.manage")
          if (input.role === "owner" && actor.role !== "owner") {
            return yield* new BwfError.ForbiddenError({ message: "Only an owner can invite another owner." })
          }
          const now = yield* Clock.currentTimeMillis
          return yield* store.createInvite({
            id: Tenant.InviteID.create(),
            tenantID,
            email: input.email.toLowerCase(),
            role: input.role,
            invitedBy: actorID,
            expiresAt: now + INVITE_TTL_MS,
            now,
          })
        }),

        cancelInvite: Effect.fn("ControlPlane.cancelInvite")(function* (actorID, tenantID, inviteID) {
          yield* authorize(actorID, tenantID, "member.manage")
          return yield* store.cancelInvite(tenantID, inviteID)
        }),

        listChannels: Effect.fn("ControlPlane.listChannels")(function* (userID, tenantID) {
          yield* authorize(userID, tenantID, "channel.read")
          return (yield* store.listChannels(tenantID)).map(decorateChannel)
        }),

        listAuthorizedInventory: Effect.fn("ControlPlane.listAuthorizedInventory")(function* (tenantID) {
          const [channels, projects] = yield* Effect.all([store.listChannels(tenantID), store.listProjects(tenantID)], {
            concurrency: "unbounded",
          })
          return { channels: channels.map(decorateChannel), projects }
        }),

        createChannel: Effect.fn("ControlPlane.createChannel")(function* (userID, tenantID, input) {
          yield* authorize(userID, tenantID, "channel.manage")
          const now = yield* Clock.currentTimeMillis
          const created = yield* store.createChannel({
            id: Channel.ID.create(),
            tenantID,
            slug: input.slug,
            name: input.name,
            kind: input.kind,
            openCodeSessionID: input.openCodeSessionID,
            now,
          })
          return decorateChannel(created)
        }),

        bindChannelSession: Effect.fn("ControlPlane.bindChannelSession")(
          function* (userID, tenantID, channelID, openCodeSessionID) {
            yield* authorize(userID, tenantID, "channel.write")
            const now = yield* Clock.currentTimeMillis
            return decorateChannel(yield* store.bindChannelSession({ tenantID, channelID, openCodeSessionID, now }))
          },
        ),

        setChannelRepo: Effect.fn("ControlPlane.setChannelRepo")(function* (userID, tenantID, channelID, repo) {
          yield* authorize(userID, tenantID, "channel.manage")
          const now = yield* Clock.currentTimeMillis
          return decorateChannel(yield* store.setChannelRepo({ tenantID, channelID, repo, now }))
        }),

        updateChannel: Effect.fn("ControlPlane.updateChannel")(function* (userID, tenantID, channelID, input) {
          yield* authorize(userID, tenantID, "channel.manage")
          if (input.name === undefined && input.slug === undefined) {
            return yield* new BwfError.InvalidRequestError({ message: "Provide a name or slug to update." })
          }
          const now = yield* Clock.currentTimeMillis
          return decorateChannel(
            yield* store.updateChannel({
              tenantID,
              channelID,
              name: input.name,
              slug: input.slug,
              now,
            }),
          )
        }),

        deleteChannel: Effect.fn("ControlPlane.deleteChannel")(function* (userID, tenantID, channelID) {
          yield* authorize(userID, tenantID, "channel.manage")
          return { removed: yield* store.deleteChannel(tenantID, channelID) }
        }),

        listProjects: Effect.fn("ControlPlane.listProjects")(function* (userID, tenantID) {
          yield* authorize(userID, tenantID, "channel.read")
          return yield* store.listProjects(tenantID)
        }),

        getProject: Effect.fn("ControlPlane.getProject")(function* (userID, tenantID, projectID) {
          yield* authorize(userID, tenantID, "channel.read")
          const project = yield* store.getProject(tenantID, projectID)
          if (!project) {
            return yield* new BwfError.NotFoundError({
              resource: "project",
              id: projectID,
              message: "Project not found.",
            })
          }
          return project
        }),

        createProject: Effect.fn("ControlPlane.createProject")(function* (userID, tenantID, input) {
          yield* authorize(userID, tenantID, "channel.write")
          const now = yield* Clock.currentTimeMillis
          const projects = yield* store.listProjects(tenantID)
          return yield* store.createProject({
            id: Project.ID.create(),
            tenantID,
            slug: input.slug,
            name: input.name,
            status: input.status,
            summary: input.summary,
            icon: ProjectIcon.random(projects.map((project) => project.icon)),
            instructions: input.instructions,
            repo: input.repo,
            now,
          })
        }),

        updateProject: Effect.fn("ControlPlane.updateProject")(function* (userID, tenantID, projectID, input) {
          yield* authorize(userID, tenantID, "channel.write")
          const now = yield* Clock.currentTimeMillis
          return yield* store.updateProject({
            tenantID,
            projectID,
            name: input.name,
            status: input.status,
            summary: input.summary,
            instructions: input.instructions,
            repo: input.repo,
            now,
          })
        }),

        bindProjectCoordinatorSession: Effect.fn("ControlPlane.bindProjectCoordinatorSession")(
          function* (userID, tenantID, projectID, coordinatorSessionID) {
            yield* authorize(userID, tenantID, "channel.write")
            const now = yield* Clock.currentTimeMillis
            return yield* store.bindProjectCoordinatorSession({ tenantID, projectID, coordinatorSessionID, now })
          },
        ),

        deleteProject: Effect.fn("ControlPlane.deleteProject")(function* (userID, tenantID, projectID) {
          yield* authorize(userID, tenantID, "channel.write")
          return { removed: yield* store.deleteProject(tenantID, projectID) }
        }),
      })
    }),
  )
}
