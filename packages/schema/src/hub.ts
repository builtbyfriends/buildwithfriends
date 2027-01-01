export * as Hub from "./hub.js"

import { Schema } from "effect"
import { Attention } from "./attention.js"
import { NonNegativeInt, optional } from "./schema.js"
import { Tenant } from "./tenant.js"
import { User } from "./user.js"

/**
 * What a user's hub tells them about, whichever tenant they have open: the per-user stream that
 * carries cross-tenant events (Discord's per-user session, Slack's user-keyed channel).
 */
export const Payload = Schema.Union([
  /** The user joined a tenant: they created it, accepted an invite or used an invite link. */
  Schema.Struct({
    type: Schema.Literal("tenant.joined"),
    tenant: Tenant.Summary,
  }),
  /** The user is no longer a member: they were removed. */
  Schema.Struct({
    type: Schema.Literal("tenant.left"),
    tenantID: Tenant.ID,
    reason: Schema.Literals(["removed"]),
  }),
  /** A tenant the user belongs to changed its name or slug. */
  Schema.Struct({
    type: Schema.Literal("tenant.updated"),
    tenant: Tenant.Info,
  }),
  /** Someone in a tenant the user belongs to shows another name, picture or color. */
  Schema.Struct({
    type: Schema.Literal("member.updated"),
    tenantID: Tenant.ID,
    userID: User.ID,
  }),
  /** The user's own role in a tenant changed. */
  Schema.Struct({
    type: Schema.Literal("tenant.role_changed"),
    tenantID: Tenant.ID,
    role: Tenant.Role,
  }),
  /** Someone invited the user's email to a tenant. */
  Schema.Struct({
    type: Schema.Literal("invite.received"),
    invite: Tenant.PendingInvite,
  }),
  /** One of the user's invites was accepted (on any of their devices). */
  Schema.Struct({
    type: Schema.Literal("invite.accepted"),
    inviteID: Tenant.InviteID,
    tenantID: Tenant.ID,
  }),
  /** One of the user's pending invites was cancelled. */
  Schema.Struct({
    type: Schema.Literal("invite.cancelled"),
    inviteID: Tenant.InviteID,
    tenantID: Tenant.ID,
  }),
  /** An attention item was created or updated in this user's inbox projection. */
  Schema.Struct({
    type: Schema.Literal("attention.upserted"),
    item: Attention.Item,
  }),
  /** An attention item was removed from this user's inbox projection. */
  Schema.Struct({
    type: Schema.Literal("attention.removed"),
    id: Schema.String,
    space_id: Schema.NullOr(Schema.String),
  }),
  /** All attention items belonging to a space were atomically wiped (e.g. membership revoked). */
  Schema.Struct({
    type: Schema.Literal("attention.space_wiped"),
    space_id: Schema.String,
  }),
  /** Contentless poke notifying a user that a background space advanced so they don't need an open socket. */
  Schema.Struct({
    type: Schema.Literal("space.poke"),
    tenantID: Tenant.ID,
    channelID: optional(Schema.String),
    epoch: optional(Schema.String),
    head: optional(NonNegativeInt),
    mention: optional(Schema.Boolean),
  }),
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Bwf.Hub.Payload" }))
export type Payload = typeof Payload.Type

/** A payload once the hub has logged it: `seq` orders it within the user's log. */
export const Event = Schema.Struct({
  seq: NonNegativeInt,
  id: Schema.String,
  at: Schema.Number,
  payload: Payload,
}).annotate({ identifier: "Bwf.Hub.Event" })
export type Event = typeof Event.Type

/** Frames the hub sends down the socket. */
export const ServerFrame = Schema.Union([
  /** First frame on every socket: the log's epoch and its latest `seq`. */
  Schema.Struct({ type: Schema.Literal("hello"), epoch: Schema.String, head: NonNegativeInt }),
  /** Logged events, in `seq` order: a replay after `resume`, then live ones. */
  Schema.Struct({ type: Schema.Literal("events"), events: Schema.Array(Event) }),
  /** The replay asked for by `resume` is complete; every later event arrives live. */
  Schema.Struct({ type: Schema.Literal("live"), head: NonNegativeInt }),
  /**
   * The cursor cannot be resumed (another epoch, or ahead of the log): load `/u/state`, then send
   * `resume` again with the snapshot's `epoch` and `seq`.
   */
  Schema.Struct({ type: Schema.Literal("resync"), epoch: Schema.String, head: NonNegativeInt }),
  Schema.Struct({ type: Schema.Literal("pong") }),
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Bwf.Hub.ServerFrame" }))
export type ServerFrame = typeof ServerFrame.Type

/** Frames a client sends up the socket. */
export const ClientFrame = Schema.Union([
  /**
   * Start or continue following the log after `after`, the `seq` of the last event applied. A
   * client without an `epoch` (it has never loaded `/u/state`) always gets `resync`.
   */
  Schema.Struct({ type: Schema.Literal("resume"), epoch: optional(Schema.String), after: NonNegativeInt }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Bwf.Hub.ClientFrame" }))
export type ClientFrame = typeof ClientFrame.Type

/** `GET /u/state`: what a client loads when it starts or after `resync`, then resumes from `seq`. */
export class State extends Schema.Class<State>("Bwf.Hub.State")({
  epoch: Schema.String,
  seq: NonNegativeInt,
  tenants: Schema.Array(Tenant.Summary),
  invites: Schema.Array(Tenant.PendingInvite),
  attention: Schema.Array(Attention.Item),
}) {}
