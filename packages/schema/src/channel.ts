export * as Channel from "./channel.js"

import { Schema } from "effect"
import { ChannelID } from "./channel-id.js"
import { GitHub } from "./github.js"
import { ascending } from "./identifier.js"
import { optional, Slug, statics } from "./schema.js"
import { Tenant } from "./tenant.js"
import { User } from "./user.js"

export const ID = ChannelID
export type ID = typeof ID.Type

export const MessageID = Schema.String.check(Schema.isPattern(/^msg_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Channel.MessageID"),
  Schema.annotate({ identifier: "Bwf.Channel.MessageID" }),
  statics((schema) => {
    const create = () => schema.make("msg_" + ascending())
    return { create }
  }),
)
export type MessageID = typeof MessageID.Type

export const Kind = Schema.Literals(["build", "text", "voice"]).annotate({
  identifier: "Bwf.Channel.Kind",
})
export type Kind = typeof Kind.Type

/**
 * The upstream OpenCode workspace ID (`wrk_*`) of a Build channel's compute. The channel's AI
 * session and its preview origin both derive the sandbox from it, so they reach the same container.
 */
export function workspaceID(channelID: ID): string {
  return `wrk_${channelID.slice("chn_".length)}`
}

export class Info extends Schema.Class<Info>("Bwf.Channel.Info")({
  id: ID,
  tenantID: Tenant.ID,
  slug: Slug,
  name: Schema.String,
  kind: Kind,
  /** Bound multiplayer OpenCode session for Build channels (or agent-enabled Text channels). */
  openCodeSessionID: optional(Schema.String),
  /** Origin serving whatever the agent runs in this Build channel's compute; set for Build channels. */
  previewURL: optional(Schema.String),
  /** GitHub repository a Build channel's compute clones on its first start (`owner/name`). */
  repo: optional(GitHub.RepositoryName),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

/** Someone a message names as `@name`: the name as it was written, and who that was. */
export const Mention = Schema.Struct({
  userID: User.ID,
  name: Schema.String.check(Schema.isNonEmpty()),
}).annotate({ identifier: "Bwf.Channel.Mention" })
export type Mention = typeof Mention.Type

/** Kind of structured entity attached or referenced via composer `@` mentions or pasted URLs. */
export const ReferenceKind = Schema.Literals(["user", "ticket", "model", "channel", "message", "file", "url"]).annotate(
  { identifier: "Bwf.Channel.ReferenceKind" },
)
export type ReferenceKind = typeof ReferenceKind.Type

/** Structured, canonical ID-backed entity reference carried alongside a message for pills and AI context. */
export const Reference = Schema.Struct({
  kind: ReferenceKind,
  id: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String.check(Schema.isNonEmpty()),
  url: optional(Schema.String),
  meta: optional(Schema.String),
}).annotate({ identifier: "Bwf.Channel.Reference" })
export type Reference = typeof Reference.Type

/** A grouped emoji reaction on a channel message. */
export const Reaction = Schema.Struct({
  emoji: Schema.String.check(Schema.isNonEmpty()),
  userIDs: Schema.Array(User.ID),
}).annotate({ identifier: "Bwf.Channel.Reaction" })
export type Reaction = typeof Reaction.Type

export const AttachmentID = Schema.String.check(Schema.isPattern(/^att_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Channel.AttachmentID"),
  Schema.annotate({ identifier: "Bwf.Channel.AttachmentID" }),
  statics((schema) => {
    const create = () => schema.make("att_" + ascending())
    return { create }
  }),
)
export type AttachmentID = typeof AttachmentID.Type

export const AttachmentKind = Schema.Literals(["image", "video", "audio", "file"]).annotate({
  identifier: "Bwf.Channel.AttachmentKind",
})
export type AttachmentKind = typeof AttachmentKind.Type

/** A multimedia or file attachment uploaded to a space and attached to a message. */
export const Attachment = Schema.Struct({
  id: AttachmentID,
  name: Schema.String.check(Schema.isNonEmpty()),
  mimeType: Schema.String.check(Schema.isNonEmpty()),
  size: Schema.Number,
  kind: AttachmentKind,
  url: Schema.String.check(Schema.isNonEmpty()),
  width: optional(Schema.Int),
  height: optional(Schema.Int),
  durationMs: optional(Schema.Int),
}).annotate({ identifier: "Bwf.Channel.Attachment" })
export type Attachment = typeof Attachment.Type

export class Message extends Schema.Class<Message>("Bwf.Channel.Message")({
  id: MessageID,
  channelID: ID,
  tenantID: Tenant.ID,
  author: User.Author,
  body: Schema.String,
  /** The members the body names; left out when there are none. */
  mentions: optional(Schema.Array(Mention)),
  /** Structured entity references (tickets, models, channels, messages, files, URLs) for pills and AI context. */
  references: optional(Schema.Array(Reference)),
  /** Uploaded images, videos, audio clips, or files attached to the message. */
  attachments: optional(Schema.Array(Attachment)),
  /** Optional client-generated operation ID for idempotent send deduplication and optimistic reconciliation. */
  clientMessageID: optional(Schema.String),
  /** Set when this human message triggered or references a bound OpenCode prompt. */
  openCodeMessageID: optional(Schema.String),
  createdAt: Schema.Number,
  editedAt: optional(Schema.Number),
  reactions: optional(Schema.Array(Reaction)),
}) {}

/** A position covers a contiguous prefix of newly committed messages for one
 * channel incarnation. A snapshot replaces the local window after a reset. */
const position = { epoch: Schema.String, head: Schema.Int, firstID: optional(MessageID) }
const scope = { userID: User.ID, tenantID: Tenant.ID, channelID: ID }
export const Recovery = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("head"), ...scope, ...position }),
  Schema.Struct({ kind: Schema.Literal("snapshot"), ...scope, ...position, messages: Schema.Array(Message) }),
  Schema.Struct({
    kind: Schema.Literal("changes"),
    ...scope,
    ...position,
    messages: Schema.Array(Message),
    vanished: optional(Schema.Array(MessageID)),
    fromHead: optional(Schema.Number),
  }),
  Schema.Struct({ kind: Schema.Literal("alerts"), ...scope, ...position, messages: Schema.Array(Message) }),
]).annotate({ identifier: "Bwf.Channel.Recovery" })
export type Recovery = typeof Recovery.Type

