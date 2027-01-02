export * as Tenant from "./tenant.js"

import { Schema } from "effect"
import { ChannelID } from "./channel-id.js"
import { ascending } from "./identifier.js"
import { optional, Slug, statics } from "./schema.js"
import { User } from "./user.js"

export const ID = Schema.String.check(Schema.isPattern(/^ten_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Tenant.ID"),
  Schema.annotate({ identifier: "Bwf.Tenant.ID" }),
  statics((schema) => {
    const create = () => schema.make("ten_" + ascending())
    return { create }
  }),
)
export type ID = typeof ID.Type

export const InviteID = Schema.String.check(Schema.isPattern(/^inv_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Tenant.InviteID"),
  Schema.annotate({ identifier: "Bwf.Tenant.InviteID" }),
  statics((schema) => {
    const create = () => schema.make("inv_" + ascending())
    return { create }
  }),
)
export type InviteID = typeof InviteID.Type

export const Role = Schema.Literals(["owner", "admin", "member", "viewer"]).annotate({
  identifier: "Bwf.Tenant.Role",
})
export type Role = typeof Role.Type

export const Plan = Schema.Literals(["free", "pro", "team"]).annotate({
  identifier: "Bwf.Tenant.Plan",
})
export type Plan = typeof Plan.Type

export class Info extends Schema.Class<Info>("Bwf.Tenant.Info")({
  id: ID,
  slug: Slug,
  name: Schema.String,
  plan: Plan,
  /** When set in the future, new invite-link joins are paused until this epoch ms. */
  invitesPausedUntil: optional(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export class Summary extends Schema.Class<Summary>("Bwf.Tenant.Summary")({
  id: ID,
  slug: Slug,
  name: Schema.String,
  plan: Plan,
  role: Role,
  /** The channel their invite link was for: where the app opens the space the first time, then clears it. */
  landingChannelID: optional(ChannelID),
  /** When set in the future, new invite-link joins are paused until this epoch ms. */
  invitesPausedUntil: optional(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

/** What everyone in the tenant sees of someone. It never has an email. */
export class Member extends Schema.Class<Member>("Bwf.Tenant.Member")({
  tenantID: ID,
  userID: User.ID,
  role: Role,
  name: Schema.String,
  avatarURL: optional(Schema.String),
  about: optional(Schema.String),
  /** The sha256 of their picture. Without one, they show the first letter of their name. */
  picture: optional(Schema.String),
  hue: optional(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

/** Someone removed from the tenant and kept from rejoining through an invite link. */
export class Block extends Schema.Class<Block>("Bwf.Tenant.Block")({
  tenantID: ID,
  userID: User.ID,
  name: Schema.String,
  avatarURL: optional(Schema.String),
  blockedBy: User.ID,
  createdAt: Schema.Number,
}) {}

export class Invite extends Schema.Class<Invite>("Bwf.Tenant.Invite")({
  id: InviteID,
  tenantID: ID,
  email: Schema.String,
  role: Role,
  invitedBy: User.ID,
  expiresAt: Schema.Number,
  acceptedAt: optional(Schema.Number),
  createdAt: Schema.Number,
  emailDelivered: optional(Schema.Boolean),
}) {}

export class PendingInvite extends Schema.Class<PendingInvite>("Bwf.Tenant.PendingInvite")({
  id: InviteID,
  tenantID: ID,
  tenantName: Schema.String,
  tenantSlug: Slug,
  email: Schema.String,
  role: Role,
  invitedBy: User.ID,
  expiresAt: Schema.Number,
  createdAt: Schema.Number,
}) {}

export const CreateInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  slug: Slug,
}).annotate({ identifier: "Bwf.Tenant.CreateInput" })
export type CreateInput = typeof CreateInput.Type

export const UpdateInput = Schema.Struct({
  name: optional(Schema.String.check(Schema.isNonEmpty())),
  slug: optional(Slug),
  invitesPausedUntil: optional(Schema.NullOr(Schema.Number)),
}).annotate({ identifier: "Bwf.Tenant.UpdateInput" })
export type UpdateInput = typeof UpdateInput.Type

export const UpdateMemberRoleInput = Schema.Struct({
  role: Role,
}).annotate({ identifier: "Bwf.Tenant.UpdateMemberRoleInput" })
export type UpdateMemberRoleInput = typeof UpdateMemberRoleInput.Type

export const CreateInviteInput = Schema.Struct({
  email: Schema.String.check(Schema.isNonEmpty()),
  role: Role,
}).annotate({ identifier: "Bwf.Tenant.CreateInviteInput" })
export type CreateInviteInput = typeof CreateInviteInput.Type
