import { createServer } from "node:net"
import type { Server, Socket } from "node:net"

export interface EgressBridgeSocket {
  readonly readyState: number
  send(data: string): void
  close?(code?: number, reason?: string): void
}

interface ProxyClientConn {
  readonly id: string
  readonly socket: Socket
  readonly isConnect: boolean
  opened: boolean
  closed: boolean
  pendingClientChunks: Array<Uint8Array>
}

interface BridgeInboundFrame {
  readonly type?: unknown
  readonly id?: unknown
  readonly data?: unknown
  readonly error?: unknown
}

const WS_OPEN = 1
const MAX_HEADER_BYTES = 16 * 1024
const MAX_TCP_CHUNK_BYTES = 32 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function encodeBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b
  if (b.byteLength === 0) return a
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(a, 0)
  out.set(b, a.byteLength)
  return out
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.byteLength; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i
    }
  }
  return -1
}

function parseConnectAuthority(authority: string): { readonly host: string; readonly port: number } | undefined {
  const trimmed = authority.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]")
    if (end <= 1) return undefined
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    const port = rest.startsWith(":") ? Number.parseInt(rest.slice(1), 10) : 443
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return { host, port }
  }
  const colon = trimmed.lastIndexOf(":")
  if (colon <= 0) return { host: trimmed, port: 443 }
  const host = trimmed.slice(0, colon)
  const port = Number.parseInt(trimmed.slice(colon + 1), 10)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port }
}

function rewriteHttpProxyRequest(
  headText: string,
): { readonly host: string; readonly port: number; readonly rewrittenHead: Uint8Array } | undefined {
  const lines = headText.split("\r\n")
  const first = lines[0] ?? ""
  const parts = first.split(" ")
  if (parts.length < 3) return undefined
  const method = parts[0]
  const rawTarget = parts[1]
  const version = parts[2]
  if (!rawTarget.startsWith("http://")) return undefined
  let parsed: URL
  try {
    parsed = new URL(rawTarget)
  } catch {
    return undefined
  }
  const host = parsed.hostname
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const targetPath = `${parsed.pathname || "/"}${parsed.search}`
  const outLines = [`${method} ${targetPath} ${version}`]
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.toLowerCase().startsWith("proxy-connection:")) continue
    outLines.push(line)
  }
  return { host, port, rewrittenHead: encoder.encode(`${outLines.join("\r\n")}\r\n\r\n`) }
}

/**
 * Loopback HTTP/HTTPS `CONNECT` proxy running inside the CLI container.
 *
 * Multiplexes outbound TCP connections from spawned CLIs (`agy`, `claude`, `codex`)
 * over the `AgentCliRunnerDO` egress WebSocket bridge to a user's laptop tunnel.
 */
export class ContainerEgressProxy {
  private readonly server: Server
  private readonly conns = new Map<string, ProxyClientConn>()
  private bridge: EgressBridgeSocket | undefined
  private port = 0

  constructor() {
    this.server = createServer((socket) => {
      this.handleClientSocket(socket)
    })
    this.server.on("error", (error) => {
      console.error("bwf-agent-cli-runner egress proxy server error:", error)
    })
  }