export const CreateInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  slug: Slug,
  kind: Kind,
  openCodeSessionID: optional(Schema.String),
}).annotate({ identifier: "Bwf.Channel.CreateInput" })
export type CreateInput = typeof CreateInput.Type

export const UpdateInput = Schema.Struct({
  name: optional(Schema.String.check(Schema.isNonEmpty())),
  slug: optional(Slug),
}).annotate({ identifier: "Bwf.Channel.UpdateInput" })
export type UpdateInput = typeof UpdateInput.Type

export const BindSessionInput = Schema.Struct({
  openCodeSessionID: Schema.String.check(Schema.isNonEmpty()),
}).annotate({ identifier: "Bwf.Channel.BindSessionInput" })
export type BindSessionInput = typeof BindSessionInput.Type

export const SetRepoInput = Schema.Struct({
  /** `owner/name` of a repository one of the tenant's GitHub App installations can reach, or null to clear. */
  repo: Schema.NullOr(GitHub.RepositoryName),
}).annotate({ identifier: "Bwf.Channel.SetRepoInput" })
export type SetRepoInput = typeof SetRepoInput.Type

export const ReadState = Schema.Struct({
  channelID: ID,
  lastReadSeq: Schema.Number,
  unreadCount: Schema.Number,
}).annotate({ identifier: "Bwf.Channel.ReadState" })
export type ReadState = typeof ReadState.Type

export const VoiceParticipantMeta = Schema.Struct({
  userID: Schema.String.check(Schema.isNonEmpty()),
  ssrc: Schema.Int,
  isAI: Schema.Boolean,
  pushToAddress: Schema.Boolean,
}).annotate({ identifier: "Bwf.Channel.VoiceParticipantMeta" })
export type VoiceParticipantMeta = typeof VoiceParticipantMeta.Type

export const PersonPresence = Schema.Struct({
  userID: User.ID,
  online: Schema.Boolean,
  /** The page that they have open, as in `cursor.page`, or "private" for one that only they see. */
  place: optional(Schema.String),
  /** Since when nobody touches the app. */
  awaySince: optional(Schema.Number),
  lastSeen: optional(Schema.Number),
}).annotate({ identifier: "Bwf.Channel.PersonPresence" })
export type PersonPresence = typeof PersonPresence.Type

