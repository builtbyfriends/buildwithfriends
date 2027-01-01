import type { CliProfileStatus, TunnelOwner } from "./handler.js"
import type { CliProfileID } from "./profiles.js"

export interface TunnelSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message" | "close" | "error", listener: (event: unknown) => void): void
  accept?(): void
}

export interface TunnelFetchInit {
  readonly method: string
  readonly body?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Preferred space member whose desktop tunnel should handle this request first. */
  readonly userID?: string
  /** When true, only route to the requesting user's own connected desktop tunnel (never fall back to another user's laptop). */
  readonly strictUser?: boolean
  /** Target CLI profile so peers that don't have it installed can be skipped. */
  readonly profile?: CliProfileID
  readonly traceparent?: string
  readonly baggage?: string
}

interface TunnelPeer {
  readonly id: string
  readonly userID: string
  readonly owner?: string
  readonly socket: TunnelSocket
  profiles: ReadonlyArray<CliProfileStatus>
  cliExec: boolean
  egress: boolean
}

interface EgressStreamRoute {
  readonly peer: TunnelPeer
  readonly bridgeSocket: TunnelSocket
}

interface PendingTunnelRequest {
  readonly socket: TunnelSocket
  readonly resolve: (response: Response) => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
  resolved: boolean
  streamController?: ReadableStreamDefaultController<Uint8Array>
}

interface TunnelInboundFrame {
  readonly type?: unknown
  readonly id?: unknown
  readonly status?: unknown
  readonly contentType?: unknown
  readonly body?: unknown
  readonly chunk?: unknown
  readonly message?: unknown
  readonly profiles?: unknown
  readonly egress?: unknown
  readonly cliExec?: unknown
  readonly host?: unknown
  readonly port?: unknown
  readonly data?: unknown
  readonly error?: unknown
}

const WS_OPEN = 1
const DEFAULT_HEADER_TIMEOUT_MS = 30_000
const encoder = new TextEncoder()

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]"
}

function extractMessageText(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined
  const data = (event as { readonly data?: unknown }).data
  if (typeof data === "string") return data
  if (isArrayBuffer(data)) return new TextDecoder().decode(data)
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data)
  return undefined
}

function parseInboundFrame(raw: string): TunnelInboundFrame | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return undefined
    return parsed
  } catch {
    return undefined
  }
}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function parseProfileStatuses(raw: unknown): ReadonlyArray<CliProfileStatus> {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item): ReadonlyArray<CliProfileStatus> => {
    if (!isJsonObject(item)) return []
    const id = item.id
    if (id !== "claude" && id !== "codex" && id !== "agy") return []
    return [
      {
        id,
        label: typeof item.label === "string" ? item.label : id,
        installed: item.installed === true,
        authenticated: item.authenticated === true,
      },
    ]
  })
}

function peerProfileScore(peer: TunnelPeer, profile?: CliProfileID): number {
  if (!profile || peer.profiles.length === 0) return 2
  const found = peer.profiles.find((entry) => entry.id === profile)
  if (!found) return 2
  if (found.installed && found.authenticated) return 3
  if (found.installed) return 1
  return 0
}

/**
 * Multi-user multiplexed JSON-over-WebSocket reverse tunnel pool connecting space members'
 * installed BWF desktop apps to `AgentCliRunnerDO`.
 *
 * Each connected member keeps their own tunnel keyed by `userID` so multiple people in a
 * build channel stay connected simultaneously without kicking each other off. Requests
 * prefer the active user's tunnel first and fall back to other connected members who have
 * the requested CLI installed and signed in.
 */
export class CliTunnel {
  private readonly peers = new Map<string, TunnelPeer>()
  private readonly pending = new Map<string, PendingTunnelRequest>()
  private readonly egressStreams = new Map<string, EgressStreamRoute>()
  private egressBridge: TunnelSocket | undefined
  private readonly onEgressReady?: () => void

  constructor(options?: { readonly onEgressReady?: () => void }) {
    this.onEgressReady = options?.onEgressReady
  }

