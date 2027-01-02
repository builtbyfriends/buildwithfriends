import { Rbac } from "@bwf/core/policy/rbac"
import type { MemberGate } from "@bwf/core/gateway/member-gate"
import { SocialEngine } from "@bwf/core/social/engine"
import { SocialRecovery } from "./social/recovery.js"
import { Attention } from "@bwf/schema/attention"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"

export type SocketAttachment = Schema.Schema.Type<typeof AttachmentSchema>

export interface SocialSocket {
  readonly readyState: number
  send(message: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: SocketAttachment | null): void
  deserializeAttachment(): ReturnType<WebSocket["deserializeAttachment"]>
}

export interface SocialHost {
  readonly tenantID: Tenant.ID
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly getSockets: () => ReadonlyArray<SocialSocket>
  readonly waitUntil?: (promise: Promise<unknown>) => void
  readonly dispatchAgentPrompt: (sessionID: string, payload: SocialEngine.AgentPromptPayload) => Promise<void>
  readonly onMention?: (channelID: Channel.ID, message: Channel.Message, mentionedUserID: User.ID) => Promise<void>
  readonly onSpacePoke?: (input: {
    readonly channelID: Channel.ID
    readonly epoch: string
    readonly head: number
    readonly authorUserID: User.ID
    readonly mentionedUserIDs: ReadonlySet<User.ID>
    readonly connectedUserIDs: ReadonlySet<User.ID>
  }) => Promise<void>
  readonly onAttentionClaim?: (input: {
    readonly dedupKey: string
    readonly claimed: boolean
    readonly actorUserID: User.ID
    readonly actorName: string
    readonly actorRole: Tenant.Role
  }) => Promise<boolean>
  readonly onUserDisconnected?: (userID: User.ID) => Promise<void>
}

const ClientCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("sync.check") }),
  Schema.Struct({
    type: Schema.Literal("chat.send"),
    channelID: Channel.ID,
    body: Schema.String,
    mentions: Schema.optional(Schema.Array(Channel.Mention)),
    references: Schema.optional(Schema.Array(Channel.Reference)),
    attachments: Schema.optional(Schema.Array(Channel.Attachment)),
    clientMessageID: Schema.optional(Schema.String),
    invokeAgent: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("chat.edit"),
    channelID: Channel.ID,
    messageID: Channel.MessageID,
    body: Schema.String.check(Schema.isNonEmpty()),
    mentions: Schema.optional(Schema.Array(Channel.Mention)),
  }),
  Schema.Struct({
    type: Schema.Literal("chat.delete"),
    channelID: Channel.ID,
    messageID: Channel.MessageID,
  }),
  Schema.Struct({
    type: Schema.Literal("chat.react"),
    channelID: Channel.ID,
    messageID: Channel.MessageID,
    emoji: Schema.String.check(Schema.isNonEmpty()),
  }),
  Schema.Struct({
    type: Schema.Literal("channel.read"),
    channelID: Channel.ID,
    seq: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("typing.set"),
    channelID: Channel.ID,
    typing: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("cursor.page"),
    page: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("cursor.move"),
    page: Schema.String.check(Schema.isNonEmpty()),
    x: Schema.Number,
    y: Schema.Number,
    anchor: Schema.optional(Schema.String),
    ax: Schema.optional(Schema.Number),
    ay: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("cursor.leave"),
    page: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.join"),
    channelID: Channel.ID,
  }),
  Schema.Struct({
    type: Schema.Literal("voice.leave"),
    channelID: Schema.optional(Channel.ID),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.floor.claim"),
    channelID: Channel.ID,
    expectedEpoch: Schema.optional(Schema.Int),
    floorState: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.floor.release"),
    channelID: Channel.ID,
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.push_to_address"),
    channelID: Channel.ID,
    active: Schema.Boolean,
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.ai.invite"),
    channelID: Channel.ID,
    aiID: Schema.String.check(Schema.isNonEmpty()),
    model: Schema.optional(Schema.String),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("voice.ai.dismiss"),
    channelID: Channel.ID,
    aiID: Schema.String.check(Schema.isNonEmpty()),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("attention.claim"),
    dedupKey: Schema.String.check(Schema.isNonEmpty()),
    claimed: Schema.Boolean,
    sourceKind: Schema.optional(Attention.SourceKind),
    title: Schema.optional(Schema.String),
    projectID: Schema.optional(Schema.NullOr(Schema.String)),
    threadID: Schema.optional(Schema.NullOr(Schema.String)),
    decisionID: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]).pipe(Schema.toTaggedUnion("type"))

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(ClientCommand))
const decodeUserID = Schema.decodeUnknownOption(User.ID)
const decodeChannelID = Schema.decodeUnknownOption(Channel.ID)

const VoiceJoinPayloadSchema = Schema.Struct({
  userID: Schema.String.check(Schema.isNonEmpty()),
  name: Schema.optional(Schema.String),
  avatarURL: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  isAI: Schema.optional(Schema.Boolean),
  model: Schema.optional(Schema.String),
  ssrc: Schema.optional(Schema.Int),
  resumeToken: Schema.optional(Schema.String),
  homeNodeID: Schema.optional(Schema.String),
  sfuID: Schema.optional(Schema.String),
  sfuEndpoint: Schema.optional(Schema.String),
  daveEpoch: Schema.optional(Schema.Int),
  expectedEpoch: Schema.optional(Schema.Int),
})
const decodeVoiceJoinPayload = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceJoinPayloadSchema))

const VoiceResumePayloadSchema = Schema.Struct({
  resumeToken: Schema.String.check(Schema.isNonEmpty()),
  userID: Schema.optional(Schema.String),
  homeNodeID: Schema.optional(Schema.String),
  expectedEpoch: Schema.optional(Schema.Int),
})
const decodeVoiceResumePayload = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceResumePayloadSchema))

const VoiceLeavePayloadSchema = Schema.Struct({
  userID: Schema.String.check(Schema.isNonEmpty()),
  explicit: Schema.optional(Schema.Boolean),
  expectedEpoch: Schema.optional(Schema.Int),
})
const decodeVoiceLeavePayload = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceLeavePayloadSchema))

