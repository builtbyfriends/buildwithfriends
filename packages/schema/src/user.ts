export * as User from "./user.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { optional, statics } from "./schema.js"

export const ID = Schema.String.check(Schema.isPattern(/^usr_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.User.ID"),
  Schema.annotate({ identifier: "Bwf.User.ID" }),
  statics((schema) => {
    const create = () => schema.make("usr_" + ascending())
    return { create }
  }),
)
export type ID = typeof ID.Type

export class Info extends Schema.Class<Info>("Bwf.User.Info")({
  id: ID,
  email: Schema.String,
  name: Schema.String,
  avatarURL: optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

/** Verified actor identity stamped onto outgoing OpenCode prompts and social events by the Edge Gateway. */
export class Author extends Schema.Class<Author>("Bwf.User.Author")({
  userID: ID,
  name: Schema.String,
  avatarURL: optional(Schema.String),
}) {}

/** A verified email address linked to a BWF account, with an optional per-email display name / handle. */
export class LinkedEmail extends Schema.Class<LinkedEmail>("Bwf.User.LinkedEmail")({
  email: Schema.String,
  isPrimary: Schema.Boolean,
  displayName: optional(Schema.String),
  verifiedAt: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export const RequestEmailLinkCodeInput = Schema.Struct({
  email: Schema.String.check(Schema.isNonEmpty()),
}).annotate({ identifier: "Bwf.User.RequestEmailLinkCodeInput" })
export type RequestEmailLinkCodeInput = typeof RequestEmailLinkCodeInput.Type

export const VerifyEmailLinkCodeInput = Schema.Struct({
  email: Schema.String.check(Schema.isNonEmpty()),
  code: Schema.String.check(Schema.isNonEmpty()),
  displayName: optional(Schema.String),
}).annotate({ identifier: "Bwf.User.VerifyEmailLinkCodeInput" })
export type VerifyEmailLinkCodeInput = typeof VerifyEmailLinkCodeInput.Type

export const UpdateLinkedEmailInput = Schema.Struct({
  displayName: optional(Schema.NullOr(Schema.String)),
  isPrimary: optional(Schema.Boolean),
}).annotate({ identifier: "Bwf.User.UpdateLinkedEmailInput" })
export type UpdateLinkedEmailInput = typeof UpdateLinkedEmailInput.Type

export const VerifyEmailLinkResult = Schema.Struct({
  linked: LinkedEmail,
  mergedUserID: optional(ID),
}).annotate({ identifier: "Bwf.User.VerifyEmailLinkResult" })
export type VerifyEmailLinkResult = typeof VerifyEmailLinkResult.Type
