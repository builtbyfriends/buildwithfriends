function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]"
}

function toSendablePayload(data: unknown): string | ArrayBuffer | ArrayBufferView | undefined {
  if (typeof data === "string") return data
  if (ArrayBuffer.isView(data)) return data
  if (isArrayBuffer(data)) return data
  return undefined
}

function safeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code
  return 1000
}

/**
 * Bridges both ends of a container WebSocket, such as a preview's hot reload, inside the Durable Object so active
 * Vite/dev-server HMR connections keep the underlying Cloudflare Container awake, preserving
 * any negotiated `Sec-WebSocket-Protocol` subprotocol header required by browsers.
 */
export function bridgeWebSocket(
  upstream: WebSocket,
  options: { readonly protocol?: string | null; readonly onInput?: () => void } = {},
): Response {
  const pair = new WebSocketPair()
  const client = pair[0]
  const server = pair[1]
  // The runtime's default is Blob, which can't be sent on.
  server.binaryType = "arraybuffer"
  upstream.binaryType = "arraybuffer"
  server.accept()
  upstream.accept()

  server.addEventListener("message", (event) => {
    options.onInput?.()
    const payload = toSendablePayload(event.data)
    if (payload === undefined) return
    try {
      upstream.send(payload)
    } catch {
      // Upstream already closing.
    }
  })
  upstream.addEventListener("message", (event) => {
    const payload = toSendablePayload(event.data)
    if (payload === undefined) return
    try {
      server.send(payload)
    } catch {
      // Client already closing.
    }
  })
  server.addEventListener("close", (event) => {
    try {
      upstream.close(safeCloseCode(event.code), event.reason)
    } catch {
      // Ignore already-closed peer.
    }
  })
  upstream.addEventListener("close", (event) => {
    try {
      server.close(safeCloseCode(event.code), event.reason)
    } catch {
      // Ignore already-closed peer.
    }
  })
  server.addEventListener("error", () => {
    try {
      upstream.close(1011, "Client socket error")
    } catch {
      // Ignore already-closed peer.
    }
  })
  upstream.addEventListener("error", () => {
    try {
      server.close(1011, "Upstream socket error")
    } catch {
      // Ignore already-closed peer.
    }
  })

  const headers = new Headers()
  if (options.protocol) {
    headers.set("sec-websocket-protocol", options.protocol)
  }
  return new Response(null, { status: 101, headers, webSocket: client })
}