const VoiceFloorPayloadSchema = Schema.Struct({
  expectedEpoch: Schema.Int,
  floorState: Schema.optional(Schema.String),
  floorHolderUserID: Schema.optional(Schema.NullOr(Schema.String)),
  floorHolderSSRC: Schema.optional(Schema.Int),
  aiRaisedHand: Schema.optional(Schema.Boolean),
  aiRaisedTopic: Schema.optional(Schema.NullOr(Schema.String)),
  daveEpoch: Schema.optional(Schema.Int),
  sfuID: Schema.optional(Schema.NullOr(Schema.String)),
  sfuEndpoint: Schema.optional(Schema.NullOr(Schema.String)),
  allocateMigrationID: Schema.optional(Schema.Boolean),
  migrationID: Schema.optional(Schema.Int),
  pushToAddress: Schema.optional(
    Schema.Struct({
      userID: Schema.String.check(Schema.isNonEmpty()),
      active: Schema.Boolean,
    }),
  ),
  muted: Schema.optional(
    Schema.Struct({
      userID: Schema.String.check(Schema.isNonEmpty()),
      muted: Schema.Boolean,
    }),
  ),
  deafened: Schema.optional(
    Schema.Struct({
      userID: Schema.String.check(Schema.isNonEmpty()),
      deafened: Schema.Boolean,
    }),
  ),
  inviteAI: Schema.optional(
    Schema.Struct({
      aiID: Schema.String.check(Schema.isNonEmpty()),
      model: Schema.optional(Schema.String),
      ssrc: Schema.optional(Schema.Int),
    }),
  ),
  dismissAI: Schema.optional(
    Schema.Struct({
      aiID: Schema.optional(Schema.String),
    }),
  ),
})
const decodeVoiceFloorPayload = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceFloorPayloadSchema))

const VoiceAiEventPayloadSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thought"),
    aiID: Schema.String.check(Schema.isNonEmpty()),
    turnEpoch: Schema.Int,
    turnID: Schema.Int,
    thoughtText: Schema.String,
    confidence: Schema.Number,
    timestampMs: Schema.optional(Schema.Number),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("raise_hand"),
    aiID: Schema.String.check(Schema.isNonEmpty()),
    turnEpoch: Schema.Int,
    topic: Schema.String,
    confidence: Schema.Number,
    raised: Schema.Boolean,
    timestampMs: Schema.optional(Schema.Number),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("speculative_barge_in"),
    phase: Schema.Literals(["pause_duck", "confirm", "resume"]),
    speakerUserID: Schema.optional(Schema.String),
    speakerSSRC: Schema.optional(Schema.Int),
    aiID: Schema.optional(Schema.String),
    aiSSRC: Schema.optional(Schema.Int),
    turnEpoch: Schema.optional(Schema.Int),
    turnID: Schema.optional(Schema.Int),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("interrupt"),
    speakerUserID: Schema.optional(Schema.String),
    speakerSSRC: Schema.optional(Schema.Int),
    aiID: Schema.optional(Schema.String),
    turnEpoch: Schema.optional(Schema.Int),
    expectedEpoch: Schema.optional(Schema.Int),
  }),
]).pipe(Schema.toTaggedUnion("type"))
const decodeVoiceAiEventPayload = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceAiEventPayloadSchema))

const AttachmentSchema = Schema.Struct({
  tenantID: Schema.optional(Tenant.ID),
  userID: User.ID,
  name: Schema.String,
  avatarURL: Schema.optional(Schema.String),
  role: Tenant.Role,
  voiceChannelID: Schema.optional(Channel.ID),
  cursorPage: Schema.optional(Schema.String),
  paused: Schema.optional(Schema.Boolean),
})
const decodeAttachment = Schema.decodeUnknownOption(AttachmentSchema)

export function readAttachment(socket: SocialSocket) {
  const parsed = decodeAttachment(socket.deserializeAttachment())
  return Option.isSome(parsed) ? parsed.value : undefined
}

export function allAttachments(
  host: SocialHost,
  exclude?: SocialSocket,
): ReadonlyArray<SocialEngine.ConnectionAttachment> {
  return host
    .getSockets()
    .filter((socket) => socket !== exclude && socket.readyState === WebSocket.OPEN)
    .map(readAttachment)
    .filter((entry): entry is SocialEngine.ConnectionAttachment => entry !== undefined && !entry.paused)
}

export function canReceive(socket: SocialSocket) {
  if (socket.readyState !== WebSocket.OPEN) return false
  const attachment = readAttachment(socket)
  return !!attachment && !attachment.paused
}

export function sendEvents(socket: SocialSocket, events: ReadonlyArray<Channel.SocialEvent>): void {
  if (events.length === 0 || !canReceive(socket)) return
  const frame = SocialEngine.encodeBatchFrame(events)
  try {
    socket.send(frame)
  } catch {
    // Ignore sends to closing sockets so broadcast loops stay resilient.
  }
}

export function sendToUser(host: SocialHost, userID: User.ID, events: ReadonlyArray<Channel.SocialEvent>): void {
  if (events.length === 0) return
  const frame = SocialEngine.encodeBatchFrame(events)
  host.getSockets().forEach((socket) => {
    const attachment = readAttachment(socket)
    if (!attachment || attachment.paused || attachment.userID !== userID || socket.readyState !== WebSocket.OPEN) {
      return
    }
    try {
      socket.send(frame)
    } catch {
      // Ignore sends to closing sockets so multi-device delivery stays resilient.
    }
  })
}

export function broadcastEvents(
  host: SocialHost,
  events: ReadonlyArray<Channel.SocialEvent>,
  exclude?: SocialSocket,
): void {
  if (events.length === 0) return
  const frame = SocialEngine.encodeBatchFrame(events)
  host.getSockets().forEach((socket) => {
    if (socket === exclude || !canReceive(socket)) return
    try {
      socket.send(frame)
    } catch {
      // One closing socket must never prevent delivery to remaining connected sockets.
    }
  })
}

function broadcastToPage(
  host: SocialHost,
  page: string,
  events: ReadonlyArray<Channel.SocialEvent>,
  exclude?: SocialSocket,
): void {
  if (events.length === 0) return
  const frame = SocialEngine.encodeBatchFrame(events)
  host.getSockets().forEach((socket) => {
    if (socket === exclude || socket.readyState !== WebSocket.OPEN) return
    const attachment = readAttachment(socket)
    if (!attachment || attachment.paused || attachment.cursorPage !== page) return
    try {
      socket.send(frame)
    } catch {
      // One closing socket must never prevent delivery to remaining connected sockets.
    }
  })
}

