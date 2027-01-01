export * as Profile from "./profile.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { Tenant } from "./tenant.js"

export const NAME_LIMIT = 80
export const ABOUT_LIMIT = 120

// A name has to show, and no text may turn the direction of what stands around it.
const SHOWS = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{P}\p{S}]/u
const ONE_LINE = /^[^\p{Cc}]+$/u
const KEEPS_DIRECTION = /^[^\u202a-\u202e\u2066-\u2069]*$/u

const Name = Schema.Trimmed.check(
  Schema.isPattern(ONE_LINE),
  Schema.isPattern(SHOWS),
  Schema.isPattern(KEEPS_DIRECTION),
  Schema.isMaxLength(NAME_LIMIT),
)
const About = Schema.Trimmed.check(Schema.isPattern(KEEPS_DIRECTION), Schema.isMaxLength(ABOUT_LIMIT))

/** The sha256 of an uploaded picture, or the first letter of the name instead of a picture. */
export const Picture = Schema.Union([
  Schema.Literal("letter"),
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
]).annotate({ identifier: "Bwf.Profile.Picture" })
export type Picture = typeof Picture.Type

/** The turn of the accent color, in degrees. */
export const Hue = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 360 })).annotate({
  identifier: "Bwf.Profile.Hue",
})
export type Hue = typeof Hue.Type

/** What a person shows in every tenant that has nothing of its own. */
export const Base = Schema.Struct({
  name: Schema.String,
  about: optional(Schema.String),
  picture: optional(Picture),
  hue: optional(Hue),
}).annotate({ identifier: "Bwf.Profile.Base" })
export type Base = typeof Base.Type

/** What a person shows in one tenant. A missing field comes from the base, and a missing email is the primary one. */
export const Space = Schema.Struct({
  tenantID: Tenant.ID,
  name: optional(Schema.String),
  about: optional(Schema.String),
  picture: optional(Picture),
  hue: optional(Hue),
  email: optional(Schema.String),
  joinedAt: Schema.Number,
}).annotate({ identifier: "Bwf.Profile.Space" })
export type Space = typeof Space.Type

export const Info = Schema.Struct({
  base: Base,
  spaces: Schema.Array(Space),
}).annotate({ identifier: "Bwf.Profile.Info" })
export type Info = typeof Info.Type

/** `null` takes the field away. A base always has a name. */
export const UpdateBaseInput = Schema.Struct({
  name: optional(Name),
  about: optional(Schema.NullOr(About)),
  picture: optional(Schema.NullOr(Picture)),
  hue: optional(Schema.NullOr(Hue)),
}).annotate({ identifier: "Bwf.Profile.UpdateBaseInput" })
export type UpdateBaseInput = typeof UpdateBaseInput.Type

/** `null` goes back to the base, or to the primary email. */
export const UpdateSpaceInput = Schema.Struct({
  name: optional(Schema.NullOr(Name)),
  about: optional(Schema.NullOr(About)),
  picture: optional(Schema.NullOr(Picture)),
  hue: optional(Schema.NullOr(Hue)),
  email: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Profile.UpdateSpaceInput" })
export type UpdateSpaceInput = typeof UpdateSpaceInput.Type
