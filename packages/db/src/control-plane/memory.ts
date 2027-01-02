export * as MemoryControlPlaneStore from "./memory.js"

import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { InviteLink } from "@bwf/schema/invite-link"
import type { Profile } from "@bwf/schema/profile"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer } from "effect"
import { AttentionMcp } from "@bwf/core/attention/mcp"
import { ControlPlaneStore } from "./repository.js"

const memberKey = (tenantID: Tenant.ID, userID: User.ID) => `${tenantID}:${userID}`

/** `undefined` keeps what there is, `null` takes it away. */
function patched<T>(current: T | undefined, next: T | null | undefined): T | undefined {
  if (next === undefined) return current
  return next ?? undefined
}

function copyInviteLink(
  link: InviteLink.Info,
  patch: { readonly channelID?: Channel.ID; readonly cancelledAt?: number; readonly uses?: number },
): InviteLink.Info {
  return new InviteLink.Info({
    code: link.code,
    tenantID: link.tenantID,
    channelID: "channelID" in patch ? patch.channelID : link.channelID,
    role: link.role,
    createdBy: link.createdBy,
    createdByName: link.createdByName,
    expiresAt: link.expiresAt,
    maxUses: link.maxUses,
    uses: patch.uses ?? link.uses,
    cancelledAt: "cancelledAt" in patch ? patch.cancelledAt : link.cancelledAt,
    createdAt: link.createdAt,
  })
}

function copyChannel(
  channel: Channel.Info,
  patch: {
    readonly name?: string
    readonly slug?: Channel.Info["slug"]
    readonly openCodeSessionID?: string
    readonly repo?: Channel.Info["repo"]
    readonly updatedAt: number
  },
): Channel.Info {
  return new Channel.Info({
    id: channel.id,
    tenantID: channel.tenantID,
    slug: patch.slug ?? channel.slug,
    name: patch.name ?? channel.name,
    kind: channel.kind,
    openCodeSessionID: "openCodeSessionID" in patch ? patch.openCodeSessionID : channel.openCodeSessionID,
    previewURL: channel.previewURL,
    repo: "repo" in patch ? patch.repo : channel.repo,
    createdAt: channel.createdAt,
    updatedAt: patch.updatedAt,
  })
}

function copyProject(
  project: Project.Info,
  patch: {
    readonly name?: string
    readonly status?: Project.Info["status"]
    readonly summary?: string
    readonly icon?: string
    readonly instructions?: string
    readonly repo?: Project.Info["repo"]
    readonly coordinatorSessionID?: string
    readonly updatedAt: number
  },
): Project.Info {
  return new Project.Info({
    id: project.id,
    tenantID: project.tenantID,
    slug: project.slug,
    name: patch.name ?? project.name,
    status: "status" in patch ? patch.status : project.status,
    summary: "summary" in patch ? patch.summary : project.summary,
    icon: "icon" in patch ? patch.icon : project.icon,
    instructions: "instructions" in patch ? patch.instructions : project.instructions,
    repo: "repo" in patch ? patch.repo : project.repo,
    coordinatorSessionID: "coordinatorSessionID" in patch ? patch.coordinatorSessionID : project.coordinatorSessionID,
    createdAt: project.createdAt,
    updatedAt: patch.updatedAt,
  })
}