export function broadcastPresence(
  host: SocialHost,
  options?: { readonly skipRecipient?: SocialSocket; readonly excludeFromPresence?: SocialSocket },
): void {
  broadcastEvents(
    host,
    [
      {
        type: "presence.updated",
        onlineUserIDs: SocialEngine.onlineUsers(allAttachments(host, options?.excludeFromPresence)),
      },
    ],
    options?.skipRecipient,
  )
}

function toVoiceRosterEvent(
  room: SocialEngine.VoiceRoomSnapshot,
): Extract<Channel.SocialEvent, { type: "voice.roster" }> {
  const connected = room.members.filter((member) => member.connected)
  const participants = connected
    .filter((member) => !member.isAI)
    .flatMap((member) => {
      const uid = decodeUserID(member.userID)
      return Option.isSome(uid)
        ? [new User.Author({ userID: uid.value, name: member.name, avatarURL: member.avatarURL })]
        : []
    })
  const participantMeta = connected.map((member) => ({
    userID: member.userID,
    ssrc: member.ssrc,
    isAI: member.isAI,
    pushToAddress: member.pushToAddress,
  }))
  const base = {
    type: "voice.roster" as const,
    channelID: room.channelID,
    participants,
    epoch: room.epoch,
    floorState: room.floorState,
    aiRaisedHand: room.aiRaisedHand,
    ...(room.aiRaisedTopic === undefined ? null : { aiRaisedTopic: room.aiRaisedTopic }),
    participantMeta,
  }
  if (room.floorHolderUserID === undefined) return base
  return { ...base, floorHolderUserID: room.floorHolderUserID }
}

function toVoiceFloorEvent(
  room: SocialEngine.VoiceRoomSnapshot,
): Extract<Channel.SocialEvent, { type: "voice.floor" }> {
  const base = {
    type: "voice.floor" as const,
    channelID: room.channelID,
    epoch: room.epoch,
    floorState: room.floorState,
    holderSSRC: room.floorHolderSSRC,
    aiRaisedHand: room.aiRaisedHand,
  }
  if (room.floorHolderUserID === undefined) return base
  return { ...base, holderUserID: room.floorHolderUserID }
}

function emptyVoiceRosterEvent(
  channelID: Channel.ID,
  epoch?: number,
): Extract<Channel.SocialEvent, { type: "voice.roster" }> {
  const base = {
    type: "voice.roster" as const,
    channelID,
    participants: [],
    floorState: "idle" as const,
    aiRaisedHand: false,
    participantMeta: [],
  }
  if (epoch === undefined) return base
  return { ...base, epoch }
}

/** Sends the current presence, read state, and every active voice roster to a newly connected socket. */
export function sendInitialSnapshot(host: SocialHost, socket: SocialSocket): void {
  const attachments = allAttachments(host)
  const actor = readAttachment(socket)
  const voiceRosters = SocialEngine.listVoiceRooms(host.sql)
    .filter((room) => room.members.some((member) => member.connected))
    .map(toVoiceRosterEvent)
  const events: Array<Channel.SocialEvent> = [
    { type: "sync.heads", channels: SocialRecovery.heads(host.sql) },
    ...(actor ? [{ type: "read.state" as const, channels: SocialEngine.listReadStates(host.sql, actor.userID) }] : []),
    {
      type: "presence.updated",
      onlineUserIDs: SocialEngine.onlineUsers(attachments),
    },
    ...voiceRosters,
  ]
  sendEvents(socket, events)
}

export function broadcastVoiceRoster(
  host: SocialHost,
  channelID: Channel.ID,
  exclude?: SocialSocket,
  emptyEpoch?: number,
): void {
  const room = SocialEngine.getVoiceRoomSnapshot(host.sql, channelID)
  broadcastEvents(host, [room ? toVoiceRosterEvent(room) : emptyVoiceRosterEvent(channelID, emptyEpoch)], exclude)
}

/**
 * Syncs an authoritative channel-to-session binding from the Control Plane into
 * this tenant's Social Durable Object SQLite cache and broadcasts it to connected clients.
 */
export function syncChannelSession(host: SocialHost, channelID: Channel.ID, openCodeSessionID: string): void {
  SocialEngine.bindChannelSession(host.sql, channelID, openCodeSessionID)
  broadcastEvents(host, [
    {
      type: "channel.session_bound",
      channelID,
      openCodeSessionID,
    },
  ])
}

/** Broadcasts a newly created channel from the Control Plane to all connected space sockets. */
export function notifyChannelCreated(host: SocialHost, channel: Channel.Info): void {
  if (channel.openCodeSessionID) {
    SocialEngine.bindChannelSession(host.sql, channel.id, channel.openCodeSessionID)
  }
  broadcastEvents(host, [{ type: "channel.created", channel }])
}

/** Broadcasts an updated channel from the Control Plane to all connected space sockets. */
export function notifyChannelUpdated(host: SocialHost, channel: Channel.Info): void {
  broadcastEvents(host, [{ type: "channel.updated", channel }])
}

interface MutableSocketAttachment {
  tenantID?: Tenant.ID
  userID: User.ID
  name: string
  role: Tenant.Role
  avatarURL?: string
  voiceChannelID?: Channel.ID
  cursorPage?: string
  paused?: boolean
}

function attachmentWithoutCursorPage(actor: SocketAttachment): MutableSocketAttachment {
  const next: MutableSocketAttachment = {
    userID: actor.userID,
    name: actor.name,
    role: actor.role,
  }
  if (actor.tenantID !== undefined) next.tenantID = actor.tenantID
  if (actor.avatarURL !== undefined) next.avatarURL = actor.avatarURL
  if (actor.voiceChannelID !== undefined) next.voiceChannelID = actor.voiceChannelID
  if (actor.paused !== undefined) next.paused = actor.paused
  return next
}

function attachmentWithoutVoiceChannel(actor: SocketAttachment): MutableSocketAttachment {
  const next: MutableSocketAttachment = {
    userID: actor.userID,
    name: actor.name,
    role: actor.role,
  }
  if (actor.tenantID !== undefined) next.tenantID = actor.tenantID
  if (actor.avatarURL !== undefined) next.avatarURL = actor.avatarURL
  if (actor.cursorPage !== undefined) next.cursorPage = actor.cursorPage
  if (actor.paused !== undefined) next.paused = actor.paused
  return next
}

