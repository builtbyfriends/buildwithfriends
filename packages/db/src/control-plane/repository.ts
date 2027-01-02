export * as ControlPlaneStore from "./repository.js"

import type { Channel } from "@bwf/schema/channel"
import type { BwfError } from "@bwf/schema/error"
import type { GitHub } from "@bwf/schema/github"
import type { InviteLink } from "@bwf/schema/invite-link"
import type { Profile } from "@bwf/schema/profile"
import type { Project } from "@bwf/schema/project"
import type { Slug } from "@bwf/schema/schema"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import type { Effect } from "effect"
import { Context } from "effect"

export interface Interface {
  readonly findUserByEmail: (email: string) => Effect.Effect<User.Info | undefined>

  readonly getUser: (userID: User.ID) => Effect.Effect<User.Info | undefined>

  /** Makes the account the first time. Afterwards the name and the emails are the person's own to change. */
  readonly upsertUser: (input: {
    readonly id: User.ID
    readonly email: string
    readonly name: string
    readonly avatarURL?: string
    readonly now: number
  }) => Effect.Effect<User.Info>

  readonly listTenantsForUser: (userID: User.ID) => Effect.Effect<ReadonlyArray<Tenant.Summary>>

  readonly getMembership: (
    tenantID: Tenant.ID,
    userID: User.ID,
  ) => Effect.Effect<
    | {
        readonly tenant: Tenant.Info
        readonly role: Tenant.Role
        readonly landingChannelID?: Channel.ID
        /** What they are called in this tenant. */
        readonly name: string
        /** The email they use in this tenant. Only they and the integrations of the tenant get it. */
        readonly email: string
      }
    | undefined
  >

  readonly createTenantWithOwner: (input: {
    readonly id: Tenant.ID
    readonly slug: Slug
    readonly name: string
    readonly ownerID: User.ID
    readonly defaultChannels: ReadonlyArray<{
      readonly id: Channel.ID
      readonly slug: Slug
      readonly name: string
      readonly kind: Channel.Kind
    }>
    readonly now: number
  }) => Effect.Effect<Tenant.Summary, BwfError.ConflictError>

  readonly updateTenant: (input: {
    readonly tenantID: Tenant.ID
    readonly name?: string
    readonly slug?: Slug
    readonly invitesPausedUntil?: number | null
    readonly now: number
  }) => Effect.Effect<Tenant.Info, BwfError.NotFoundError | BwfError.ConflictError>

  readonly listMembers: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<Tenant.Member>>

  readonly listMemberUserIDsForTenants: (
    tenantIDs: ReadonlyArray<Tenant.ID>,
  ) => Effect.Effect<ReadonlyArray<{ readonly tenantID: Tenant.ID; readonly userID: User.ID }>>

  /** For matching people with an integration. It never leaves the servers. */
  readonly listMemberEmails: (
    tenantID: Tenant.ID,
  ) => Effect.Effect<ReadonlyArray<{ readonly userID: User.ID; readonly name: string; readonly email: string }>>

  readonly getProfile: (userID: User.ID) => Effect.Effect<Profile.Info | undefined>

  readonly updateBaseProfile: (input: {
    readonly userID: User.ID
    readonly patch: Profile.UpdateBaseInput
    readonly now: number
  }) => Effect.Effect<void>

  readonly updateSpaceProfile: (input: {
    readonly userID: User.ID
    readonly tenantID: Tenant.ID
    readonly patch: Profile.UpdateSpaceInput
    readonly now: number
  }) => Effect.Effect<void, BwfError.NotFoundError | BwfError.InvalidRequestError>

  readonly updateMemberRole: (input: {
    readonly tenantID: Tenant.ID
    readonly userID: User.ID
    readonly role: Tenant.Role
    readonly now: number
  }) => Effect.Effect<
    Tenant.Member,
    BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >

  readonly removeMember: (
    tenantID: Tenant.ID,
    userID: User.ID,
  ) => Effect.Effect<boolean, BwfError.InvalidRequestError | BwfError.ServiceUnavailableError>

  /** Forgets where the member's invite link was for, once an app has opened the space there. */
  readonly clearLandingChannel: (tenantID: Tenant.ID, userID: User.ID) => Effect.Effect<void>

  /** Removes the member, drops their pending email invites and blocks invite links, all at once. */
  readonly blockMember: (input: {
    readonly tenantID: Tenant.ID
    readonly userID: User.ID
    readonly blockedBy: User.ID
    readonly now: number
  }) => Effect.Effect<
    { readonly removed: boolean },
    BwfError.NotFoundError | BwfError.InvalidRequestError | BwfError.ServiceUnavailableError
  >

  readonly unblockMember: (tenantID: Tenant.ID, userID: User.ID) => Effect.Effect<boolean>

  readonly listBlocks: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<Tenant.Block>>

  readonly createInviteLink: (input: {
    readonly code: InviteLink.Code
    readonly tenantID: Tenant.ID
    readonly channelID?: Channel.ID
    readonly role: InviteLink.Role
    readonly createdBy: User.ID
    readonly expiresAt?: number
    readonly maxUses?: number
    readonly now: number
  }) => Effect.Effect<InviteLink.Info>