  listen(port = 0): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        this.server.off("error", onError)
        const addr = this.server.address()
        this.port = addr && typeof addr === "object" ? addr.port : port
        resolve(this.port)
      }
      this.server.once("error", onError)
      this.server.once("listening", onListening)
      this.server.listen(port, "127.0.0.1")
    })
  }

  proxyUrl(): string | undefined {
    if (this.port <= 0 || !this.bridge || this.bridge.readyState !== WS_OPEN) return undefined
    return `http://127.0.0.1:${this.port}`
  }

  attachBridge(ws: EgressBridgeSocket): void {
    const previous = this.bridge
    this.bridge = ws
    if (previous && previous !== ws) {
      this.closeAllConns()
      try {
        previous.close?.(1000, "Replaced by newer egress bridge")
      } catch {
        // Previous bridge already closed.
      }
    }
  }

  detachBridge(ws: EgressBridgeSocket): void {
    if (this.bridge !== ws) return
    this.bridge = undefined
    this.closeAllConns()
  }

  handleBridgeMessage(ws: EgressBridgeSocket, raw: string): void {
    if (this.bridge !== ws) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof parsed !== "object" || parsed === null) return
    const frame = parsed as BridgeInboundFrame
    if (frame.type === "ping") {
      this.sendBridge(ws, '{"type":"pong"}')
      return
    }
    if (typeof frame.id !== "string") return
    const conn = this.conns.get(frame.id)
    if (!conn || conn.closed) return

    if (frame.type === "tcp_opened") {
      if (conn.opened) return
      conn.opened = true
      if (conn.isConnect) {
        conn.socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      }
      for (const chunk of conn.pendingClientChunks) {
        this.forwardClientChunk(conn.id, chunk)
      }
      conn.pendingClientChunks = []
      return
    }

    if (frame.type === "tcp_data" && typeof frame.data === "string") {
      if (conn.socket.destroyed) return
      conn.socket.write(decodeBase64(frame.data))
      return
    }

    if (frame.type === "tcp_close") {
      conn.closed = true
      this.conns.delete(conn.id)
      if (!conn.opened && !conn.socket.destroyed) {
        conn.socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return
      }
      conn.socket.end()
    }
  }

  close(): void {
    this.closeAllConns()
    this.bridge = undefined
    this.server.close()
  }

  private handleClientSocket(socket: Socket): void {
    let headerBuf: Uint8Array = new Uint8Array(0)
    let conn: ProxyClientConn | undefined

    const onData = (rawChunk: Uint8Array | string) => {
      const chunk = typeof rawChunk === "string" ? encoder.encode(rawChunk) : new Uint8Array(rawChunk)
      if (conn) {
        if (conn.closed) return
        if (!conn.opened) {
          conn.pendingClientChunks.push(chunk)
          return
        }
        this.forwardClientChunk(conn.id, chunk)
        return
      }

      headerBuf = concatBytes(headerBuf, chunk)
      const headerEndIdx = findHeaderEnd(headerBuf)
      if (headerEndIdx === -1) {
        if (headerBuf.byteLength > MAX_HEADER_BYTES) {
          socket.end("HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        }
        return
      }

      const bridge = this.bridge
      if (!bridge || bridge.readyState !== WS_OPEN) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return
      }

      const headText = decoder.decode(headerBuf.subarray(0, headerEndIdx))
      const leftover = headerBuf.subarray(headerEndIdx + 4)
      headerBuf = new Uint8Array(0)

      const firstLine = headText.split("\r\n", 1)[0] ?? ""
      const parts = firstLine.split(" ")
      const method = (parts[0] ?? "").toUpperCase()

      let targetHost: string
      let targetPort: number
      let isConnect = false
      const pendingClientChunks: Array<Uint8Array> = []

      if (method === "CONNECT") {
        const parsed = parseConnectAuthority(parts[1] ?? "")
        if (!parsed) {
          socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
          return
        }
        targetHost = parsed.host
        targetPort = parsed.port
        isConnect = true
        if (leftover.byteLength > 0) pendingClientChunks.push(leftover)
      } else {
        const rewritten = rewriteHttpProxyRequest(headText)
        if (!rewritten) {
          socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
          return
        }
        targetHost = rewritten.host
        targetPort = rewritten.port
        pendingClientChunks.push(rewritten.rewrittenHead)
        if (leftover.byteLength > 0) pendingClientChunks.push(leftover)
      }

      const id = crypto.randomUUID()
      conn = {
        id,
        socket,
        isConnect,
        opened: false,
        closed: false,
        pendingClientChunks,
      }
      this.conns.set(id, conn)
      const ok = this.sendBridge(bridge, JSON.stringify({ type: "tcp_open", id, host: targetHost, port: targetPort }))
      if (!ok) {
        conn.closed = true
        this.conns.delete(id)
        socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      }
    }

    const onEnd = () => {
      if (!conn || conn.closed) return
      conn.closed = true
      this.conns.delete(conn.id)
      if (this.bridge) {
        this.sendBridge(this.bridge, JSON.stringify({ type: "tcp_close", id: conn.id }))
      }
    }

    socket.on("data", onData)
    socket.on("close", onEnd)
    socket.on("error", onEnd)
  }

  private forwardClientChunk(id: string, bytes: Uint8Array): void {
    const bridge = this.bridge
    if (!bridge || bridge.readyState !== WS_OPEN) return
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_TCP_CHUNK_BYTES) {
      const slice = bytes.subarray(offset, Math.min(offset + MAX_TCP_CHUNK_BYTES, bytes.byteLength))
      if (!this.sendBridge(bridge, JSON.stringify({ type: "tcp_data", id, data: encodeBase64(slice) }))) {
        return
      }
    }
  }

  private sendBridge(ws: EgressBridgeSocket, payload: string): boolean {
    if (ws.readyState !== WS_OPEN) return false
    try {
      ws.send(payload)
      return true
    } catch {
      return false
    }
  }

  private closeAllConns(): void {
    for (const [id, conn] of this.conns) {
      conn.closed = true
      this.conns.delete(id)
      if (!conn.socket.destroyed) {
        conn.socket.destroy()
      }
    }
  }
}