/** Drops a channel the Control Plane deleted and tells connected clients to drop it too. */
export function deleteChannel(host: SocialHost, channelID: Channel.ID): void {
  const clearedVoice = host
    .getSockets()
    .map((socket) => {
      const attachment = readAttachment(socket)
      if (!attachment || attachment.voiceChannelID !== channelID) return false
      const nextAttachment: MutableSocketAttachment = {
        tenantID: attachment.tenantID,
        userID: attachment.userID,
        name: attachment.name,
        role: attachment.role,
      }
      if (attachment.avatarURL !== undefined) nextAttachment.avatarURL = attachment.avatarURL
      if (attachment.cursorPage !== undefined) nextAttachment.cursorPage = attachment.cursorPage
      if (attachment.paused !== undefined) nextAttachment.paused = attachment.paused
      socket.serializeAttachment(nextAttachment)
      return true
    })
    .some(Boolean)
  SocialEngine.deleteChannel(host.sql, channelID)
  const events: Array<Channel.SocialEvent> = [
    ...(clearedVoice ? [{ type: "voice.roster" as const, channelID, participants: [] }] : []),
    { type: "channel.deleted", channelID },
  ]
  broadcastEvents(host, events)
}

/**
 * Updates or revokes live WebSocket access when a tenant member's role changes or membership is removed.
 */
export async function syncMemberAccess(
  host: SocialHost,
  userID: User.ID,
  role: Tenant.Role | null,
  phase: MemberGate.Phase = "commit",
): Promise<void> {
  if (phase === "commit") {
    if (role === null) {
      SocialEngine.removeMember(host.sql, userID)
      await host.onUserDisconnected?.(userID)
    } else {
      SocialEngine.upsertMember(host.sql, userID, role)
    }
  }
  const affectedVoiceChannels = new Set<Channel.ID>()
  const affectedCursorPages = new Set<string>()
  let presenceChanged = false

  if (role === null && (phase === "prepare" || phase === "commit")) {
    SocialEngine.listUserVoiceChannels(host.sql, userID).forEach((channelID) => {
      affectedVoiceChannels.add(channelID)
    })
  }

  for (const socket of host.getSockets()) {
    const attachment = readAttachment(socket)
    if (!attachment || attachment.userID !== userID) continue
    if (phase === "prepare") {
      if (role === null && !attachment.paused) {
        socket.serializeAttachment({ ...attachment, paused: true })
        if (attachment.voiceChannelID) affectedVoiceChannels.add(attachment.voiceChannelID)
        if (attachment.cursorPage) affectedCursorPages.add(attachment.cursorPage)
        presenceChanged = true
      }
      // Viewers keep read access and voice. Restrict writes immediately
      // without dropping messages, alerts or roster changes during the edit.
      if (role === "viewer") socket.serializeAttachment({ ...attachment, role })
      continue
    }
    if (phase === "abort") {
      if (attachment.paused || role === "viewer") socket.close(4002, "Recheck membership")
      continue
    }
    if (role === null) {
      if (!attachment.paused) {
        if (attachment.voiceChannelID) affectedVoiceChannels.add(attachment.voiceChannelID)
        if (attachment.cursorPage) affectedCursorPages.add(attachment.cursorPage)
        presenceChanged = true
      }
      // An incoming command may already be queued when the close starts.
      socket.serializeAttachment(null)
      try {
        socket.close(4003, "Membership revoked")
      } catch {
        // Socket already closing.
      }
      continue
    }
    if (attachment.paused) {
      socket.close(4002, "Recheck membership")
      continue
    }
    socket.serializeAttachment({ ...attachment, role })
  }

  for (const page of affectedCursorPages) {
    broadcastToPage(host, page, [{ type: "cursor.left", page, userID }])
  }

  const leaveEpochs = new Map<Channel.ID, number>()
  if (role === null && (phase === "prepare" || phase === "commit")) {
    for (const channelID of affectedVoiceChannels) {
      const left = SocialEngine.leaveVoiceRoom(host.sql, { channelID, userID, explicit: true })
      if (!left.conflict && left.epoch > 0) leaveEpochs.set(channelID, left.epoch)
    }
  }

  if (presenceChanged || leaveEpochs.size > 0) {
    const remainingAttachments = allAttachments(host)
    const events: Array<Channel.SocialEvent> = [
      {
        type: "presence.updated",
        onlineUserIDs: SocialEngine.onlineUsers(remainingAttachments),
      },
    ]
    for (const channelID of affectedVoiceChannels) {
      const room = SocialEngine.getVoiceRoomSnapshot(host.sql, channelID)
      events.push(room ? toVoiceRosterEvent(room) : emptyVoiceRosterEvent(channelID, leaveEpochs.get(channelID)))
    }
    broadcastEvents(host, events)
  }
}