  /** The tenant's links that still work, newest first. */
  readonly listInviteLinks: (tenantID: Tenant.ID, now: number) => Effect.Effect<ReadonlyArray<InviteLink.Info>>

  /** The link in any state, with what its page shows. */
  readonly getInviteLink: (code: InviteLink.Code) => Effect.Effect<
    | {
        readonly link: InviteLink.Info
        readonly tenantName: string
        readonly invitesPausedUntil?: number
        readonly memberCount: number
        readonly channel?: { readonly id: Channel.ID; readonly name: string; readonly kind: Channel.Kind }
      }
    | undefined
  >

  readonly cancelInviteLink: (code: InviteLink.Code, now: number) => Effect.Effect<boolean>

  /** Adds the user to the link's tenant and counts the use; both happen or neither does. */
  readonly joinWithInviteLink: (input: {
    readonly code: InviteLink.Code
    readonly userID: User.ID
    readonly now: number
  }) => Effect.Effect<
    InviteLink.Joined,
    BwfError.NotFoundError | BwfError.ForbiddenError | BwfError.InvalidRequestError
  >

  readonly listInvitesForTenant: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<Tenant.Invite>>

  readonly listPendingInvitesForEmail: (
    email: string,
    now: number,
  ) => Effect.Effect<ReadonlyArray<Tenant.PendingInvite>>

  readonly listPendingInvitesForEmails: (
    emails: ReadonlyArray<string>,
    now: number,
  ) => Effect.Effect<ReadonlyArray<Tenant.PendingInvite>>

  readonly acceptInvite: (input: {
    readonly inviteID: Tenant.InviteID
    readonly userID: User.ID
    /** The person's own, in lowercase. */
    readonly emails: ReadonlyArray<string>
    readonly now: number
  }) => Effect.Effect<Tenant.Summary, BwfError.NotFoundError | BwfError.ForbiddenError | BwfError.InvalidRequestError>

  readonly createInvite: (input: {
    readonly id: Tenant.InviteID
    readonly tenantID: Tenant.ID
    readonly email: string
    readonly role: Tenant.Role
    readonly invitedBy: User.ID
    readonly expiresAt: number
    readonly now: number
  }) => Effect.Effect<Tenant.Invite, BwfError.ConflictError>

  /** Deletes a pending email invite; undefined when there is none. */
  readonly cancelInvite: (
    tenantID: Tenant.ID,
    inviteID: Tenant.InviteID,
  ) => Effect.Effect<{ readonly email: string } | undefined>

  readonly listChannels: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<Channel.Info>>

  readonly getChannel: (tenantID: Tenant.ID, channelID: Channel.ID) => Effect.Effect<Channel.Info | undefined>

  readonly createChannel: (input: {
    readonly id: Channel.ID
    readonly tenantID: Tenant.ID
    readonly slug: Slug
    readonly name: string
    readonly kind: Channel.Kind
    readonly openCodeSessionID?: string
    readonly now: number
  }) => Effect.Effect<Channel.Info, BwfError.ConflictError>

  readonly bindChannelSession: (input: {
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly openCodeSessionID: string
    readonly now: number
  }) => Effect.Effect<Channel.Info, BwfError.NotFoundError>

  readonly setChannelRepo: (input: {
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly repo: GitHub.RepositoryName | null
    readonly now: number
  }) => Effect.Effect<Channel.Info, BwfError.NotFoundError>

  readonly updateChannel: (input: {
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly name?: string
    readonly slug?: Slug
    readonly now: number
  }) => Effect.Effect<Channel.Info, BwfError.NotFoundError | BwfError.ConflictError>

  readonly deleteChannel: (tenantID: Tenant.ID, channelID: Channel.ID) => Effect.Effect<boolean>

  readonly listGitHubInstallations: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<GitHub.Installation>>
  readonly listTenantIDsByGitHubInstallation: (
    installationID: GitHub.InstallationID,
  ) => Effect.Effect<ReadonlyArray<Tenant.ID>>

  /** Links installations to the tenant; an installation already linked keeps its row. */
  readonly addGitHubInstallations: (input: {
    readonly tenantID: Tenant.ID
    readonly installations: ReadonlyArray<{
      readonly id: GitHub.InstallationID
      readonly account: string
      readonly accountType: string
    }>
    readonly addedBy: User.ID
    readonly now: number
  }) => Effect.Effect<ReadonlyArray<GitHub.Installation>>

  /** Undefined when the tenant isn't linked to this installation. */
  readonly chooseGitHubRepositories: (
    tenantID: Tenant.ID,
    installationID: GitHub.InstallationID,
    choice: GitHub.Choice,
  ) => Effect.Effect<GitHub.Installation | undefined>
  readonly removeGitHubInstallation: (
    tenantID: Tenant.ID,
    installationID: GitHub.InstallationID,
  ) => Effect.Effect<boolean>

