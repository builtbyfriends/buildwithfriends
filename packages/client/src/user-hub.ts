export * as UserHubClient from "./user-hub.js"

import type { Attention } from "@bwf/schema/attention"
import { Hub } from "@bwf/schema/hub"
import { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"
import { BwfClient } from "./client.js"
import type { WebSocketLike } from "./space-sockets.js"

const WS_OPEN = 1
const PING_FRAME = '{"type":"ping"}'

const decodeServerFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Hub.ServerFrame))
const encodeClientFrame = Schema.encodeSync(Schema.fromJsonString(Hub.ClientFrame))

export interface HubState {
  readonly epoch: string | undefined
  readonly seq: number
  readonly tenants: ReadonlyMap<Tenant.ID, Tenant.Summary>
  readonly invites: ReadonlyMap<Tenant.InviteID, Tenant.PendingInvite>
  readonly attention: ReadonlyMap<string, Attention.Item>
  readonly live: boolean
}

export interface Options {
  readonly baseURL: string
  readonly token: string
  readonly fetch?: typeof globalThis.fetch
  readonly createWebSocket?: (url: string, context: { readonly token: string }) => WebSocketLike
  /** Interval for sending `{"type":"ping"}` heartbeats. Set `false` or `0` to disable periodic pings. */
  readonly heartbeatIntervalMs?: number | false
  /** If set, closes and reconnects the socket when a `pong` does not arrive within this timeout. */
  readonly pongTimeoutMs?: number | false
  /** Delay before reconnecting after an unexpected close. Set `false` or `0` to disable auto-reconnect. */
  readonly reconnectDelayMs?: number | false
  readonly onStateChange?: (state: HubState) => void
  readonly onEvent?: (event: Hub.Event) => void
  readonly onPong?: (at: number) => void
  readonly onError?: (error: unknown) => void
}

export function emptyState(): HubState {
  return {
    epoch: undefined,
    seq: 0,
    tenants: new Map(),
    invites: new Map(),
    attention: new Map(),
    live: false,
  }
}

/**
 * Replaces the client's hub snapshot with a freshly fetched `GET /u/state` payload.
 * Keying tenants by `id`, invites by `id`, and attention items by `id` ensures duplicates are impossible.
 */
export function applySnapshot(snapshot: Hub.State): HubState {
  const tenants = new Map<Tenant.ID, Tenant.Summary>()
  snapshot.tenants.forEach((tenant) => {
    tenants.set(tenant.id, tenant)
  })
  const invites = new Map<Tenant.InviteID, Tenant.PendingInvite>()
  snapshot.invites.forEach((invite) => {
    invites.set(invite.id, invite)
  })
  const attention = new Map<string, Attention.Item>()
  snapshot.attention.forEach((item) => {
    attention.set(item.id, item)
  })
  return {
    epoch: snapshot.epoch,
    seq: snapshot.seq,
    tenants,
    invites,
    attention,
    live: false,
  }
}

function wipeAttentionForSpace(attention: Map<string, Attention.Item>, spaceID: string): void {
  for (const [id, item] of attention) {
    if (item.space_id === spaceID) {
      attention.delete(id)
    }
  }
}

function applyPayload(
  tenants: Map<Tenant.ID, Tenant.Summary>,
  invites: Map<Tenant.InviteID, Tenant.PendingInvite>,
  attention: Map<string, Attention.Item>,
  payload: Hub.Payload,
): void {
  if (payload.type === "tenant.joined") {
    tenants.set(payload.tenant.id, payload.tenant)
    return
  }
  if (payload.type === "tenant.left") {
    tenants.delete(payload.tenantID)
    wipeAttentionForSpace(attention, payload.tenantID)
    return
  }
  if (payload.type === "tenant.updated") {
    const existing = tenants.get(payload.tenant.id)
    if (!existing) return
    tenants.set(
      payload.tenant.id,
      new Tenant.Summary({
        id: payload.tenant.id,
        slug: payload.tenant.slug,
        name: payload.tenant.name,
        plan: payload.tenant.plan,
        role: existing.role,
        landingChannelID: existing.landingChannelID,
        invitesPausedUntil: payload.tenant.invitesPausedUntil,
        createdAt: payload.tenant.createdAt,
        updatedAt: payload.tenant.updatedAt,
      }),
    )
    return
  }
  if (payload.type === "tenant.role_changed") {
    const existing = tenants.get(payload.tenantID)
    if (!existing) return
    tenants.set(
      payload.tenantID,
      new Tenant.Summary({
        id: existing.id,
        slug: existing.slug,
        name: existing.name,
        plan: existing.plan,
        role: payload.role,
        landingChannelID: existing.landingChannelID,
        invitesPausedUntil: existing.invitesPausedUntil,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      }),
    )
    return
  }
  if (payload.type === "invite.received") {
    invites.set(payload.invite.id, payload.invite)
    return
  }
  if (payload.type === "invite.accepted") {
    invites.delete(payload.inviteID)
    return
  }
  if (payload.type === "invite.cancelled") {
    invites.delete(payload.inviteID)
    return
  }
  if (payload.type === "attention.upserted") {
    attention.set(payload.item.id, payload.item)
    return
  }
  if (payload.type === "attention.removed") {
    attention.delete(payload.id)
    return
  }
  if (payload.type === "attention.space_wiped") {
    wipeAttentionForSpace(attention, payload.space_id)
  }
}