export async function handleSocketMessage(host: SocialHost, socket: SocialSocket, raw: string): Promise<void> {
  const actor = readAttachment(socket)
  if (!actor) return
  if (actor.paused) {
    // A lost final acknowledgement must never restore the prior grant.
    // A fresh connection goes through authorization again.
    socket.close(4002, "Recheck membership")
    return
  }

  const parsed = decodeCommand(raw)
  if (Option.isNone(parsed)) return
  const command = parsed.value

  if (command.type === "sync.check") {
    sendInitialSnapshot(host, socket)
    return
  }

  if (command.type === "channel.read") {
    if (!Rbac.allows(actor.role, "channel.read")) return
    const state = SocialEngine.markChannelRead(host.sql, {
      userID: actor.userID,
      channelID: command.channelID,
      seq: command.seq,
    })
    sendToUser(host, actor.userID, [
      {
        type: "read.updated",
        channelID: state.channelID,
        lastReadSeq: state.lastReadSeq,
        unreadCount: state.unreadCount,
      },
    ])
    return
  }

  if (command.type === "typing.set") {
    if (!Rbac.allows(actor.role, "channel.write")) return
    broadcastEvents(
      host,
      [
        {
          type: "typing.updated",
          channelID: command.channelID,
          userID: actor.userID,
          name: actor.name,
          typing: command.typing,
        },
      ],
      socket,
    )
    return
  }

  if (command.type === "cursor.page") {
    if (!Rbac.allows(actor.role, "channel.read")) return
    const nextPage = command.page && command.page.length > 0 && command.page.length <= 256 ? command.page : undefined
    if (actor.cursorPage === nextPage) return
    if (actor.cursorPage !== undefined) {
      broadcastToPage(
        host,
        actor.cursorPage,
        [{ type: "cursor.left", page: actor.cursorPage, userID: actor.userID }],
        socket,
      )
    }
    socket.serializeAttachment(
      nextPage !== undefined ? { ...actor, cursorPage: nextPage } : attachmentWithoutCursorPage(actor),
    )
    return
  }

  if (command.type === "cursor.move") {
    if (!Rbac.allows(actor.role, "channel.read")) return
    if (command.page.length > 256 || !Number.isFinite(command.x) || !Number.isFinite(command.y)) return
    if (actor.cursorPage !== command.page) {
      if (actor.cursorPage !== undefined) {
        broadcastToPage(
          host,
          actor.cursorPage,
          [{ type: "cursor.left", page: actor.cursorPage, userID: actor.userID }],
          socket,
        )
      }
      socket.serializeAttachment({ ...actor, cursorPage: command.page })
    }
    const anchor = command.anchor && command.anchor.length <= 256 ? command.anchor : undefined
    const hasAnchorPos =
      anchor !== undefined &&
      command.ax !== undefined &&
      command.ay !== undefined &&
      Number.isFinite(command.ax) &&
      Number.isFinite(command.ay)
    broadcastToPage(
      host,
      command.page,
      [
        {
          type: "cursor.updated",
          page: command.page,
          userID: actor.userID,
          name: actor.name,
          x: command.x,
          y: command.y,
          ...(hasAnchorPos ? { anchor, ax: command.ax, ay: command.ay } : null),
        },
      ],
      socket,
    )
    return
  }

  if (command.type === "cursor.leave") {
    const page = command.page ?? actor.cursorPage
    if (page !== undefined) {
      broadcastToPage(host, page, [{ type: "cursor.left", page, userID: actor.userID }], socket)
    }
    return
  }

  if (command.type === "voice.join") {
    if (!Rbac.allows(actor.role, "voice.join")) return
    const previous = actor.voiceChannelID
    if (previous && previous !== command.channelID) {
      const left = SocialEngine.leaveVoiceRoom(host.sql, {
        channelID: previous,
        userID: actor.userID,
        explicit: true,
      })
      broadcastVoiceRoster(host, previous, undefined, left.conflict ? undefined : left.epoch)
    }
    SocialEngine.joinVoiceRoom(host.sql, {
      channelID: command.channelID,
      userID: actor.userID,
      name: actor.name,
      avatarURL: actor.avatarURL,
      role: actor.role,
    })
    socket.serializeAttachment({ ...actor, voiceChannelID: command.channelID })
    broadcastVoiceRoster(host, command.channelID)
    return
  }

  if (command.type === "voice.leave") {
    const targetChannel = command.channelID ?? actor.voiceChannelID
    if (!targetChannel) return
    const left = SocialEngine.leaveVoiceRoom(host.sql, {
      channelID: targetChannel,
      userID: actor.userID,
      explicit: true,
    })
    if (actor.voiceChannelID === targetChannel) {
      socket.serializeAttachment(attachmentWithoutVoiceChannel(actor))
    }
    broadcastVoiceRoster(host, targetChannel, undefined, left.conflict ? undefined : left.epoch)
    return
  }

  if (command.type === "voice.floor.claim") {
    if (!Rbac.allows(actor.role, "voice.join")) return
    const member = SocialEngine.getVoiceMember(host.sql, command.channelID, actor.userID)
    if (!member) return
    const updated = SocialEngine.updateVoiceFloor(host.sql, {
      channelID: command.channelID,
      expectedEpoch: command.expectedEpoch,
      floorState: command.floorState ?? "human_speaking",
      floorHolderUserID: actor.userID,
      floorHolderSSRC: member.ssrc,
    })
    if (!updated) return
    if (updated.conflict) {
      if (updated.state) sendEvents(socket, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
      return
    }
    broadcastEvents(host, [toVoiceFloorEvent(updated.state)])
    return
  }

  if (command.type === "voice.floor.release") {
    if (!Rbac.allows(actor.role, "voice.join")) return
    const current = SocialEngine.getVoiceRoomSnapshot(host.sql, command.channelID)
    if (!current) return
    if (
      current.floorHolderUserID &&
      current.floorHolderUserID !== actor.userID &&
      !Rbac.allows(actor.role, "channel.manage")
    ) {
      return
    }
    const updated = SocialEngine.updateVoiceFloor(host.sql, {
      channelID: command.channelID,
      expectedEpoch: command.expectedEpoch,
      floorState: "idle",
      floorHolderUserID: null,
      floorHolderSSRC: 0,
    })
    if (!updated) return
    if (updated.conflict) {
      if (updated.state) sendEvents(socket, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
      return
    }
    broadcastEvents(host, [toVoiceFloorEvent(updated.state)])
    return
  }

  if (command.type === "voice.push_to_address") {
    if (!Rbac.allows(actor.role, "voice.join")) return
    const member = SocialEngine.getVoiceMember(host.sql, command.channelID, actor.userID)
    if (!member) return
    const updated = SocialEngine.updateVoiceFloor(host.sql, {
      channelID: command.channelID,
      expectedEpoch: command.expectedEpoch,
      pushToAddress: { userID: actor.userID, active: command.active },
    })
    if (!updated) return
    if (updated.conflict) {
      if (updated.state) sendEvents(socket, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
      return
    }
    broadcastEvents(host, [
      {
        type: "voice.push_to_address",
        channelID: command.channelID,
        userID: actor.userID,
        ssrc: member.ssrc,
        active: command.active,
        epoch: updated.epoch,
      },
      toVoiceRosterEvent(updated.state),
    ])
    return
  }

  if (command.type === "voice.ai.invite") {
    if (!Rbac.allows(actor.role, "agent.prompt")) return
    const updated = SocialEngine.updateVoiceFloor(host.sql, {
      channelID: command.channelID,
      expectedEpoch: command.expectedEpoch,
      inviteAI: { aiID: command.aiID, model: command.model },
      aiRaisedHand: false,
      aiRaisedTopic: null,
    })
    if (!updated) return
    if (updated.conflict) {
      if (updated.state) sendEvents(socket, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
      return
    }
    broadcastEvents(host, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
    return
  }

  if (command.type === "voice.ai.dismiss") {
    if (!Rbac.allows(actor.role, "agent.prompt")) return
    const updated = SocialEngine.updateVoiceFloor(host.sql, {
      channelID: command.channelID,
      expectedEpoch: command.expectedEpoch,
      dismissAI: { aiID: command.aiID },
      aiRaisedHand: false,
      aiRaisedTopic: null,
    })
    if (!updated) return
    if (updated.conflict) {
      if (updated.state) sendEvents(socket, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
      return
    }
    broadcastEvents(host, [toVoiceRosterEvent(updated.state), toVoiceFloorEvent(updated.state)])
    return
  }

  if (command.type === "attention.claim") {
    if (!Rbac.allows(actor.role, "channel.write")) return
    await host.onAttentionClaim?.({
      dedupKey: command.dedupKey,
      claimed: command.claimed,
      actorUserID: actor.userID,
      actorName: actor.name,
      actorRole: actor.role,
    })
    return
  }

  if (command.type === "chat.edit") {
    if (!Rbac.allows(actor.role, "channel.write")) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message: "You do not have permission to edit messages in this tenant.",
        },
      ])
      return
    }
    const edited = SocialEngine.editMessage(host.sql, {
      channelID: command.channelID,
      messageID: command.messageID,
      actorUserID: actor.userID,
      body: command.body,
      mentions: SocialEngine.mentionsIn(command.body, command.mentions ?? []),
    })
    if (!edited.ok) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message: edited.reason === "forbidden" ? "You can only edit your own messages." : "Message not found.",
        },
      ])
      return
    }
    broadcastEvents(host, [{ type: "chat.updated", message: edited.message }])
    return
  }

  if (command.type === "chat.delete") {
    if (!Rbac.allows(actor.role, "channel.write")) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message: "You do not have permission to delete messages in this tenant.",
        },
      ])
      return
    }
    const deleted = SocialEngine.deleteMessage(host.sql, {
      channelID: command.channelID,
      messageID: command.messageID,
      actorUserID: actor.userID,
      allowManage: Rbac.allows(actor.role, "channel.manage"),
    })
    if (!deleted.ok) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message:
            deleted.reason === "forbidden"
              ? "You do not have permission to delete this message."
              : "Message not found.",
        },
      ])
      return
    }
    broadcastEvents(host, [{ type: "chat.deleted", channelID: command.channelID, messageID: command.messageID }])
    return
  }

  if (command.type === "chat.react") {
    if (!Rbac.allows(actor.role, "channel.write")) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message: "You do not have permission to react to messages in this tenant.",
        },
      ])
      return
    }
    const reacted = SocialEngine.toggleReaction(host.sql, {
      channelID: command.channelID,
      messageID: command.messageID,
      emoji: command.emoji,
      userID: actor.userID,
    })
    if (!reacted.ok) {
      sendEvents(socket, [
        {
          type: "chat.error",
          channelID: command.channelID,
          kind: "delivery",
          message: "Message not found.",
        },
      ])
      return
    }
    broadcastEvents(host, [
      {
        type: "chat.reaction",
        channelID: command.channelID,
        messageID: command.messageID,
        emoji: command.emoji,
        userID: actor.userID,
        added: reacted.added,
      },
    ])
    return
  }

  await sendChat(host, actor, command, (events) => sendEvents(socket, events))
}