  readonly getBraidSource: (tenantID: Tenant.ID) => Effect.Effect<BraidSourceRecord | undefined>

  readonly setBraidSource: (input: {
    readonly tenantID: Tenant.ID
    readonly url: string
    readonly apiKey: string
    readonly gateUrl?: string
    readonly gateKey?: string
    readonly gateRepo?: GitHub.RepositoryName
    readonly addedBy: User.ID
    readonly now: number
  }) => Effect.Effect<BraidSourceRecord>

  readonly removeBraidSource: (tenantID: Tenant.ID) => Effect.Effect<boolean>

  readonly listProjects: (tenantID: Tenant.ID) => Effect.Effect<ReadonlyArray<Project.Info>>

  readonly findProjectsByRepo: (repo: GitHub.RepositoryName) => Effect.Effect<ReadonlyArray<Project.Info>>

  readonly getProject: (tenantID: Tenant.ID, projectID: Project.ID) => Effect.Effect<Project.Info | undefined>

  readonly createProject: (input: {
    readonly id: Project.ID
    readonly tenantID: Tenant.ID
    readonly slug: Slug
    readonly name: string
    readonly status?: Project.Status
    readonly summary?: string
    readonly icon?: string
    readonly instructions?: string
    readonly repo?: GitHub.RepositoryName
    readonly now: number
  }) => Effect.Effect<Project.Info, BwfError.ConflictError>

  readonly updateProject: (input: {
    readonly tenantID: Tenant.ID
    readonly projectID: Project.ID
    readonly name?: string
    readonly status?: Project.Status
    readonly summary?: string | null
    readonly icon?: string
    readonly instructions?: string | null
    readonly repo?: GitHub.RepositoryName | null
    readonly now: number
  }) => Effect.Effect<Project.Info, BwfError.NotFoundError>

  readonly bindProjectCoordinatorSession: (input: {
    readonly tenantID: Tenant.ID
    readonly projectID: Project.ID
    readonly coordinatorSessionID: string
    readonly now: number
  }) => Effect.Effect<Project.Info, BwfError.NotFoundError>

  readonly deleteProject: (tenantID: Tenant.ID, projectID: Project.ID) => Effect.Effect<boolean>

  readonly createAgentApiToken: (input: {
    readonly id: string
    readonly userID: User.ID
    readonly tenantID?: Tenant.ID
    readonly name: string
    readonly tokenPrefix: string
    readonly tokenHash: string
    readonly scopes: ReadonlyArray<string>
    readonly expiresAt?: number
    readonly now: number
  }) => Effect.Effect<AgentApiTokenRecord>

  readonly listAgentApiTokens: (userID: User.ID) => Effect.Effect<ReadonlyArray<AgentApiTokenRecord>>

  readonly findAgentApiTokenByHash: (tokenHash: string) => Effect.Effect<AgentApiTokenRecord | undefined>

  readonly touchAgentApiTokenLastUsed: (id: string, now: number) => Effect.Effect<void>

  readonly revokeAgentApiToken: (userID: User.ID, tokenID: string, now: number) => Effect.Effect<boolean>

  readonly listUserEmails: (userID: User.ID) => Effect.Effect<ReadonlyArray<User.LinkedEmail>>

  readonly createEmailLinkCode: (input: {
    readonly id: string
    readonly userID: User.ID
    readonly email: string
    readonly codeHash: string
    readonly expiresAt: number
    readonly now: number
  }) => Effect.Effect<void>

  readonly verifyAndLinkUserEmail: (input: {
    readonly userID: User.ID
    readonly email: string
    readonly codeHash: string
    readonly displayName?: string
    readonly now: number
  }) => Effect.Effect<
    { readonly linked: User.LinkedEmail; readonly mergedUserID?: User.ID },
    BwfError.InvalidRequestError
  >

  readonly updateUserEmail: (input: {
    readonly userID: User.ID
    readonly email: string
    readonly displayName?: string | null
    readonly isPrimary?: boolean
    readonly now: number
  }) => Effect.Effect<User.LinkedEmail, BwfError.NotFoundError | BwfError.InvalidRequestError>

  readonly unlinkUserEmail: (userID: User.ID, email: string) => Effect.Effect<boolean, BwfError.InvalidRequestError>
}

export interface AgentApiTokenRecord {
  readonly id: string
  readonly userID: User.ID
  readonly tenantID: Tenant.ID | null
  readonly name: string
  readonly tokenPrefix: string
  readonly tokenHash: string
  readonly scopes: ReadonlyArray<string>
  readonly createdAt: number
  readonly lastUsedAt: number | null
  readonly expiresAt: number | null
  readonly revokedAt: number | null
}

export interface BraidSourceRecord {
  readonly tenantID: Tenant.ID
  readonly url: string
  readonly apiKey: string
  readonly gateUrl?: string
  readonly gateKey?: string
  readonly gateRepo?: GitHub.RepositoryName
  readonly addedBy: User.ID
  readonly createdAt: number
  readonly updatedAt: number
}

export class Service extends Context.Service<Service, Interface>()("@bwf/ControlPlaneStore") {}