/**
 * Applies a single `Hub.Event` idempotently onto `state`.
 * Re-applying events already reflected in `/u/state` or replayed after reconnect never duplicates
 * tenants, invites, or attention items and always converges to the same state.
 */
export function applyEvent(state: HubState, event: Hub.Event): HubState {
  const tenants = new Map(state.tenants)
  const invites = new Map(state.invites)
  const attention = new Map(state.attention)
  applyPayload(tenants, invites, attention, event.payload)

  return {
    epoch: state.epoch,
    seq: Math.max(state.seq, event.seq),
    tenants,
    invites,
    attention,
    live: state.live,
  }
}

function appendAuthToken(rawURL: string, token: string): string {
  const parsed = new URL(rawURL)
  if (!parsed.searchParams.has("auth_token")) {
    parsed.searchParams.set("auth_token", token)
  }
  return parsed.toString()
}

export function create(options: Options) {
  const client = BwfClient.create({
    baseURL: options.baseURL,
    token: options.token,
    fetch: options.fetch,
  })
  const heartbeatIntervalMs = options.heartbeatIntervalMs === undefined ? 30_000 : options.heartbeatIntervalMs
  const pongTimeoutMs = options.pongTimeoutMs === undefined ? 10_000 : options.pongTimeoutMs
  const reconnectDelayMs = options.reconnectDelayMs === undefined ? 1000 : options.reconnectDelayMs

  const runtime = {
    state: emptyState(),
    socket: undefined as WebSocketLike | undefined,
    generation: 0,
    closed: false,
    heartbeatTimer: undefined as ReturnType<typeof setInterval> | undefined,
    pongTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    reconnectTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    lastPongAt: undefined as number | undefined,
    snapshotLoads: 0,
  }

  function publishState(next: HubState): void {
    runtime.state = next
    options.onStateChange?.(next)
  }

  function clearHeartbeatTimers(): void {
    if (runtime.heartbeatTimer !== undefined) {
      clearInterval(runtime.heartbeatTimer)
      runtime.heartbeatTimer = undefined
    }
    if (runtime.pongTimer !== undefined) {
      clearTimeout(runtime.pongTimer)
      runtime.pongTimer = undefined
    }
  }

  function clearReconnectTimer(): void {
    if (runtime.reconnectTimer === undefined) return
    clearTimeout(runtime.reconnectTimer)
    runtime.reconnectTimer = undefined
  }

  function sendPingFor(socket: WebSocketLike, generation: number): boolean {
    if (runtime.closed || runtime.generation !== generation) return false
    if (socket.readyState !== WS_OPEN) return false
    // Exact wire string matches UserHubDO's hibernatable WebSocketRequestResponsePair auto-response.
    socket.send(PING_FRAME)
    if (pongTimeoutMs !== false && pongTimeoutMs > 0) {
      if (runtime.pongTimer !== undefined) clearTimeout(runtime.pongTimer)
      runtime.pongTimer = setTimeout(() => {
        runtime.pongTimer = undefined
        if (runtime.closed || runtime.generation !== generation) return
        socket.close(4000, "Heartbeat timeout")
      }, pongTimeoutMs)
    }
    return true
  }

  function startHeartbeat(socket: WebSocketLike, generation: number): void {
    clearHeartbeatTimers()
    if (heartbeatIntervalMs === false || heartbeatIntervalMs <= 0) return
    runtime.heartbeatTimer = setInterval(() => {
      sendPingFor(socket, generation)
    }, heartbeatIntervalMs)
  }

  async function syncSnapshotAndResume(socket: WebSocketLike, generation: number): Promise<void> {
    const snapshot = await client.getUserState().catch((error: unknown) => {
      options.onError?.(error)
      return undefined
    })
    if (runtime.closed || runtime.generation !== generation) return
    if (!snapshot) {
      socket.close(4001, "Failed to load /u/state")
      return
    }
    runtime.snapshotLoads += 1
    publishState(applySnapshot(snapshot))
    if (socket.readyState !== WS_OPEN) return
    socket.send(encodeClientFrame({ type: "resume", epoch: snapshot.epoch, after: snapshot.seq }))
  }

  function connect(): void {
    runtime.closed = false
    clearReconnectTimer()
    clearHeartbeatTimers()

    const previousSocket = runtime.socket
    runtime.generation += 1
    const generation = runtime.generation
    runtime.socket = undefined
    if (previousSocket) {
      previousSocket.close(1000, "Reconnecting")
    }

    const rawURL = client.userHubWebSocketURL()
    const socket: WebSocketLike = options.createWebSocket
      ? options.createWebSocket(rawURL, { token: options.token })
      : new WebSocket(appendAuthToken(rawURL, options.token))
    runtime.socket = socket

    socket.addEventListener("open", () => {
      if (runtime.closed || runtime.generation !== generation) return
      startHeartbeat(socket, generation)
      // Always load GET /u/state on every open/reconnect before sending resume so missed
      // events or state resets while disconnected are reconciled before applying deltas.
      void syncSnapshotAndResume(socket, generation)
    })

    socket.addEventListener("message", (event) => {
      if (runtime.closed || runtime.generation !== generation) return
      if (typeof event.data !== "string") return
      const frame = decodeServerFrame(event.data)
      if (Option.isNone(frame)) return
      const msg = frame.value

      if (msg.type === "pong") {
        if (runtime.pongTimer !== undefined) {
          clearTimeout(runtime.pongTimer)
          runtime.pongTimer = undefined
        }
        const now = Date.now()
        runtime.lastPongAt = now
        options.onPong?.(now)
        return
      }

      if (msg.type === "hello") {
        return
      }

      if (msg.type === "resync") {
        publishState({ ...runtime.state, live: false })
        void syncSnapshotAndResume(socket, generation)
        return
      }

      if (msg.type === "events") {
        const updated = msg.events.reduce((acc, hubEvent) => {
          const next = applyEvent(acc, hubEvent)
          options.onEvent?.(hubEvent)
          return next
        }, runtime.state)
        publishState(updated)
        return
      }

      if (msg.type === "live") {
        publishState({
          ...runtime.state,
          seq: Math.max(runtime.state.seq, msg.head),
          live: true,
        })
      }
    })

    socket.addEventListener("close", () => {
      if (runtime.generation !== generation) return
      clearHeartbeatTimers()
      runtime.socket = undefined
      if (runtime.state.live) {
        publishState({ ...runtime.state, live: false })
      }
      if (runtime.closed) return
      if (reconnectDelayMs === false || reconnectDelayMs <= 0) return
      clearReconnectTimer()
      runtime.reconnectTimer = setTimeout(() => {
        runtime.reconnectTimer = undefined
        if (runtime.closed) return
        connect()
      }, reconnectDelayMs)
    })

    socket.addEventListener("error", (error) => {
      options.onError?.(error)
    })
  }

  return {
    connect,

    sendPing: (): boolean => {
      if (!runtime.socket) return false
      return sendPingFor(runtime.socket, runtime.generation)
    },

    getState: (): HubState => runtime.state,

    isLive: (): boolean => runtime.state.live,

    getLastPongAt: (): number | undefined => runtime.lastPongAt,

    getSnapshotLoadCount: (): number => runtime.snapshotLoads,

    close: (): void => {
      runtime.closed = true
      runtime.generation += 1
      clearHeartbeatTimers()
      clearReconnectTimer()
      const socket = runtime.socket
      runtime.socket = undefined
      if (runtime.state.live) {
        publishState({ ...runtime.state, live: false })
      }
      if (socket) {
        socket.close(1000, "Client closed")
      }
    },
  }
}