export const layer = () =>
  Layer.sync(ControlPlaneStore.Service, () => {
    const users = new Map<User.ID, User.Info>()
    const tenants = new Map<Tenant.ID, Tenant.Info>()
    const members = new Map<
      string,
      {
        tenantID: Tenant.ID
        userID: User.ID
        role: Tenant.Role
        landingChannelID?: Channel.ID
        name?: string
        about?: string
        picture?: Profile.Picture
        hue?: number
        email?: string
        createdAt: number
        updatedAt: number
      }
    >()
    const looks = new Map<User.ID, Omit<Profile.Base, "name">>()
    const links = new Map<InviteLink.Code, InviteLink.Info>()
    const blocks = new Map<string, Tenant.Block>()
    const invites = new Map<Tenant.InviteID, Tenant.Invite>()
    const channels = new Map<Channel.ID, Channel.Info>()
    const projects = new Map<Project.ID, Project.Info>()
    const installations = new Map<
      string,
      { readonly tenantID: Tenant.ID; readonly installation: GitHub.Installation }
    >()
    const braidSources = new Map<Tenant.ID, ControlPlaneStore.BraidSourceRecord>()
    const agentTokens = new Map<string, ControlPlaneStore.AgentApiTokenRecord>()
    const userEmails = new Map<
      string,
      {
        readonly email: string
        readonly userID: User.ID
        readonly isPrimary: boolean
        readonly displayName?: string
        readonly verifiedAt: number
        readonly createdAt: number
        readonly updatedAt: number
      }
    >()
    const emailLinkCodes = new Map<
      string,
      {
        readonly id: string
        readonly userID: User.ID
        readonly email: string
        readonly codeHash: string
        readonly guesses: number
        readonly expiresAt: number
        readonly createdAt: number
      }
    >()
    const ROLE_RANK = { owner: 3, admin: 2, member: 1, viewer: 1 } satisfies Record<Tenant.Role, number>
    const roleRank = (role: Tenant.Role) => ROLE_RANK[role]
    const tenantInstallations = (tenantID: Tenant.ID) =>
      Array.from(installations.values()).flatMap((entry) => (entry.tenantID === tenantID ? [entry.installation] : []))

    const toMember = (member: NonNullable<ReturnType<typeof members.get>>, user: User.Info) => {
      const look = looks.get(user.id)
      const picture = member.picture ?? look?.picture
      return new Tenant.Member({
        tenantID: member.tenantID,
        userID: member.userID,
        role: member.role,
        name: member.name ?? user.name,
        avatarURL: user.avatarURL,
        about: member.about ?? look?.about,
        picture: picture === "letter" ? undefined : picture,
        hue: member.hue ?? look?.hue,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
      })
    }

    return ControlPlaneStore.Service.of({
      getUser: (userID) => Effect.sync(() => users.get(userID)),

      findUserByEmail: (email) =>
        Effect.sync(() => {
          const normalized = email.trim().toLowerCase()
          const linked = userEmails.get(normalized)
          if (linked) {
            const owner = users.get(linked.userID)
            if (owner) return owner
          }
          return Array.from(users.values()).find((user) => user.email.toLowerCase() === normalized)
        }),

      upsertUser: (input) =>
        Effect.sync(() => {
          const normalized = input.email.trim().toLowerCase()
          const existing = users.get(input.id)
          const next = new User.Info({
            id: input.id,
            email: existing?.email ?? normalized,
            name: existing?.name ?? input.name,
            avatarURL: input.avatarURL,
            createdAt: existing?.createdAt ?? input.now,
            updatedAt: input.now,
          })
          users.set(input.id, next)
          const linked = Array.from(userEmails.values()).some((entry) => entry.userID === input.id)
          if (!linked && !userEmails.has(next.email)) {
            userEmails.set(next.email, {
              email: next.email,
              userID: input.id,
              isPrimary: true,
              verifiedAt: input.now,
              createdAt: input.now,
              updatedAt: input.now,
            })
          }
          return next
        }),

      listTenantsForUser: (userID) =>
        Effect.sync(() =>
          Array.from(members.values())
            .filter((member) => member.userID === userID)
            .flatMap((member) => {
              const tenant = tenants.get(member.tenantID)
              if (!tenant) return []
              return [
                new Tenant.Summary({
                  id: tenant.id,
                  slug: tenant.slug,
                  name: tenant.name,
                  plan: tenant.plan,
                  role: member.role,
                  landingChannelID: member.landingChannelID,
                  invitesPausedUntil: tenant.invitesPausedUntil,
                  createdAt: tenant.createdAt,
                  updatedAt: tenant.updatedAt,
                }),
              ]
            }),
        ),

      getMembership: (tenantID, userID) =>
        Effect.sync(() => {
          const tenant = tenants.get(tenantID)
          const member = members.get(memberKey(tenantID, userID))
          const user = users.get(userID)
          if (!tenant || !member) return undefined
          return {
            tenant,
            role: member.role,
            landingChannelID: member.landingChannelID,
            name: member.name ?? user?.name ?? "",
            email: member.email ?? user?.email ?? "",
          }
        }),

      createTenantWithOwner: (input) =>
        Effect.suspend(() => {
          const taken = Array.from(tenants.values()).some((tenant) => tenant.slug === input.slug)
          if (taken) {
            return Effect.fail(
              new BwfError.ConflictError({ resource: "tenant", message: "Tenant slug already exists." }),
            )
          }
          const tenant = new Tenant.Info({
            id: input.id,
            slug: input.slug,
            name: input.name,
            plan: "free",
            createdAt: input.now,
            updatedAt: input.now,
          })
          tenants.set(tenant.id, tenant)
          members.set(memberKey(tenant.id, input.ownerID), {
            tenantID: tenant.id,
            userID: input.ownerID,
            role: "owner",
            createdAt: input.now,
            updatedAt: input.now,
          })
          input.defaultChannels.forEach((item) => {
            channels.set(
              item.id,
              new Channel.Info({
                id: item.id,
                tenantID: tenant.id,
                slug: item.slug,
                name: item.name,
                kind: item.kind,
                createdAt: input.now,
                updatedAt: input.now,
              }),
            )
          })
          return Effect.succeed(
            new Tenant.Summary({
              id: tenant.id,
              slug: tenant.slug,
              name: tenant.name,
              plan: tenant.plan,
              role: "owner",
              createdAt: tenant.createdAt,
              updatedAt: tenant.updatedAt,
            }),
          )
        }),

      updateTenant: (input) =>
        Effect.gen(function* () {
          const existing = tenants.get(input.tenantID)
          if (!existing) {
            return yield* new BwfError.NotFoundError({
              resource: "tenant",
              id: input.tenantID,
              message: "Tenant not found.",
            })
          }
          if (
            input.slug !== undefined &&
            Array.from(tenants.values()).some((tenant) => tenant.id !== existing.id && tenant.slug === input.slug)
          ) {
            return yield* new BwfError.ConflictError({ resource: "tenant", message: "Tenant slug already exists." })
          }
          const updated = new Tenant.Info({
            id: existing.id,
            slug: input.slug ?? existing.slug,
            name: input.name ?? existing.name,
            plan: existing.plan,
            invitesPausedUntil:
              input.invitesPausedUntil === undefined
                ? existing.invitesPausedUntil
                : input.invitesPausedUntil === null
                  ? undefined
                  : input.invitesPausedUntil,
            createdAt: existing.createdAt,
            updatedAt: input.now,
          })
          tenants.set(updated.id, updated)
          return updated
        }),

      listMemberUserIDsForTenants: (tenantIDs) =>
        Effect.sync(() => {
          const wanted = new Set(tenantIDs)
          return Array.from(members.values())
            .filter((member) => wanted.has(member.tenantID))
            .map((member) => ({ tenantID: member.tenantID, userID: member.userID }))
        }),

      listMembers: (tenantID) =>
        Effect.sync(() =>
          Array.from(members.values())
            .filter((member) => member.tenantID === tenantID)
            .flatMap((member) => {
              const user = users.get(member.userID)
              return user ? [toMember(member, user)] : []
            }),
        ),

      listMemberEmails: (tenantID) =>
        Effect.sync(() =>
          Array.from(members.values()).flatMap((member) => {
            const user = users.get(member.userID)
            if (member.tenantID !== tenantID || !user) return []
            return [{ userID: user.id, name: member.name ?? user.name, email: member.email ?? user.email }]
          }),
        ),

      getProfile: (userID) =>
        Effect.sync(() => {
          const user = users.get(userID)
          if (!user) return undefined
          return {
            base: { name: user.name, ...looks.get(userID) },
            spaces: Array.from(members.values())
              .filter((member) => member.userID === userID)
              .sort((a, b) => a.createdAt - b.createdAt)
              .map((member) => ({
                tenantID: member.tenantID,
                name: member.name,
                about: member.about,
                picture: member.picture,
                hue: member.hue,
                email: member.email,
                joinedAt: member.createdAt,
              })),
          }
        }),

      updateBaseProfile: (input) =>
        Effect.sync(() => {
          const user = users.get(input.userID)
          if (!user) return
          const look = looks.get(input.userID)
          users.set(
            input.userID,
            new User.Info({
              id: user.id,
              email: user.email,
              name: input.patch.name ?? user.name,
              avatarURL: user.avatarURL,
              createdAt: user.createdAt,
              updatedAt: input.now,
            }),
          )
          looks.set(input.userID, {
            about: patched(look?.about, input.patch.about) || undefined,
            picture: patched(look?.picture, input.patch.picture),
            hue: patched(look?.hue, input.patch.hue),
          })
        }),

      updateSpaceProfile: (input) =>
        Effect.gen(function* () {
          const email = input.patch.email?.trim().toLowerCase()
          if (email && userEmails.get(email)?.userID !== input.userID) {
            return yield* new BwfError.InvalidRequestError({
              message: "Link this email to your account first.",
              field: "email",
            })
          }
          const key = memberKey(input.tenantID, input.userID)
          const member = members.get(key)
          if (!member) {
            return yield* new BwfError.NotFoundError({
              resource: "member",
              id: input.tenantID,
              message: "You are not in this space.",
            })
          }
          members.set(key, {
            ...member,
            name: patched(member.name, input.patch.name),
            about: patched(member.about, input.patch.about) || undefined,
            picture: patched(member.picture, input.patch.picture),
            hue: patched(member.hue, input.patch.hue),
            email: patched(member.email, input.patch.email === null ? null : email),
            updatedAt: input.now,
          })
        }),

      updateMemberRole: (input) =>
        Effect.suspend(() => {
          const key = memberKey(input.tenantID, input.userID)
          const existing = members.get(key)
          const user = users.get(input.userID)
          if (!existing || !user) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "member", id: input.userID, message: "Member not found." }),
            )
          }
          const next = { ...existing, role: input.role, updatedAt: input.now }
          members.set(key, next)
          return Effect.succeed(toMember(next, user))
        }),

      removeMember: (tenantID, userID) =>
        Effect.suspend(() => {
          const key = memberKey(tenantID, userID)
          const existing = members.get(key)
          if (!existing) return Effect.succeed(false)
          if (existing.role === "owner") {
            const owners = Array.from(members.values()).filter(
              (member) => member.tenantID === tenantID && member.role === "owner",
            )
            if (owners.length <= 1) {
              return Effect.fail(
                new BwfError.InvalidRequestError({ message: "Tenant must retain at least one owner." }),
              )
            }
          }
          return Effect.succeed(members.delete(key))
        }),

      clearLandingChannel: (tenantID, userID) =>
        Effect.sync(() => {
          const member = members.get(memberKey(tenantID, userID))
          if (member) members.set(memberKey(tenantID, userID), { ...member, landingChannelID: undefined })
        }),

      blockMember: (input) =>
        Effect.gen(function* () {
          const key = memberKey(input.tenantID, input.userID)
          const member = members.get(key)
          const user = users.get(input.userID)
          if (!user || (!member && !blocks.has(key))) {
            return yield* new BwfError.NotFoundError({
              resource: "member",
              id: input.userID,
              message: "Member not found.",
            })
          }
          if (!blocks.has(key)) {
            blocks.set(
              key,
              new Tenant.Block({
                tenantID: input.tenantID,
                userID: user.id,
                name: user.name,
                avatarURL: user.avatarURL,
                blockedBy: input.blockedBy,
                createdAt: input.now,
              }),
            )
          }
          invites.forEach((invite, id) => {
            if (invite.tenantID !== input.tenantID || invite.acceptedAt !== undefined) return
            if (invite.email === user.email.toLowerCase()) invites.delete(id)
          })
          return { removed: members.delete(key) }
        }),

      unblockMember: (tenantID, userID) => Effect.sync(() => blocks.delete(memberKey(tenantID, userID))),

      listBlocks: (tenantID) =>
        Effect.sync(() => Array.from(blocks.values()).filter((block) => block.tenantID === tenantID)),

      createInviteLink: (input) =>
        Effect.sync(() => {
          const link = new InviteLink.Info({
            code: input.code,
            tenantID: input.tenantID,
            channelID: input.channelID,
            role: input.role,
            createdBy: input.createdBy,
            createdByName: users.get(input.createdBy)?.name ?? "",
            expiresAt: input.expiresAt,
            maxUses: input.maxUses,
            uses: 0,
            createdAt: input.now,
          })
          links.set(link.code, link)
          return link
        }),

      listInviteLinks: (tenantID, now) =>
        Effect.sync(() =>
          Array.from(links.values())
            .filter((link) => link.tenantID === tenantID && InviteLink.state(link, now) === "live")
            .toReversed(),
        ),

      getInviteLink: (code) =>
        Effect.sync(() => {
          const link = links.get(code)
          const tenant = link ? tenants.get(link.tenantID) : undefined
          if (!link || !tenant) return undefined
          const channel = link.channelID ? channels.get(link.channelID) : undefined
          const memberCount = Array.from(members.values()).filter((member) => member.tenantID === tenant.id).length
          return {
            link: copyInviteLink(link, { channelID: channel?.id }),
            tenantName: tenant.name,
            invitesPausedUntil: tenant.invitesPausedUntil,
            memberCount,
            channel: channel ? { id: channel.id, name: channel.name, kind: channel.kind } : undefined,
          }
        }),

      cancelInviteLink: (code, now) =>
        Effect.sync(() => {
          const link = links.get(code)
          if (!link || link.cancelledAt !== undefined) return false
          links.set(code, copyInviteLink(link, { cancelledAt: now }))
          return true
        }),

      joinWithInviteLink: (input) =>
        Effect.gen(function* () {
          const link = links.get(input.code)
          const tenant = link ? tenants.get(link.tenantID) : undefined
          if (!link || !tenant) {
            return yield* new BwfError.NotFoundError({
              resource: "invite-link",
              id: input.code,
              message: "Invite link not found.",
            })
          }
          const key = memberKey(tenant.id, input.userID)
          const channelID = link.channelID && channels.has(link.channelID) ? link.channelID : undefined
          const existing = members.get(key)
          if (!existing) {
            if (blocks.has(key)) {
              return yield* new BwfError.ForbiddenError({ message: "You can't join this space." })
            }
            const state = InviteLink.state(link, input.now, tenant.invitesPausedUntil)
            if (state !== "live") {
              return yield* new BwfError.InvalidRequestError({ message: InviteLink.deadMessage[state] })
            }
            members.set(key, {
              tenantID: tenant.id,
              userID: input.userID,
              role: link.role,
              landingChannelID: channelID,
              createdAt: input.now,
              updatedAt: input.now,
            })
            links.set(link.code, copyInviteLink(link, { uses: link.uses + 1 }))
          }
          return new InviteLink.Joined({
            tenant: new Tenant.Summary({
              id: tenant.id,
              slug: tenant.slug,
              name: tenant.name,
              plan: tenant.plan,
              role: existing?.role ?? link.role,
              landingChannelID: existing ? existing.landingChannelID : channelID,
              invitesPausedUntil: tenant.invitesPausedUntil,
              createdAt: tenant.createdAt,
              updatedAt: tenant.updatedAt,
            }),
            channelID,
            joined: !existing,
          })
        }),

      listInvitesForTenant: (tenantID) =>
        Effect.sync(() =>
          Array.from(invites.values()).filter(
            (invite) => invite.tenantID === tenantID && invite.acceptedAt === undefined,
          ),
        ),

      listPendingInvitesForEmail: (email, now) =>
        Effect.sync(() => {
          const normalized = email.toLowerCase()
          return Array.from(invites.values())
            .filter(
              (invite) =>
                invite.email.toLowerCase() === normalized && invite.acceptedAt === undefined && invite.expiresAt > now,
            )
            .flatMap((invite) => {
              const tenant = tenants.get(invite.tenantID)
              if (!tenant) return []
              return [
                new Tenant.PendingInvite({
                  id: invite.id,
                  tenantID: invite.tenantID,
                  tenantName: tenant.name,
                  tenantSlug: tenant.slug,
                  email: invite.email,
                  role: invite.role,
                  invitedBy: invite.invitedBy,
                  expiresAt: invite.expiresAt,
                  createdAt: invite.createdAt,
                }),
              ]
            })
        }),

      listPendingInvitesForEmails: (emails, now) =>
        Effect.sync(() => {
          const normalized = new Set(emails.map((email) => email.toLowerCase()))
          if (normalized.size === 0) return []
          return Array.from(invites.values())
            .filter(
              (invite) =>
                normalized.has(invite.email.toLowerCase()) && invite.acceptedAt === undefined && invite.expiresAt > now,
            )
            .flatMap((invite) => {
              const tenant = tenants.get(invite.tenantID)
              if (!tenant) return []
              return [
                new Tenant.PendingInvite({
                  id: invite.id,
                  tenantID: invite.tenantID,
                  tenantName: tenant.name,
                  tenantSlug: tenant.slug,
                  email: invite.email,
                  role: invite.role,
                  invitedBy: invite.invitedBy,
                  expiresAt: invite.expiresAt,
                  createdAt: invite.createdAt,
                }),
              ]
            })
        }),

      acceptInvite: (input) =>
        Effect.gen(function* () {
          const invite = invites.get(input.inviteID)
          if (!invite || invite.acceptedAt !== undefined) {
            return yield* new BwfError.NotFoundError({
              resource: "invite",
              id: input.inviteID,
              message: "Invitation not found.",
            })
          }
          if (!input.emails.includes(invite.email.toLowerCase())) {
            return yield* new BwfError.ForbiddenError({
              message: "This invitation belongs to a different email address.",
            })
          }
          if (invite.expiresAt <= input.now) {
            return yield* new BwfError.InvalidRequestError({ message: "This invitation has expired." })
          }
          const tenant = tenants.get(invite.tenantID)
          if (!tenant) {
            return yield* new BwfError.NotFoundError({
              resource: "tenant",
              id: invite.tenantID,
              message: "Tenant not found.",
            })
          }
          const key = memberKey(tenant.id, input.userID)
          const existingMember = members.get(key)
          const assignedRole = existingMember ? existingMember.role : invite.role
          if (!existingMember) {
            members.set(key, {
              tenantID: tenant.id,
              userID: input.userID,
              role: assignedRole,
              createdAt: input.now,
              updatedAt: input.now,
            })
          }
          blocks.delete(key)
          invites.set(
            invite.id,
            new Tenant.Invite({
              id: invite.id,
              tenantID: invite.tenantID,
              email: invite.email,
              role: invite.role,
              invitedBy: invite.invitedBy,
              expiresAt: invite.expiresAt,
              acceptedAt: input.now,
              createdAt: invite.createdAt,
              emailDelivered: invite.emailDelivered,
            }),
          )
          return new Tenant.Summary({
            id: tenant.id,
            slug: tenant.slug,
            name: tenant.name,
            plan: tenant.plan,
            role: assignedRole,
            createdAt: tenant.createdAt,
            updatedAt: tenant.updatedAt,
          })
        }),

      createInvite: (input) =>
        Effect.suspend(() => {
          const normalized = input.email.toLowerCase()
          for (const [id, existing] of invites.entries()) {
            if (
              existing.tenantID === input.tenantID &&
              existing.email.toLowerCase() === normalized &&
              existing.acceptedAt === undefined &&
              existing.expiresAt <= input.now
            ) {
              invites.delete(id)
            }
          }
          const duplicate = Array.from(invites.values()).some(
            (existing) =>
              existing.tenantID === input.tenantID &&
              existing.email.toLowerCase() === normalized &&
              existing.acceptedAt === undefined &&
              existing.expiresAt > input.now,
          )
          if (duplicate) {
            return Effect.fail(
              new BwfError.ConflictError({
                resource: "invite",
                message: "A pending invitation already exists for this email.",
              }),
            )
          }
          const invite = new Tenant.Invite({
            id: input.id,
            tenantID: input.tenantID,
            email: normalized,
            role: input.role,
            invitedBy: input.invitedBy,
            expiresAt: input.expiresAt,
            createdAt: input.now,
          })
          invites.set(invite.id, invite)
          return Effect.succeed(invite)
        }),

      cancelInvite: (tenantID, inviteID) =>
        Effect.sync(() => {
          const invite = invites.get(inviteID)
          if (!invite || invite.tenantID !== tenantID || invite.acceptedAt !== undefined) return undefined
          invites.delete(inviteID)
          return { email: invite.email }
        }),

      listChannels: (tenantID) =>
        Effect.sync(() => Array.from(channels.values()).filter((channel) => channel.tenantID === tenantID)),

      getChannel: (tenantID, channelID) =>
        Effect.sync(() => {
          const channel = channels.get(channelID)
          return channel && channel.tenantID === tenantID ? channel : undefined
        }),

      createChannel: (input) =>
        Effect.suspend(() => {
          const taken = Array.from(channels.values()).some(
            (channel) => channel.tenantID === input.tenantID && channel.slug === input.slug,
          )
          if (taken) {
            return Effect.fail(
              new BwfError.ConflictError({ resource: "channel", message: "Channel slug already exists in tenant." }),
            )
          }
          const channel = new Channel.Info({
            id: input.id,
            tenantID: input.tenantID,
            slug: input.slug,
            name: input.name,
            kind: input.kind,
            openCodeSessionID: input.openCodeSessionID,
            createdAt: input.now,
            updatedAt: input.now,
          })
          channels.set(channel.id, channel)
          return Effect.succeed(channel)
        }),

      bindChannelSession: (input) =>
        Effect.suspend(() => {
          const existing = channels.get(input.channelID)
          if (!existing || existing.tenantID !== input.tenantID) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "channel", id: input.channelID, message: "Channel not found." }),
            )
          }
          const updated = copyChannel(existing, {
            openCodeSessionID: input.openCodeSessionID,
            updatedAt: input.now,
          })
          channels.set(updated.id, updated)
          return Effect.succeed(updated)
        }),

      setChannelRepo: (input) =>
        Effect.suspend(() => {
          const existing = channels.get(input.channelID)
          if (!existing || existing.tenantID !== input.tenantID) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "channel", id: input.channelID, message: "Channel not found." }),
            )
          }
          const updated = copyChannel(existing, { repo: input.repo ?? undefined, updatedAt: input.now })
          channels.set(updated.id, updated)
          return Effect.succeed(updated)
        }),

      updateChannel: (input) =>
        Effect.suspend<Channel.Info, BwfError.NotFoundError | BwfError.ConflictError, never>(() => {
          const existing = channels.get(input.channelID)
          if (!existing || existing.tenantID !== input.tenantID) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "channel", id: input.channelID, message: "Channel not found." }),
            )
          }
          if (input.slug !== undefined && input.slug !== existing.slug) {
            const taken = Array.from(channels.values()).some(
              (channel) =>
                channel.tenantID === input.tenantID && channel.id !== existing.id && channel.slug === input.slug,
            )
            if (taken) {
              return Effect.fail(
                new BwfError.ConflictError({ resource: "channel", message: "Channel slug already exists in tenant." }),
              )
            }
          }
          const updated = copyChannel(existing, {
            name: input.name ?? existing.name,
            slug: input.slug ?? existing.slug,
            updatedAt: input.now,
          })
          channels.set(updated.id, updated)
          return Effect.succeed(updated)
        }),

      deleteChannel: (tenantID, channelID) =>
        Effect.sync(() => channels.get(channelID)?.tenantID === tenantID && channels.delete(channelID)),

      listGitHubInstallations: (tenantID) => Effect.sync(() => tenantInstallations(tenantID)),

      listTenantIDsByGitHubInstallation: (installationID) =>
        Effect.sync(() =>
          Array.from(installations.values())
            .filter((item) => item.installation.id === installationID)
            .map((item) => item.tenantID),
        ),

      addGitHubInstallations: (input) =>
        Effect.sync(() => {
          input.installations.forEach((installation) => {
            const key = `${input.tenantID}:${installation.id}`
            if (installations.has(key)) return
            installations.set(key, {
              tenantID: input.tenantID,
              installation: new GitHub.Installation({
                id: installation.id,
                account: installation.account,
                accountType: installation.accountType,
                createdAt: input.now,
                allRepositories: false,
                repositories: [],
              }),
            })
          })
          return tenantInstallations(input.tenantID)
        }),

      chooseGitHubRepositories: (tenantID, installationID, choice) =>
        Effect.sync(() => {
          const key = `${tenantID}:${installationID}`
          const known = installations.get(key)
          if (!known) return undefined
          const installation = new GitHub.Installation({
            id: known.installation.id,
            account: known.installation.account,
            accountType: known.installation.accountType,
            createdAt: known.installation.createdAt,
            allRepositories: choice.allRepositories,
            repositories: choice.allRepositories ? [] : choice.repositories,
          })
          installations.set(key, { tenantID, installation })
          return installation
        }),

      removeGitHubInstallation: (tenantID, installationID) =>
        Effect.sync(() => installations.delete(`${tenantID}:${installationID}`)),

      getBraidSource: (tenantID) => Effect.sync(() => braidSources.get(tenantID)),

      setBraidSource: (input) =>
        Effect.sync(() => {
          const existing = braidSources.get(input.tenantID)
          const record: ControlPlaneStore.BraidSourceRecord = {
            tenantID: input.tenantID,
            url: input.url,
            apiKey: input.apiKey,
            gateUrl: input.gateUrl,
            gateKey: input.gateKey,
            gateRepo: input.gateRepo,
            addedBy: input.addedBy,
            createdAt: existing?.createdAt ?? input.now,
            updatedAt: input.now,
          }
          braidSources.set(input.tenantID, record)
          return record
        }),

      removeBraidSource: (tenantID) => Effect.sync(() => braidSources.delete(tenantID)),

      listProjects: (tenantID) =>
        Effect.sync(() => Array.from(projects.values()).filter((project) => project.tenantID === tenantID)),

      getProject: (tenantID, projectID) =>
        Effect.sync(() => {
          const project = projects.get(projectID)
          return project && project.tenantID === tenantID ? project : undefined
        }),

      createProject: (input) =>
        Effect.suspend(() => {
          const taken = Array.from(projects.values()).some(
            (project) => project.tenantID === input.tenantID && project.slug === input.slug,
          )
          if (taken) {
            return Effect.fail(
              new BwfError.ConflictError({ resource: "project", message: "Project slug already exists in tenant." }),
            )
          }
          const project = new Project.Info({
            id: input.id,
            tenantID: input.tenantID,
            slug: input.slug,
            name: input.name,
            status: input.status ?? "in_progress",
            summary: input.summary,
            icon: input.icon,
            instructions: input.instructions,
            repo: input.repo,
            createdAt: input.now,
            updatedAt: input.now,
          })
          projects.set(project.id, project)
          return Effect.succeed(project)
        }),

      updateProject: (input) =>
        Effect.suspend(() => {
          const existing = projects.get(input.projectID)
          if (!existing || existing.tenantID !== input.tenantID) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "project", id: input.projectID, message: "Project not found." }),
            )
          }
          const updated = copyProject(existing, {
            name: input.name ?? existing.name,
            status: input.status ?? existing.status,
            summary: input.summary === undefined ? existing.summary : (input.summary ?? undefined),
            icon: input.icon ?? existing.icon,
            instructions: input.instructions === undefined ? existing.instructions : (input.instructions ?? undefined),
            repo: input.repo === undefined ? existing.repo : (input.repo ?? undefined),
            updatedAt: input.now,
          })
          projects.set(updated.id, updated)
          return Effect.succeed(updated)
        }),

      bindProjectCoordinatorSession: (input) =>
        Effect.suspend(() => {
          const existing = projects.get(input.projectID)
          if (!existing || existing.tenantID !== input.tenantID) {
            return Effect.fail(
              new BwfError.NotFoundError({ resource: "project", id: input.projectID, message: "Project not found." }),
            )
          }
          const updated = copyProject(existing, {
            coordinatorSessionID: input.coordinatorSessionID,
            updatedAt: input.now,
          })
          projects.set(updated.id, updated)
          return Effect.succeed(updated)
        }),

      deleteProject: (tenantID, projectID) =>
        Effect.sync(() => projects.get(projectID)?.tenantID === tenantID && projects.delete(projectID)),

      findProjectsByRepo: (repo) =>
        Effect.sync(() => {
          const target = repo.toLowerCase()
          return Array.from(projects.values()).filter((p) => p.repo?.toLowerCase() === target)
        }),

      createAgentApiToken: (input) =>
        Effect.sync(() => {
          const record: ControlPlaneStore.AgentApiTokenRecord = {
            id: input.id,
            userID: input.userID,
            tenantID: input.tenantID ?? null,
            name: input.name,
            tokenPrefix: input.tokenPrefix,
            tokenHash: input.tokenHash,
            scopes: [...input.scopes],
            createdAt: input.now,
            lastUsedAt: null,
            expiresAt: input.expiresAt ?? null,
            revokedAt: null,
          }
          agentTokens.set(record.id, record)
          return record
        }),

      listAgentApiTokens: (userID) =>
        Effect.sync(() =>
          Array.from(agentTokens.values())
            .filter((entry) => entry.userID === userID)
            .sort((a, b) => b.createdAt - a.createdAt),
        ),

      findAgentApiTokenByHash: (tokenHash) =>
        Effect.sync(() =>
          Array.from(agentTokens.values()).find((entry) => AttentionMcp.constantTimeEqual(entry.tokenHash, tokenHash)),
        ),

      touchAgentApiTokenLastUsed: (id, now) =>
        Effect.sync(() => {
          const existing = agentTokens.get(id)
          if (!existing) return
          agentTokens.set(id, { ...existing, lastUsedAt: now })
        }),

      revokeAgentApiToken: (userID, tokenID, now) =>
        Effect.sync(() => {
          const existing = agentTokens.get(tokenID)
          if (!existing || existing.userID !== userID || existing.revokedAt !== null) return false
          agentTokens.set(tokenID, { ...existing, revokedAt: now })
          return true
        }),

      listUserEmails: (userID) =>
        Effect.sync(() => {
          const rows = Array.from(userEmails.values())
            .filter((entry) => entry.userID === userID)
            .sort((a, b) => (a.isPrimary === b.isPrimary ? a.createdAt - b.createdAt : a.isPrimary ? -1 : 1))
          return rows.map(
            (entry) =>
              new User.LinkedEmail({
                email: entry.email,
                isPrimary: entry.isPrimary,
                displayName: entry.displayName,
                verifiedAt: entry.verifiedAt,
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
              }),
          )
        }),

      createEmailLinkCode: (input) =>
        Effect.sync(() => {
          const normalized = input.email.trim().toLowerCase()
          for (const [id, code] of emailLinkCodes) {
            if (code.userID === input.userID && code.email === normalized) emailLinkCodes.delete(id)
          }
          emailLinkCodes.set(input.id, {
            id: input.id,
            userID: input.userID,
            email: normalized,
            codeHash: input.codeHash,
            guesses: 0,
            expiresAt: input.expiresAt,
            createdAt: input.now,
          })
        }),

      verifyAndLinkUserEmail: (input) =>
        Effect.suspend(() => {
          const normalized = input.email.trim().toLowerCase()
          const pending = Array.from(emailLinkCodes.values())
            .filter((c) => c.userID === input.userID && c.email === normalized && c.expiresAt > input.now)
            .sort((a, b) => b.createdAt - a.createdAt)[0]
          if (!pending) {
            return Effect.fail(new BwfError.InvalidRequestError({ message: "Verification code expired or not found." }))
          }
          if (!AttentionMcp.constantTimeEqual(pending.codeHash, input.codeHash)) {
            const nextGuesses = pending.guesses + 1
            if (nextGuesses >= 5) emailLinkCodes.delete(pending.id)
            else emailLinkCodes.set(pending.id, { ...pending, guesses: nextGuesses })
            return Effect.fail(new BwfError.InvalidRequestError({ message: "Incorrect verification code." }))
          }
          emailLinkCodes.delete(pending.id)

          const existingLink = userEmails.get(normalized)
          const existingOwner =
            existingLink?.userID ?? Array.from(users.values()).find((u) => u.email.toLowerCase() === normalized)?.id
          let mergedUserID: User.ID | undefined

          if (existingOwner && existingOwner !== input.userID) {
            mergedUserID = existingOwner
            const other = users.get(existingOwner)
            for (const [key, member] of Array.from(members.entries())) {
              if (member.userID !== existingOwner) continue
              const targetKey = memberKey(member.tenantID, input.userID)
              const current = members.get(targetKey)
              if (!current || roleRank(member.role) > roleRank(current.role)) {
                members.set(targetKey, {
                  ...(current ? { ...current, role: member.role } : { ...member, email: member.email ?? other?.email }),
                  userID: input.userID,
                  updatedAt: input.now,
                })
              }
              members.delete(key)
            }
            for (const [tokID, tok] of Array.from(agentTokens.entries())) {
              if (tok.userID === existingOwner) agentTokens.set(tokID, { ...tok, userID: input.userID })
            }
            for (const [em, entry] of Array.from(userEmails.entries())) {
              if (entry.userID === existingOwner) {
                userEmails.set(em, { ...entry, userID: input.userID, isPrimary: false, updatedAt: input.now })
              }
            }
            users.delete(existingOwner)
          }

          const currentUser = users.get(input.userID)
          const claimingGuest = Boolean(currentUser && currentUser.email.endsWith("@guest.bwf.local"))
          if (claimingGuest && currentUser) {
            userEmails.delete(currentUser.email.toLowerCase())
            users.set(
              input.userID,
              new User.Info({
                id: currentUser.id,
                email: normalized,
                name: currentUser.name,
                avatarURL: currentUser.avatarURL,
                createdAt: currentUser.createdAt,
                updatedAt: input.now,
              }),
            )
          }

          const prior = userEmails.get(normalized)
          const cleanName = input.displayName?.trim() || undefined
          const nextEntry = {
            email: normalized,
            userID: input.userID,
            isPrimary: claimingGuest ? true : prior?.userID === input.userID ? prior.isPrimary : false,
            displayName: cleanName ?? (prior?.userID === input.userID ? prior.displayName : undefined),
            verifiedAt: input.now,
            createdAt: prior?.createdAt ?? input.now,
            updatedAt: input.now,
          }
          userEmails.set(normalized, nextEntry)
          return Effect.succeed({
            linked: new User.LinkedEmail({
              email: nextEntry.email,
              isPrimary: nextEntry.isPrimary,
              displayName: nextEntry.displayName,
              verifiedAt: nextEntry.verifiedAt,
              createdAt: nextEntry.createdAt,
              updatedAt: nextEntry.updatedAt,
            }),
            mergedUserID,
          })
        }),

      updateUserEmail: (input) =>
        Effect.suspend(() => {
          const normalized = input.email.trim().toLowerCase()
          const current = userEmails.get(normalized)
          if (!current || current.userID !== input.userID) {
            return Effect.fail(
              new BwfError.NotFoundError({
                resource: "user_email",
                id: normalized,
                message: "Linked email not found.",
              }),
            )
          }
          if (input.isPrimary === true && !current.isPrimary) {
            for (const [em, entry] of Array.from(userEmails.entries())) {
              if (entry.userID === input.userID && entry.isPrimary) {
                userEmails.set(em, { ...entry, isPrimary: false, updatedAt: input.now })
              }
            }
            const user = users.get(input.userID)
            if (user) {
              users.set(
                input.userID,
                new User.Info({
                  id: user.id,
                  email: normalized,
                  name: user.name,
                  avatarURL: user.avatarURL,
                  createdAt: user.createdAt,
                  updatedAt: input.now,
                }),
              )
            }
          }
          const nextDisplayName =
            input.displayName === undefined
              ? current.displayName
              : input.displayName === null || input.displayName.trim().length === 0
                ? undefined
                : input.displayName.trim()
          const updated = {
            ...current,
            isPrimary: input.isPrimary === true ? true : current.isPrimary,
            displayName: nextDisplayName,
            updatedAt: input.now,
          }
          userEmails.set(normalized, updated)
          return Effect.succeed(
            new User.LinkedEmail({
              email: updated.email,
              isPrimary: updated.isPrimary,
              displayName: updated.displayName,
              verifiedAt: updated.verifiedAt,
              createdAt: updated.createdAt,
              updatedAt: updated.updatedAt,
            }),
          )
        }),

      unlinkUserEmail: (userID, email) =>
        Effect.suspend(() => {
          const normalized = email.trim().toLowerCase()
          const current = userEmails.get(normalized)
          if (!current || current.userID !== userID) return Effect.succeed(false)
          if (current.isPrimary) {
            return Effect.fail(
              new BwfError.InvalidRequestError({
                message: "Cannot unlink primary email. Set another linked email as primary first.",
              }),
            )
          }
          for (const [key, member] of members) {
            if (member.userID === userID && member.email === normalized)
              members.set(key, { ...member, email: undefined })
          }
          return Effect.succeed(userEmails.delete(normalized))
        }),
    })
  })
