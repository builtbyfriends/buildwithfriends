export * as Voice from "./voice.js"

import { Schema } from "effect"
import { Channel } from "./channel.js"
import { optional } from "./schema.js"
import { Tenant } from "./tenant.js"
import { User } from "./user.js"

export const TokenResponse = Schema.Struct({
  url: Schema.String,
  roomName: Schema.String,
  token: Schema.String,
  expiresAt: Schema.Number,
}).annotate({ identifier: "Bwf.Voice.TokenResponse" })
export type TokenResponse = typeof TokenResponse.Type

export const RoomScope = Schema.Struct({
  tenantID: Tenant.ID,
  channelID: Channel.ID,
}).annotate({ identifier: "Bwf.Voice.RoomScope" })
export type RoomScope = typeof RoomScope.Type

export const TokenClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.Literal("bwf-voice"),
  sub: User.ID,
  room: Schema.String,
  tenantID: Tenant.ID,
  channelID: Channel.ID,
  role: Tenant.Role,
  name: Schema.String,
  avatarURL: optional(Schema.String),
  iat: Schema.Number,
  nbf: Schema.Number,
  exp: Schema.Number,
}).annotate({ identifier: "Bwf.Voice.TokenClaims" })
export type TokenClaims = typeof TokenClaims.Type
