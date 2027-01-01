export * as SpaceSockets from "./space-sockets.js"

import { Channel } from "@bwf/schema/channel"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { BwfClient } from "./client.js"

const WS_OPEN = 1

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: "open", listener: () => void): void
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  addEventListener(type: "close", listener: (event: { readonly code?: number; readonly reason?: string }) => void): void
  addEventListener(type: "error", listener: (event: unknown) => void): void
}

export interface VoiceCall {
  readonly tenantID: Tenant.ID
  readonly channelID: Channel.ID
}

export interface SpaceState {
  readonly tenantID: Tenant.ID
  readonly status: "connecting" | "open" | "closed"
  readonly onlineUserIDs: ReadonlyArray<User.ID>
  readonly voiceRosters: ReadonlyMap<Channel.ID, ReadonlyArray<User.Author>>
  readonly channels: ReadonlyArray<Channel.Info>
}

export interface Options {
  readonly baseURL: string
  readonly token: string
  /**
   * - `"all-spaces"` (default): keeps one persistent social socket open per opened space so
   *   `channel.created` and presence updates arrive live across every space.
   * - `"active-and-voice"`: keeps the active space's socket plus the active voice-call space's
   *   socket open, closing idle background spaces while never tearing down an active voice call.
   */
  readonly mode?: "all-spaces" | "active-and-voice"
  /** Delay before reconnecting a dropped space socket. Set `false` or `0` to disable auto-reconnect. */
  readonly reconnectDelayMs?: number | false
  readonly createWebSocket?: (
    url: string,
    context: { readonly tenantID: Tenant.ID; readonly token: string },
  ) => WebSocketLike
  readonly onEvent?: (tenantID: Tenant.ID, event: BwfClient.SocialEvent) => void
  readonly onStatusChange?: (tenantID: Tenant.ID, status: "connecting" | "open" | "closed") => void
}

interface SpaceEntry {
  readonly tenantID: Tenant.ID
  socket: WebSocketLike | undefined
  status: "connecting" | "open" | "closed"
  generation: number
  reconnectTimer: ReturnType<typeof setTimeout> | undefined
  pendingFrames: Array<string>
  onlineUserIDs: ReadonlyArray<User.ID>
  voiceRosters: Map<Channel.ID, ReadonlyArray<User.Author>>
  channels: Array<Channel.Info>
}

function appendAuthToken(rawURL: string, token: string): string {
  const parsed = new URL(rawURL)
  if (!parsed.searchParams.has("auth_token")) {
    parsed.searchParams.set("auth_token", token)
  }
  return parsed.toString()
}

function upsertChannel(channels: Array<Channel.Info>, incoming: Channel.Info): void {
  const index = channels.findIndex((ch) => ch.id === incoming.id)
  if (index >= 0) {
    channels[index] = incoming
    return
  }
  channels.push(incoming)
}

function applySocialEvent(entry: SpaceEntry, event: BwfClient.SocialEvent): void {
  if (event.type === "presence.updated") {
    entry.onlineUserIDs = event.onlineUserIDs
    return
  }
  if (event.type === "voice.roster") {
    if (event.participants.length === 0) {
      entry.voiceRosters.delete(event.channelID)
      return
    }
    entry.voiceRosters.set(event.channelID, event.participants)
    return
  }
  if (event.type === "channel.created" || event.type === "channel.updated") {
    upsertChannel(entry.channels, event.channel)
    return
  }
  if (event.type === "channel.deleted") {
    entry.channels = entry.channels.filter((ch) => ch.id !== event.channelID)
    entry.voiceRosters.delete(event.channelID)
    return
  }
  if (event.type === "channel.session_bound") {
    const index = entry.channels.findIndex((ch) => ch.id === event.channelID)
    if (index < 0) return
    const existing = entry.channels[index]
    if (!existing) return
    entry.channels[index] = new Channel.Info({
      id: existing.id,
      tenantID: existing.tenantID,
      slug: existing.slug,
      name: existing.name,
      kind: existing.kind,
      openCodeSessionID: event.openCodeSessionID,
      previewURL: existing.previewURL,
      repo: existing.repo,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    })
  }
}