export const SocialEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("inventory.changed") }),
  Schema.Struct({ type: Schema.Literal("linear.changed") }),
  Schema.Struct({
    type: Schema.Literal("sync.heads"),
    channels: Schema.Array(Schema.Struct({ channelID: ID, epoch: Schema.String, head: Schema.Number })),
  }),
  Schema.Struct({
    type: Schema.Literal("chat.message"),
    message: Message,
    /** Present on a new commit only. A retry echoes the old message to its sender. */
    position: optional(Schema.Struct({ epoch: Schema.String, head: Schema.Number })),
  }),
  Schema.Struct({
    type: Schema.Literal("chat.updated"),
    message: Message,
  }),
  Schema.Struct({
    type: Schema.Literal("chat.deleted"),
    channelID: ID,
    messageID: MessageID,
  }),
  Schema.Struct({
    type: Schema.Literal("chat.reaction"),
    channelID: ID,
    messageID: MessageID,
    emoji: Schema.String,
    userID: User.ID,
    added: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("read.state"),
    channels: Schema.Array(ReadState),
  }),
  Schema.Struct({
    type: Schema.Literal("read.updated"),
    channelID: ID,
    lastReadSeq: Schema.Number,
    unreadCount: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("presence.updated"),
    onlineUserIDs: Schema.Array(User.ID),
  }),
  Schema.Struct({
    type: Schema.Literal("presence.people"),
    /** It takes the place of everything known before. Otherwise only these people changed. */
    whole: Schema.Boolean,
    people: Schema.Array(PersonPresence),
  }),
  Schema.Struct({
    type: Schema.Literal("typing.updated"),
    channelID: ID,
    userID: User.ID,
    name: optional(Schema.String),
    typing: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("cursor.updated"),
    page: Schema.String,
    userID: User.ID,
    name: optional(Schema.String),
    x: Schema.Number,
    y: Schema.Number,
    anchor: optional(Schema.String),
    ax: optional(Schema.Number),
    ay: optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("cursor.left"),
    page: Schema.String,
    userID: User.ID,
  }),
  Schema.Struct({
    type: Schema.Literal("voice.roster"),
    channelID: ID,
    participants: Schema.Array(User.Author),
    epoch: optional(Schema.Int),
    floorState: optional(Schema.String),
    floorHolderUserID: optional(Schema.String),
    aiRaisedHand: optional(Schema.Boolean),
    aiRaisedTopic: optional(Schema.String),
    participantMeta: optional(Schema.Array(VoiceParticipantMeta)),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.floor"),
    channelID: ID,
    epoch: Schema.Int,
    floorState: Schema.String,
    holderUserID: optional(Schema.String),
    holderSSRC: Schema.Int,
    aiRaisedHand: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("voice.ai_thought"),
    channelID: ID,
    turnEpoch: Schema.Int,
    turnID: Schema.Int,
    aiID: Schema.String,
    thoughtText: Schema.String,
    confidence: Schema.Number,
    timestampMs: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("voice.ai_hand"),
    channelID: ID,
    turnEpoch: Schema.Int,
    aiID: Schema.String,
    topic: Schema.String,
    confidence: Schema.Number,
    raised: Schema.Boolean,
    timestampMs: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("voice.push_to_address"),
    channelID: ID,
    userID: User.ID,
    ssrc: Schema.Int,
    active: Schema.Boolean,
    epoch: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("channel.created"),
    channel: Info,
  }),
  Schema.Struct({
    type: Schema.Literal("channel.updated"),
    channel: Info,
  }),
  Schema.Struct({
    type: Schema.Literal("channel.session_bound"),
    channelID: ID,
    openCodeSessionID: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("channel.deleted"),
    channelID: ID,
  }),
  Schema.Struct({
    type: Schema.Literal("chat.error"),
    channelID: ID,
    clientMessageID: optional(Schema.String),
    kind: optional(Schema.Literals(["delivery", "agent"])),
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("outbound.scheduled"),
    id: Schema.String,
    tenant_id: Schema.String,
    actor_user_id: Schema.String,
    action_kind: Schema.String,
    execute_at: Schema.Number,
    created_at: Schema.Number,
    draft_snapshot: Schema.NullOr(Schema.String),
    attention_id: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("outbound.cancelled"),
    id: Schema.String,
    tenant_id: Schema.String,
    actor_user_id: Schema.String,
    cancelled_at: Schema.Number,
    restored_draft: Schema.NullOr(Schema.String),
    attention_id: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("outbound.executed"),
    id: Schema.String,
    tenant_id: Schema.String,
    actor_user_id: Schema.String,
    action_kind: Schema.String,
    executed_at: Schema.Number,
    audit_result_json: Schema.NullOr(Schema.String),
    attention_id: Schema.NullOr(Schema.String),
  }),
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Bwf.Channel.SocialEvent" }))
export type SocialEvent = typeof SocialEvent.Type