export interface ChatActor {
  readonly userID: User.ID
  readonly name: string
  readonly avatarURL?: string
  readonly role: Tenant.Role
}

export interface ChatSend {
  readonly channelID: Channel.ID
  readonly body: string
  readonly clientMessageID?: string
  readonly mentions?: ReadonlyArray<Channel.Mention>
  readonly references?: ReadonlyArray<Channel.Reference>
  readonly attachments?: ReadonlyArray<Channel.Attachment>
  readonly invokeAgent?: boolean
}

/** Posts a message as `actor`. `report` gets what only the sender hears, such as a refusal. */
export async function sendChat(
  host: SocialHost,
  actor: ChatActor,
  command: ChatSend,
  report: (events: ReadonlyArray<Channel.SocialEvent>) => void,
): Promise<void> {
  if (!Rbac.allows(actor.role, "channel.write")) {
    report([
      {
        type: "chat.error",
        channelID: command.channelID,
        clientMessageID: command.clientMessageID,
        kind: "delivery",
        message: "You do not have permission to send messages in this tenant.",
      },
    ])
    return
  }
  const attachments = SocialEngine.resolveAttachments(host.sql, host.tenantID, command.attachments)
  if (command.body.trim().length === 0 && attachments.length === 0) {
    report([
      {
        type: "chat.error",
        channelID: command.channelID,
        clientMessageID: command.clientMessageID,
        kind: "delivery",
        message: "Message body or attachment is required.",
      },
    ])
    return
  }
  const author = new User.Author({
    userID: actor.userID,
    name: actor.name,
    avatarURL: actor.avatarURL,
  })
  const references = SocialEngine.referencesIn(command.references)
  const hasModelRef = references.some((ref) => ref.kind === "model")
  const invokeAgent = command.invokeAgent ?? (hasModelRef ? true : undefined)
  const appended = SocialEngine.appendMessageIdempotent(host.sql, {
    tenantID: host.tenantID,
    channelID: command.channelID,
    author,
    body: command.body,
    mentions: SocialEngine.mentionsIn(command.body, command.mentions ?? []),
    references,
    attachments,
    invokeAgent,
    clientMessageID: command.clientMessageID,
  })
  if (appended.conflict) {
    report([
      {
        type: "chat.error",
        kind: "delivery",
        channelID: command.channelID,
        clientMessageID: command.clientMessageID,
        message: "This send ID already belongs to another message.",
      },
    ])
    return
  }
  let fanout: Promise<unknown> | undefined
  if (appended.inserted) {
    // No await between insertion and reading the trigger-assigned head.
    const position = SocialRecovery.position(host.sql, command.channelID)
    broadcastEvents(host, [{ type: "chat.message", message: appended.message, position }])
    const mentionedUserIDs = new Set<User.ID>()
    const tasks: Array<Promise<unknown>> = []
    if (appended.message.mentions && appended.message.mentions.length > 0 && host.onMention) {
      const members = new Set(SocialEngine.listMemberIDs(host.sql))
      for (const mention of appended.message.mentions) {
        if (mention.userID === actor.userID) continue
        if (!members.has(mention.userID)) continue
        mentionedUserIDs.add(mention.userID)
        tasks.push(host.onMention(command.channelID, appended.message, mention.userID))
      }
    }
    if (host.onSpacePoke) {
      const connectedUserIDs = new Set(allAttachments(host).map((attachment) => attachment.userID))
      tasks.push(
        host.onSpacePoke({
          channelID: command.channelID,
          epoch: position.epoch,
          head: position.head,
          authorUserID: actor.userID,
          mentionedUserIDs,
          connectedUserIDs,
        }),
      )
    }
    if (tasks.length > 0) {
      fanout = Promise.allSettled(tasks)
      host.waitUntil?.(fanout)
    }
  } else {
    // Re-echo to the retrying sender so optimistic UI reconciles without duplicating human messages.
    report([{ type: "chat.message", message: appended.message }])
  }

  const settleFanout = async () => {
    if (fanout && !host.waitUntil) await fanout
  }

  if (!SocialEngine.shouldInvokeAgent(command.body, invokeAgent)) {
    await settleFanout()
    return
  }
  if (!Rbac.allows(actor.role, "agent.prompt")) {
    await settleFanout()
    return
  }

  const sessionID = SocialEngine.getChannelSession(host.sql, command.channelID)
  if (!sessionID) {
    report([
      {
        type: "chat.error",
        channelID: command.channelID,
        clientMessageID: command.clientMessageID,
        kind: "agent",
        message: "No agent session is bound to this channel yet.",
      },
    ])
    await settleFanout()
    return
  }

  if (appended.agentDispatched) {
    await settleFanout()
    return
  }
  if (SocialEngine.isMessageDispatchedToSession(host.sql, command.channelID, sessionID, appended.message.id)) {
    await settleFanout()
    return
  }

  // Load only messages posted since the last successful dispatch to THIS bound session.
  const recentSinceDispatch = SocialEngine.listMessagesSinceLastDispatch(
    host.sql,
    command.channelID,
    sessionID,
    appended.message.id,
  )
  const payload = SocialEngine.buildAgentPromptPayload({
    tenantID: host.tenantID,
    channelID: command.channelID,
    openCodeSessionID: sessionID,
    promptID: appended.message.id,
    author,
    prompt: command.body,
    references,
    attachments,
    recentMessages: recentSinceDispatch,
  })
  try {
    await host.dispatchAgentPrompt(sessionID, payload)
    SocialEngine.markAgentDispatched(
      host.sql,
      appended.message.id,
      sessionID,
      command.channelID,
      appended.message.createdAt,
      appended.message.id,
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Failed to dispatch prompt to agent."
    broadcastEvents(host, [
      {
        type: "chat.error",
        channelID: command.channelID,
        clientMessageID: command.clientMessageID,
        kind: "agent",
        message: detail,
      },
    ])
  } finally {
    await settleFanout()
  }
}

export async function handleSocketClose(host: SocialHost, socket: SocialSocket): Promise<void> {
  const actor = readAttachment(socket)
  if (actor?.cursorPage !== undefined) {
    broadcastToPage(
      host,
      actor.cursorPage,
      [{ type: "cursor.left", page: actor.cursorPage, userID: actor.userID }],
      socket,
    )
  }
  if (actor?.voiceChannelID) {
    const voiceChannelID = actor.voiceChannelID
    const stillConnectedElsewhere = host.getSockets().some((other) => {
      if (other === socket || other.readyState !== WebSocket.OPEN) return false
      const otherActor = readAttachment(other)
      return otherActor?.userID === actor.userID && otherActor.voiceChannelID === voiceChannelID
    })
    if (!stillConnectedElsewhere) {
      const left = SocialEngine.leaveVoiceRoom(host.sql, {
        channelID: voiceChannelID,
        userID: actor.userID,
        explicit: true,
      })
      broadcastVoiceRoster(host, voiceChannelID, socket, left.conflict ? undefined : left.epoch)
    }
  }
  broadcastPresence(host, { skipRecipient: socket, excludeFromPresence: socket })
  if (actor) {
    const stillConnected = allAttachments(host, socket).some((entry) => entry.userID === actor.userID)
    if (!stillConnected) {
      await host.onUserDisconnected?.(actor.userID)
    }
  }
}

function jsonError(status: number, tag: string, message: string): Response {
  return Response.json({ _tag: tag, message }, { status })
}

export async function handleVoiceInternalRoute(
  host: SocialHost,
  request: Request,
  pathname: string,
): Promise<Response | undefined> {
  if (!pathname.startsWith("/internal/voice/")) return undefined

  if (pathname === "/internal/voice/rooms") {
    if (request.method !== "GET") return jsonError(405, "Bwf.InvalidRequestError", "Use GET.")
    return Response.json({ rooms: SocialEngine.listVoiceRooms(host.sql) })
  }

  const roomMatch = /^\/internal\/voice\/rooms\/([^/]+)(?:\/(join|resume|leave|floor|ai-event))?$/u.exec(pathname)
  if (!roomMatch) return jsonError(404, "Bwf.NotFoundError", "Voice route not found.")

  const channelOpt = decodeChannelID(roomMatch[1])
  if (Option.isNone(channelOpt)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid channel ID.")
  const channelID = channelOpt.value
  const action = roomMatch[2]

  if (!action) {
    if (request.method !== "GET") return jsonError(405, "Bwf.InvalidRequestError", "Use GET.")
    const room = SocialEngine.getVoiceRoomSnapshot(host.sql, channelID)
    if (!room) return jsonError(404, "Bwf.NotFoundError", "Voice room not found.")
    return Response.json(room)
  }

  if (request.method !== "POST") return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
  const rawBody = await request.text()

  if (action === "join") {
    const payload = decodeVoiceJoinPayload(rawBody)
    if (Option.isNone(payload)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid voice join payload.")
    const value = payload.value
    const result = SocialEngine.joinVoiceRoom(host.sql, {
      channelID,
      userID: value.userID,
      name: value.name ?? value.userID,
      avatarURL: value.avatarURL,
      role: value.role ?? "member",
      isAI: value.isAI,
      model: value.model,
      ssrc: value.ssrc,
      resumeToken: value.resumeToken,
      homeNodeID: value.homeNodeID,
      sfuID: value.sfuID,
      sfuEndpoint: value.sfuEndpoint,
      daveEpoch: value.daveEpoch,
      expectedEpoch: value.expectedEpoch,
    })
    if (result.conflict) {
      return Response.json(
        { conflict: true, currentEpoch: result.currentEpoch, room: result.state ?? null },
        { status: 409 },
      )
    }
    broadcastEvents(host, [toVoiceRosterEvent(result.state)])
    return Response.json({ epoch: result.epoch, member: result.member, room: result.state })
  }

  if (action === "resume") {
    const payload = decodeVoiceResumePayload(rawBody)
    if (Option.isNone(payload)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid voice resume payload.")
    const result = SocialEngine.resumeVoiceMember(host.sql, {
      channelID,
      resumeToken: payload.value.resumeToken,
      userID: payload.value.userID,
      homeNodeID: payload.value.homeNodeID,
      expectedEpoch: payload.value.expectedEpoch,
    })
    if (!result.ok) {
      if (result.reason === "not_found") return jsonError(404, "Bwf.NotFoundError", "Voice room not found.")
      if (result.reason === "invalid_token") {
        return jsonError(401, "Bwf.UnauthorizedError", "Invalid resume token.")
      }
      return Response.json(
        { conflict: true, currentEpoch: result.currentEpoch, room: result.state ?? null },
        { status: 409 },
      )
    }
    broadcastEvents(host, [toVoiceRosterEvent(result.state)])
    return Response.json({ epoch: result.epoch, member: result.member, room: result.state })
  }

  if (action === "leave") {
    const payload = decodeVoiceLeavePayload(rawBody)
    if (Option.isNone(payload)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid voice leave payload.")
    const result = SocialEngine.leaveVoiceRoom(host.sql, {
      channelID,
      userID: payload.value.userID,
      explicit: payload.value.explicit,
      expectedEpoch: payload.value.expectedEpoch,
    })
    if (result.conflict) {
      return Response.json(
        { conflict: true, currentEpoch: result.currentEpoch, room: result.state ?? null },
        { status: 409 },
      )
    }
    broadcastEvents(host, [
      result.state ? toVoiceRosterEvent(result.state) : emptyVoiceRosterEvent(channelID, result.epoch),
    ])
    return Response.json({ epoch: result.epoch, room: result.state ?? null })
  }

  if (action === "floor") {
    const payload = decodeVoiceFloorPayload(rawBody)
    if (Option.isNone(payload)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid voice floor payload.")
    const value = payload.value
    const result = SocialEngine.updateVoiceFloor(host.sql, {
      channelID,
      expectedEpoch: value.expectedEpoch,
      floorState: value.floorState,
      floorHolderUserID: value.floorHolderUserID,
      floorHolderSSRC: value.floorHolderSSRC,
      aiRaisedHand: value.aiRaisedHand,
      aiRaisedTopic: value.aiRaisedTopic,
      daveEpoch: value.daveEpoch,
      sfuID: value.sfuID,
      sfuEndpoint: value.sfuEndpoint,
      allocateMigrationID: value.allocateMigrationID,
      migrationID: value.migrationID,
      pushToAddress: value.pushToAddress,
      muted: value.muted,
      deafened: value.deafened,
      inviteAI: value.inviteAI,
      dismissAI: value.dismissAI,
    })
    if (!result) return jsonError(404, "Bwf.NotFoundError", "Voice room not found.")
    if (result.conflict) {
      return Response.json(
        { conflict: true, currentEpoch: result.currentEpoch, room: result.state ?? null },
        { status: 409 },
      )
    }
    const events: Array<Channel.SocialEvent> = [toVoiceFloorEvent(result.state)]
    if (value.pushToAddress) {
      const targetUserID = decodeUserID(value.pushToAddress.userID)
      const targetMember = result.state.members.find((member) => member.userID === value.pushToAddress?.userID)
      if (Option.isSome(targetUserID) && targetMember) {
        events.push({
          type: "voice.push_to_address",
          channelID,
          userID: targetUserID.value,
          ssrc: targetMember.ssrc,
          active: value.pushToAddress.active,
          epoch: result.epoch,
        })
      }
    }
    if (value.inviteAI || value.dismissAI || value.pushToAddress) {
      events.push(toVoiceRosterEvent(result.state))
    }
    broadcastEvents(host, events)
    return Response.json({ epoch: result.epoch, room: result.state })
  }

  const aiPayload = decodeVoiceAiEventPayload(rawBody)
  if (Option.isNone(aiPayload)) return jsonError(400, "Bwf.InvalidRequestError", "Invalid AI voice event payload.")
  const aiEvent = aiPayload.value
  const now = Date.now()
  const outcome = SocialEngine.ingestVoiceAiEvent(host.sql, channelID, aiEvent, now)
  if (outcome.conflict) {
    return Response.json(
      { conflict: true, currentEpoch: outcome.currentEpoch, room: outcome.state ?? null },
      { status: 409 },
    )
  }

  const events: Array<Channel.SocialEvent> = []
  if (aiEvent.type === "thought") {
    events.push({
      type: "voice.ai_thought",
      channelID,
      turnEpoch: aiEvent.turnEpoch,
      turnID: aiEvent.turnID,
      aiID: aiEvent.aiID,
      thoughtText: aiEvent.thoughtText,
      confidence: aiEvent.confidence,
      timestampMs: aiEvent.timestampMs ?? now,
    })
  }
  if (aiEvent.type === "raise_hand") {
    events.push({
      type: "voice.ai_hand",
      channelID,
      turnEpoch: aiEvent.turnEpoch,
      aiID: aiEvent.aiID,
      topic: aiEvent.topic,
      confidence: aiEvent.confidence,
      raised: aiEvent.raised,
      timestampMs: aiEvent.timestampMs ?? now,
    })
    if (outcome.state) events.push(toVoiceFloorEvent(outcome.state))
  }
  if ((aiEvent.type === "speculative_barge_in" || aiEvent.type === "interrupt") && outcome.state) {
    events.push(toVoiceFloorEvent(outcome.state))
  }
  broadcastEvents(host, events)
  return Response.json({ ok: true, epoch: outcome.currentEpoch, room: outcome.state ?? null })
}
