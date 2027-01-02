export * as InviteLink from "./invite-link.js"

import { Schema } from "effect"
import { Channel } from "./channel.js"
import { NonNegativeInt, optional, PositiveInt, statics } from "./schema.js"
import { Tenant } from "./tenant.js"
import { User } from "./user.js"

// Digits and lowercase letters without 0, 1, i, l and o, so a code survives being read aloud.
const CODE_CHARS = "23456789abcdefghjkmnpqrstuvwxyz"
const CODE_LENGTH = 10
// The largest multiple of the alphabet that fits a byte; bytes above it would favour the first letters.
const CODE_BYTE_LIMIT = 256 - (256 % CODE_CHARS.length)

/** The secret part of an invite link: `https://<app domain>/i/<code>`. */
export const Code = Schema.String.check(Schema.isPattern(/^[2-9a-hjkmnp-z]{10}$/u)).pipe(
  Schema.brand("Bwf.InviteLink.Code"),
  Schema.annotate({ identifier: "Bwf.InviteLink.Code" }),
  statics((schema) => {
    const create = () => {
      const bytes = Array.from(crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 4)))
      const picked = bytes.filter((byte) => byte < CODE_BYTE_LIMIT).slice(0, CODE_LENGTH)
      return schema.make(picked.map((byte) => CODE_CHARS[byte % CODE_CHARS.length]).join(""))
    }
    return { create }
  }),
)
export type Code = typeof Code.Type

/** What a link can grant. Admin access stays an email invite, sent to one person by an admin. */
export const Role = Schema.Literals(["member", "viewer"]).annotate({ identifier: "Bwf.InviteLink.Role" })
export type Role = typeof Role.Type

export const State = Schema.Literals(["live", "expired", "used_up", "cancelled", "paused"]).annotate({
  identifier: "Bwf.InviteLink.State",
})
export type State = typeof State.Type

export class Info extends Schema.Class<Info>("Bwf.InviteLink.Info")({
  code: Code,
  tenantID: Tenant.ID,
  /** The channel the link opens on; absent when it opens the space, or its channel was deleted. */
  channelID: optional(Channel.ID),
  role: Role,
  createdBy: User.ID,
  createdByName: Schema.String,
  /** Absent for a link that never expires. */
  expiresAt: optional(Schema.Number),
  /** Absent for a link anyone can use any number of times. */
  maxUses: optional(PositiveInt),
  uses: NonNegativeInt,
  cancelledAt: optional(Schema.Number),
  createdAt: Schema.Number,
}) {}

export function state(link: Info, now: number, invitesPausedUntil?: number): State {
  if (link.cancelledAt !== undefined) return "cancelled"
  if (link.expiresAt !== undefined && link.expiresAt <= now) return "expired"
  if (link.maxUses !== undefined && link.uses >= link.maxUses) return "used_up"
  if (invitesPausedUntil !== undefined && invitesPausedUntil > now) return "paused"
  return "live"
}

/** Why a dead link is refused, in words for the person who opened it. */
export const deadMessage: Readonly<Record<Exclude<State, "live">, string>> = {
  expired: "This invite link has expired. Ask for a new one.",
  used_up: "This invite link has been used up. Ask for a new one.",
  cancelled: "This invite link was cancelled. Ask for a new one.",
  paused: "Invites to this space are paused for now. Ask for help.",
}

/** What someone holding the code may see before they join. */
export class Preview extends Schema.Class<Preview>("Bwf.InviteLink.Preview")({
  code: Code,
  state: State,
  tenantID: Tenant.ID,
  tenantName: Schema.String,
  invitedByName: Schema.String,
  role: Role,
  channel: optional(Schema.Struct({ id: Channel.ID, name: Schema.String, kind: Channel.Kind })),
  /** Whether the person asking already belongs to the space; absent when nobody is signed in. */
  member: optional(Schema.Boolean),
  memberCount: optional(NonNegativeInt),
  onlineCount: optional(NonNegativeInt),
  inVoiceCount: optional(NonNegativeInt),
}) {}

export class Joined extends Schema.Class<Joined>("Bwf.InviteLink.Joined")({
  tenant: Tenant.Summary,
  channelID: optional(Channel.ID),
  /** False when they already belonged to the space, which doesn't count as a use. */
  joined: Schema.Boolean,
}) {}

export const CreateInput = Schema.Struct({
  channelID: optional(Channel.ID),
  /** Defaults to member, or viewer when a viewer makes the link. */
  role: optional(Role),
  /** Seconds the link stays live: 7 days when absent, forever when null. */
  expiresIn: optional(Schema.NullOr(PositiveInt)),
  maxUses: optional(PositiveInt),
}).annotate({ identifier: "Bwf.InviteLink.CreateInput" })
export type CreateInput = typeof CreateInput.Type