export function create(options: Options) {
  const client = BwfClient.create({ baseURL: options.baseURL, token: options.token })
  const mode = options.mode ?? "all-spaces"
  const reconnectDelayMs = options.reconnectDelayMs === undefined ? 1000 : options.reconnectDelayMs
  const spaces = new Map<Tenant.ID, SpaceEntry>()
  const state = {
    activeTenantID: undefined as Tenant.ID | undefined,
    voiceCall: undefined as VoiceCall | undefined,
    closed: false,
  }

  function snapshot(entry: SpaceEntry): SpaceState {
    return {
      tenantID: entry.tenantID,
      status: entry.status,
      onlineUserIDs: [...entry.onlineUserIDs],
      voiceRosters: new Map(entry.voiceRosters),
      channels: [...entry.channels],
    }
  }

  function getOrCreateEntry(tenantID: Tenant.ID): SpaceEntry {
    const existing = spaces.get(tenantID)
    if (existing) return existing
    const created: SpaceEntry = {
      tenantID,
      socket: undefined,
      status: "closed",
      generation: 0,
      reconnectTimer: undefined,
      pendingFrames: [],
      onlineUserIDs: [],
      voiceRosters: new Map(),
      channels: [],
    }
    spaces.set(tenantID, created)
    return created
  }

  function setStatus(entry: SpaceEntry, next: "connecting" | "open" | "closed"): void {
    if (entry.status === next) return
    entry.status = next
    options.onStatusChange?.(entry.tenantID, next)
  }

  function clearReconnectTimer(entry: SpaceEntry): void {
    if (entry.reconnectTimer === undefined) return
    clearTimeout(entry.reconnectTimer)
    entry.reconnectTimer = undefined
  }

  function sendRaw(entry: SpaceEntry, frame: string): void {
    if (entry.socket && entry.socket.readyState === WS_OPEN) {
      entry.socket.send(frame)
      return
    }
    entry.pendingFrames.push(frame)
  }

  function connectEntry(entry: SpaceEntry): void {
    if (state.closed) return
    if (entry.socket && (entry.status === "connecting" || entry.status === "open")) return

    clearReconnectTimer(entry)
    entry.generation += 1
    const generation = entry.generation
    setStatus(entry, "connecting")

    const rawURL = client.socialWebSocketURL(entry.tenantID)
    const socket: WebSocketLike = options.createWebSocket
      ? options.createWebSocket(rawURL, { tenantID: entry.tenantID, token: options.token })
      : new WebSocket(appendAuthToken(rawURL, options.token))
    entry.socket = socket

    socket.addEventListener("open", () => {
      if (state.closed || entry.generation !== generation) return
      setStatus(entry, "open")

      const queued = entry.pendingFrames.splice(0, entry.pendingFrames.length)
      const activeVoice = state.voiceCall
      const needsVoiceRejoin =
        activeVoice !== undefined &&
        activeVoice.tenantID === entry.tenantID &&
        !queued.some((frame) => frame.includes('"type":"voice.join"'))
      if (needsVoiceRejoin && activeVoice) {
        socket.send(BwfClient.encodeSocialCommand({ type: "voice.join", channelID: activeVoice.channelID }))
      }
      queued.forEach((frame) => {
        socket.send(frame)
      })
    })

    socket.addEventListener("message", (event) => {
      if (state.closed || entry.generation !== generation) return
      if (typeof event.data !== "string") return
      const events = BwfClient.decodeSocialBatch(event.data)
      events.forEach((socialEvent) => {
        applySocialEvent(entry, socialEvent)
        options.onEvent?.(entry.tenantID, socialEvent)
      })
    })

    socket.addEventListener("close", () => {
      if (entry.generation !== generation) return
      entry.socket = undefined
      setStatus(entry, "closed")
      if (state.closed || !spaces.has(entry.tenantID)) return
      if (reconnectDelayMs === false || reconnectDelayMs <= 0) return
      clearReconnectTimer(entry)
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = undefined
        if (state.closed || !spaces.has(entry.tenantID)) return
        connectEntry(entry)
      }, reconnectDelayMs)
    })

    socket.addEventListener("error", () => {
      // Close handler manages state transitions and reconnect scheduling.
    })
  }

  function teardownEntry(entry: SpaceEntry): void {
    entry.generation += 1
    clearReconnectTimer(entry)
    entry.pendingFrames = []
    const socket = entry.socket
    entry.socket = undefined
    setStatus(entry, "closed")
    spaces.delete(entry.tenantID)
    if (socket) {
      socket.close(1000, "Space closed")
    }
  }

  function evictIdleSpaces(): void {
    if (mode !== "active-and-voice") return
    Array.from(spaces.values()).forEach((entry) => {
      const isActive = entry.tenantID === state.activeTenantID
      const isVoice = state.voiceCall?.tenantID === entry.tenantID
      if (!isActive && !isVoice) {
        teardownEntry(entry)
      }
    })
  }

  return {
    /** Opens (or reuses) a persistent social socket for `tenantID`. */
    ensureSpace: (tenantID: Tenant.ID): SpaceState => {
      const entry = getOrCreateEntry(tenantID)
      connectEntry(entry)
      return snapshot(entry)
    },

    /**
     * Switches the active space to `tenantID` without tearing down any socket that holds an
     * active voice call (and in `"all-spaces"` mode, keeps all opened space sockets alive).
     */
    switchSpace: (tenantID: Tenant.ID): SpaceState => {
      state.activeTenantID = tenantID
      const entry = getOrCreateEntry(tenantID)
      connectEntry(entry)
      evictIdleSpaces()
      return snapshot(entry)
    },

    /**
     * Closes a space's socket. Refuses to close the active voice-call space unless `force: true`.
     */
    leaveSpace: (tenantID: Tenant.ID, leaveOptions?: { readonly force?: boolean }): boolean => {
      const entry = spaces.get(tenantID)
      if (!entry) return false
      if (state.voiceCall?.tenantID === tenantID && !leaveOptions?.force) return false
      if (state.voiceCall?.tenantID === tenantID) {
        state.voiceCall = undefined
      }
      if (state.activeTenantID === tenantID) {
        state.activeTenantID = undefined
      }
      teardownEntry(entry)
      return true
    },

    /** Seeds or reconciles initial channels for a space idempotently by channel ID. */
    seedChannels: (tenantID: Tenant.ID, channels: ReadonlyArray<Channel.Info>): void => {
      const entry = getOrCreateEntry(tenantID)
      channels.forEach((channel) => upsertChannel(entry.channels, channel))
    },

    /** Joins a voice channel in `tenantID`, leaving any previous voice call in another space first. */
    joinVoice: (tenantID: Tenant.ID, channelID: Channel.ID): void => {
      const previous = state.voiceCall
      if (previous && previous.tenantID !== tenantID) {
        const previousEntry = spaces.get(previous.tenantID)
        if (previousEntry) {
          sendRaw(previousEntry, BwfClient.encodeSocialCommand({ type: "voice.leave" }))
        }
      }
      state.voiceCall = { tenantID, channelID }
      const entry = getOrCreateEntry(tenantID)
      connectEntry(entry)
      sendRaw(entry, BwfClient.encodeSocialCommand({ type: "voice.join", channelID }))
      evictIdleSpaces()
    },

    /** Leaves the current voice call and evicts its space socket if idle in `"active-and-voice"` mode. */
    leaveVoice: (): void => {
      const current = state.voiceCall
      if (!current) return
      state.voiceCall = undefined
      const entry = spaces.get(current.tenantID)
      if (entry) {
        sendRaw(entry, BwfClient.encodeSocialCommand({ type: "voice.leave" }))
      }
      evictIdleSpaces()
    },

    /** Sends a typed social command on `tenantID`'s persistent socket (opening it if needed). */
    sendCommand: (tenantID: Tenant.ID, command: BwfClient.SocialCommand): void => {
      const entry = getOrCreateEntry(tenantID)
      connectEntry(entry)
      sendRaw(entry, BwfClient.encodeSocialCommand(command))
    },

    getSpaceState: (tenantID: Tenant.ID): SpaceState | undefined => {
      const entry = spaces.get(tenantID)
      return entry ? snapshot(entry) : undefined
    },

    getVoiceRoster: (tenantID: Tenant.ID, channelID: Channel.ID): ReadonlyArray<User.Author> =>
      spaces.get(tenantID)?.voiceRosters.get(channelID) ?? [],

    getActiveTenantID: (): Tenant.ID | undefined => state.activeTenantID,

    getVoiceCall: (): VoiceCall | undefined => state.voiceCall,

    openTenantIDs: (): ReadonlyArray<Tenant.ID> =>
      Array.from(spaces.values())
        .filter((entry) => entry.status === "open" || entry.status === "connecting")
        .map((entry) => entry.tenantID),

    close: (): void => {
      state.closed = true
      state.activeTenantID = undefined
      state.voiceCall = undefined
      Array.from(spaces.values()).forEach(teardownEntry)
    },
  }
}