  isConnected(userID?: string): boolean {
    const key = userID?.trim()
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState !== WS_OPEN) continue
      if (!key || peer.userID === key) return true
    }
    return false
  }

  hasCliExec(userID?: string): boolean {
    const key = userID?.trim()
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState !== WS_OPEN || !peer.cliExec) continue
      if (!key || peer.userID === key) return true
    }
    return false
  }

  hasEgress(userID?: string): boolean {
    const key = userID?.trim()
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState !== WS_OPEN || !peer.egress) continue
      if (!key || peer.userID === key) return true
    }
    return false
  }

  hasActiveEgressBridge(): boolean {
    return this.egressBridge !== undefined && this.egressBridge.readyState === WS_OPEN
  }

  connectedUsers(): ReadonlyArray<string> {
    const out = new Set<string>()
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState === WS_OPEN) out.add(peer.userID)
    }
    return Array.from(out)
  }

  attach(socket: TunnelSocket, owner?: string | TunnelOwner): void {
    const resolved: TunnelOwner = typeof owner === "string" ? { userID: owner } : (owner ?? {})
    const userID = resolved.userID?.trim() || "default"
    const id = crypto.randomUUID()
    const peer: TunnelPeer = {
      id,
      userID,
      owner: resolved.name?.trim() || undefined,
      socket,
      profiles: [],
      cliExec: true,
      egress: false,
    }
    this.peers.set(id, peer)
    socket.accept?.()

    socket.addEventListener("message", (event) => {
      const raw = extractMessageText(event)
      if (!raw) return
      const frame = parseInboundFrame(raw)
      if (!frame || typeof frame.type !== "string") return
      this.handleFrame(peer, frame)
    })

    const onDisconnect = () => {
      this.peers.delete(id)
      this.failSocketRequests(socket, "Desktop CLI tunnel disconnected.")
      this.closePeerEgressStreams(peer, "Desktop egress tunnel disconnected.")
    }

    socket.addEventListener("close", onDisconnect)
    socket.addEventListener("error", onDisconnect)
  }

  attachEgressBridge(bridgeSocket: TunnelSocket, preferredUserID?: string): void {
    const previous = this.egressBridge
    this.egressBridge = bridgeSocket
    bridgeSocket.accept?.()

    if (previous && previous !== bridgeSocket) {
      this.closeBridgeEgressStreams(previous)
      try {
        previous.close(1000, "Replaced by newer egress bridge")
      } catch {
        // Previous bridge already closed.
      }
    }

    bridgeSocket.addEventListener("message", (event) => {
      const raw = extractMessageText(event)
      if (!raw) return
      const frame = parseInboundFrame(raw)
      if (!frame || typeof frame.type !== "string") return
      this.handleEgressBridgeFrame(bridgeSocket, frame, preferredUserID)
    })

    const onClose = () => {
      if (this.egressBridge === bridgeSocket) {
        this.egressBridge = undefined
      }
      this.closeBridgeEgressStreams(bridgeSocket)
    }

    bridgeSocket.addEventListener("close", onClose)
    bridgeSocket.addEventListener("error", onClose)
  }

  private selectEgressPeer(preferredUserID?: string): TunnelPeer | undefined {
    const preferredKey = preferredUserID?.trim()
    let fallback: TunnelPeer | undefined
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState !== WS_OPEN || !peer.egress) continue
      if (preferredKey && peer.userID === preferredKey) return peer
      if (!fallback) fallback = peer
    }
    return fallback
  }

  private handleEgressBridgeFrame(
    bridgeSocket: TunnelSocket,
    frame: TunnelInboundFrame,
    preferredUserID?: string,
  ): void {
    if (frame.type === "ping") {
      if (bridgeSocket.readyState === WS_OPEN) {
        try {
          bridgeSocket.send('{"type":"pong"}')
        } catch {
          // Ignore send failures on closing socket.
        }
      }
      return
    }
    if (frame.type === "pong" || typeof frame.id !== "string" || frame.id.length === 0) return

    if (frame.type === "tcp_open") {
      const host = typeof frame.host === "string" ? frame.host.trim() : ""
      const port = typeof frame.port === "number" ? frame.port : 0
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        this.sendJsonQuiet(bridgeSocket, { type: "tcp_close", id: frame.id, error: "Invalid egress target." })
        return
      }
      const peer = this.selectEgressPeer(preferredUserID)
      if (!peer) {
        this.sendJsonQuiet(bridgeSocket, {
          type: "tcp_close",
          id: frame.id,
          error: "No laptop egress tunnel connected.",
        })
        return
      }
      this.egressStreams.set(frame.id, { peer, bridgeSocket })
      if (!this.sendJsonQuiet(peer.socket, { type: "tcp_open", id: frame.id, host, port })) {
        this.egressStreams.delete(frame.id)
        this.sendJsonQuiet(bridgeSocket, { type: "tcp_close", id: frame.id, error: "Desktop egress tunnel closed." })
      }
      return
    }

    const route = this.egressStreams.get(frame.id)
    if (!route || route.bridgeSocket !== bridgeSocket) return

    if (frame.type === "tcp_data" && typeof frame.data === "string") {
      if (!this.sendJsonQuiet(route.peer.socket, { type: "tcp_data", id: frame.id, data: frame.data })) {
        this.egressStreams.delete(frame.id)
        this.sendJsonQuiet(bridgeSocket, { type: "tcp_close", id: frame.id, error: "Desktop egress tunnel closed." })
      }
      return
    }

    if (frame.type === "tcp_close") {
      this.egressStreams.delete(frame.id)
      this.sendJsonQuiet(route.peer.socket, { type: "tcp_close", id: frame.id })
    }
  }

  private closePeerEgressStreams(peer: TunnelPeer, reason: string): void {
    for (const [id, route] of this.egressStreams) {
      if (route.peer !== peer) continue
      this.egressStreams.delete(id)
      this.sendJsonQuiet(route.bridgeSocket, { type: "tcp_close", id, error: reason })
    }
  }

  private closeBridgeEgressStreams(bridgeSocket: TunnelSocket): void {
    for (const [id, route] of this.egressStreams) {
      if (route.bridgeSocket !== bridgeSocket) continue
      this.egressStreams.delete(id)
      this.sendJsonQuiet(route.peer.socket, { type: "tcp_close", id })
    }
  }

  private sendJsonQuiet(socket: TunnelSocket, payload: JsonObject): boolean {
    if (socket.readyState !== WS_OPEN) return false
    try {
      socket.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  private selectPeers(
    preferredUserID?: string,
    profile?: CliProfileID,
    allowUninstalled = false,
    strictUser = false,
  ): ReadonlyArray<TunnelPeer> {
    const preferredKey = preferredUserID?.trim()
    const open: Array<TunnelPeer> = []
    for (const peer of this.peers.values()) {
      if (peer.socket.readyState !== WS_OPEN || !peer.cliExec) continue
      if (strictUser && preferredKey && peer.userID !== preferredKey) continue
      open.push(peer)
    }
    if (open.length === 0) return []

    const eligible = allowUninstalled ? open : open.filter((peer) => peerProfileScore(peer, profile) > 0)
    if (eligible.length === 0) return []

    return eligible.sort((a, b) => {
      const aPref = preferredKey && a.userID === preferredKey ? 1 : 0
      const bPref = preferredKey && b.userID === preferredKey ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      return peerProfileScore(b, profile) - peerProfileScore(a, profile)
    })
  }

  async fetch(path: string, init: TunnelFetchInit): Promise<Response> {
    if (init.signal?.aborted) {
      throw new Error("Request aborted.")
    }
    const isStream = path.endsWith("/stream")
    const candidates = this.selectPeers(init.userID, init.profile, !isStream, init.strictUser === true)
    if (candidates.length === 0) {
      throw new Error(
        init.strictUser && init.userID
          ? "Your BWF desktop app's local CLI proxy is not connected."
          : "Desktop CLI tunnel is not connected.",
      )
    }

    let lastError: Error | undefined
    let lastResponse: Response | undefined

    for (let i = 0; i < candidates.length; i++) {
      const peer = candidates[i]
      const hasMore = i + 1 < candidates.length
      try {
        const response = await this.fetchPeer(peer, path, init)
        if (response.status === 503 && hasMore) {
          await response.body?.cancel().catch(() => {})
          lastResponse = response
          continue
        }
        return response
      } catch (error) {
        if (init.signal?.aborted) throw error
        lastError = error instanceof Error ? error : new Error(String(error))
      }
    }

    if (lastResponse) return lastResponse
    throw lastError ?? new Error("Desktop CLI tunnel is not connected.")
  }

  /**
   * Queries `/status` across connected peers and merges profile availability so a build
   * channel sees a CLI as installed/authenticated if any connected member has it ready,
   * along with the owner providing it.
   */
  async mergedStatus(preferredUserID?: string): Promise<ReadonlyArray<CliProfileStatus> | undefined> {
    const candidates = this.selectPeers(preferredUserID, undefined, true)
    if (candidates.length === 0) return undefined

    const results = await Promise.all(
      candidates.map(async (peer) => {
        try {
          const res = await this.fetchPeer(peer, "/status", { method: "GET", timeoutMs: 5_000 })
          if (!res.ok) return undefined
          const data = await res.json<{ readonly profiles?: unknown }>()
          const parsed = parseProfileStatuses(data.profiles)
          if (parsed.length > 0) peer.profiles = parsed
          return { peer, profiles: parsed }
        } catch {
          return undefined
        }
      }),
    )

    const merged = new Map<CliProfileID, CliProfileStatus>()
    for (const entry of results) {
      if (!entry) continue
      const { peer, profiles } = entry
      for (const item of profiles) {
        const ready = item.installed && item.authenticated
        const existing = merged.get(item.id)
        if (!existing) {
          merged.set(item.id, {
            ...item,
            ...(ready && peer.owner ? { owner: peer.owner } : null),
          })
          continue
        }
        const keepExistingOwner = existing.installed && existing.authenticated && existing.owner
        const owner = keepExistingOwner ? existing.owner : ready ? peer.owner : existing.owner
        merged.set(item.id, {
          id: item.id,
          label: existing.label || item.label,
          installed: existing.installed || item.installed,
          authenticated: existing.authenticated || item.authenticated,
          ...(owner ? { owner } : null),
        })
      }
    }

    return merged.size > 0 ? Array.from(merged.values()) : undefined
  }

  private fetchPeer(peer: TunnelPeer, path: string, init: TunnelFetchInit): Promise<Response> {
    const socket = peer.socket
    if (socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error("Desktop CLI tunnel is not connected."))
    }
    if (init.signal?.aborted) {
      return Promise.reject(new Error("Request aborted."))
    }

    const id = crypto.randomUUID()
    const timeoutMs = init.timeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS

    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry || entry.resolved) return
        this.pending.delete(id)
        entry.cleanup()
        reject(new Error(`Desktop CLI tunnel timed out waiting for ${init.method} ${path}.`))
      }, timeoutMs)

      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        if (socket.readyState === WS_OPEN) {
          try {
            socket.send(JSON.stringify({ type: "abort", id }))
          } catch {
            // Socket closed.
          }
        }
        if (entry.streamController) {
          try {
            entry.streamController.close()
          } catch {
            // Stream already closed.
          }
          return
        }
        if (!entry.resolved) {
          entry.resolved = true
          reject(new Error("Request aborted."))
        }
      }

      const cleanup = () => {
        clearTimeout(timer)
        init.signal?.removeEventListener("abort", onAbort)
      }

      const entry: PendingTunnelRequest = {
        socket,
        resolve,
        reject,
        cleanup,
        resolved: false,
      }
      this.pending.set(id, entry)
      init.signal?.addEventListener("abort", onAbort, { once: true })

      try {
        socket.send(
          JSON.stringify({
            type: "req",
            id,
            method: init.method,
            path,
            ...(init.traceparent ? { traceparent: init.traceparent } : null),
            ...(init.baggage ? { baggage: init.baggage } : null),
            ...(init.body !== undefined ? { body: init.body } : null),
          }),
        )
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleFrame(peer: TunnelPeer, frame: TunnelInboundFrame): void {
    const socket = peer.socket
    if (frame.type === "ping") {
      if (socket.readyState === WS_OPEN) {
        try {
          socket.send('{"type":"pong"}')
        } catch {
          // Ignore send failures on closing socket.
        }
      }
      return
    }
    if (frame.type === "hello") {
      const profiles = parseProfileStatuses(frame.profiles)
      if (profiles.length > 0) peer.profiles = profiles
      if (frame.cliExec === false) peer.cliExec = false
      if (frame.egress === true) {
        peer.egress = true
        this.onEgressReady?.()
      }
      return
    }
    if (frame.type === "pong") return
    if (typeof frame.id !== "string") return

    if (frame.type === "tcp_opened" || frame.type === "tcp_data" || frame.type === "tcp_close") {
      const route = this.egressStreams.get(frame.id)
      if (!route || route.peer !== peer) return
      if (frame.type === "tcp_opened") {
        this.sendJsonQuiet(route.bridgeSocket, { type: "tcp_opened", id: frame.id })
        return
      }
      if (frame.type === "tcp_data" && typeof frame.data === "string") {
        this.sendJsonQuiet(route.bridgeSocket, { type: "tcp_data", id: frame.id, data: frame.data })
        return
      }
      if (frame.type === "tcp_close") {
        this.egressStreams.delete(frame.id)
        const error = typeof frame.error === "string" && frame.error.length > 0 ? frame.error : undefined
        this.sendJsonQuiet(route.bridgeSocket, {
          type: "tcp_close",
          id: frame.id,
          ...(error ? { error } : null),
        })
      }
      return
    }

    const entry = this.pending.get(frame.id)
    if (!entry || entry.socket !== socket) return

    if (frame.type === "res") {
      this.pending.delete(frame.id)
      entry.cleanup()
      if (entry.resolved) return
      entry.resolved = true
      const status = typeof frame.status === "number" ? frame.status : 200
      const contentType = typeof frame.contentType === "string" ? frame.contentType : "application/json"
      const body = typeof frame.body === "string" ? frame.body : ""
      entry.resolve(new Response(body, { status, headers: { "content-type": contentType } }))
      return
    }

    if (frame.type === "stream_start") {
      if (entry.resolved) return
      entry.resolved = true
      const status = typeof frame.status === "number" ? frame.status : 200
      const contentType = typeof frame.contentType === "string" ? frame.contentType : "text/event-stream"
      const reqID = frame.id
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          entry.streamController = controller
        },
        cancel: () => {
          this.pending.delete(reqID)
          entry.cleanup()
          if (socket.readyState === WS_OPEN) {
            try {
              socket.send(JSON.stringify({ type: "abort", id: reqID }))
            } catch {
              // Socket closed.
            }
          }
        },
      })
      entry.resolve(
        new Response(stream, {
          status,
          headers: { "content-type": contentType, "cache-control": "no-cache" },
        }),
      )
      return
    }

    if (frame.type === "stream_chunk") {
      if (!entry.streamController || typeof frame.chunk !== "string") return
      try {
        entry.streamController.enqueue(encoder.encode(frame.chunk))
      } catch {
        // Stream already closed by consumer.
      }
      return
    }

    if (frame.type === "stream_end") {
      this.pending.delete(frame.id)
      entry.cleanup()
      if (entry.streamController) {
        try {
          entry.streamController.close()
        } catch {
          // Stream already closed.
        }
      }
      return
    }

    if (frame.type === "stream_error") {
      this.pending.delete(frame.id)
      entry.cleanup()
      const message =
        typeof frame.message === "string" && frame.message.length > 0 ? frame.message : "Tunnel stream error."
      if (entry.streamController) {
        try {
          entry.streamController.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ message })}\n\n`))
          entry.streamController.close()
        } catch {
          // Stream already closed.
        }
        return
      }
      if (!entry.resolved) {
        entry.resolved = true
        entry.reject(new Error(message))
      }
    }
  }

  private failSocketRequests(socket: TunnelSocket, reason: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.socket !== socket) continue
      this.pending.delete(id)
      entry.cleanup()
      if (entry.streamController) {
        try {
          entry.streamController.enqueue(
            encoder.encode(`event: error\ndata: ${JSON.stringify({ message: reason })}\n\n`),
          )
          entry.streamController.close()
        } catch {
          // Stream already closed.
        }
        continue
      }
      if (!entry.resolved) {
        entry.resolved = true
        entry.reject(new Error(reason))
      }
    }
  }
}
