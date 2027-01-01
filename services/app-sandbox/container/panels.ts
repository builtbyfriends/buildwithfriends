// Zero external npm imports, as in the daemon.

const PORT = 4096
const READY_MS = 60 * 1000

/** One of the panel server's WebSockets, passed on to the client that asked for it. */
export interface PanelSocket {
  readonly kind: "panel"
  readonly upstream: WebSocket
  client?: Bun.ServerWebSocket<PanelSocket>
  /** What the server said before the client's side was open. */
  readonly early: Array<string | ArrayBuffer>
}

export interface PanelServer {
  /** Whether the server is up. One that ran before is started again even if not asked, since its terminals live on. */
  readonly ensure: (wake: boolean) => Promise<boolean>
  readonly fetch: (request: Request, path: string) => Promise<Response>
  /** Undefined if the server refused. */
  readonly connect: (path: string) => Promise<PanelSocket | undefined>
}

/**
 * The stock OpenCode server behind the file, terminal and diff panels. The agent runs outside the sandbox, so this one
 * has no model sign-ins. It starts when a panel first needs it, so a sandbox that only the agent uses keeps the memory.
 */
export function panelServer(root: string, env: Record<string, string | undefined>): PanelServer {
  // The server's terminals inherit this, so it can't be the daemon's own secret.
  const password = crypto.randomUUID()
  const authorization = `Basic ${btoa(`opencode:${password}`)}`
  let child: Bun.Subprocess | undefined
  let ready: Promise<boolean> | undefined

  const start = async () => {
    const started = Bun.spawn(["opencode2", "serve", "--hostname", "127.0.0.1", "--port", String(PORT)], {
      cwd: root,
      env: {
        ...env,
        OPENCODE_PASSWORD: password,
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        // The repository's own configuration is for the agent; its plugins and tools would only run twice.
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      },
      stdout: "ignore",
      stderr: "inherit",
    })
    child = started
    const deadline = Date.now() + READY_MS
    while (started.exitCode === null && started.signalCode === null && Date.now() < deadline) {
      const response = await fetch(`http://127.0.0.1:${PORT}/api/info`, { headers: { authorization } }).catch(
        () => undefined,
      )
      if (response?.ok) return true
      await Bun.sleep(100)
    }
    started.kill("SIGKILL")
    return false
  }

  return {
    ensure: async (wake) => {
      if (ready && child?.exitCode === null && child.signalCode === null) return ready
      if (!ready && !wake) return false
      ready = start().catch((error: unknown) => {
        console.error("The panel server did not start:", error)
        return false
      })
      return ready
    },
    fetch: async (request, path) => {
      const headers = new Headers(request.headers)
      for (const name of Array.from(headers.keys())) if (name.startsWith("x-bwf-")) headers.delete(name)
      headers.set("authorization", authorization)
      const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
        decompress: false,
        redirect: "manual",
        // An event stream has no end.
        timeout: false,
      } as RequestInit)
      if (response.body && response.headers.get("content-length") !== "0") return response
      // An empty answer makes Cloudflare fail the next request on the same connection to the container
      // (https://github.com/cloudflare/workerd/issues/7597), so the sandbox object gets one that isn't.
      const marked = new Headers(response.headers)
      marked.delete("content-length")
      marked.set("x-bwf-empty-status", String(response.status))
      return new Response("empty", { headers: marked })
    },
    connect: async (path) => {
      // No password: the ticket in the query is what lets a client in, and a request without one has to fail.
      const upstream = new WebSocket(`ws://127.0.0.1:${PORT}${path}`)
      upstream.binaryType = "arraybuffer"
      const socket: PanelSocket = { kind: "panel", upstream, early: [] }
      upstream.addEventListener("message", (event) => {
        const data: unknown = event.data
        if (typeof data !== "string" && !isArrayBuffer(data)) return
        if (!socket.client) return void socket.early.push(data)
        // The client has fallen too far behind to get this. It resumes from where it was when it reconnects.
        if (socket.client.send(data) === 0) socket.client.close(4000, "Too far behind")
      })
      upstream.addEventListener("close", (event) => socket.client?.close(closeCode(event.code), event.reason))
      const opened = await new Promise<boolean>((resolve) => {
        upstream.addEventListener("open", () => resolve(true))
        upstream.addEventListener("close", () => resolve(false))
        upstream.addEventListener("error", () => resolve(false))
      })
      return opened ? socket : undefined
    },
  }
}

export const panelWebSocket = {
  open(client: Bun.ServerWebSocket<PanelSocket>) {
    const { upstream, early } = client.data
    early.forEach((message) => client.send(message))
    early.length = 0
    client.data.client = client
    // It can have closed, for example because the terminal is gone, before there was a client to tell.
    if (upstream.readyState !== WebSocket.OPEN) client.close(4000, "Closed by the server")
  },
  message(client: Bun.ServerWebSocket<PanelSocket>, message: string | Buffer) {
    client.data.upstream.send(message)
  },
  close(client: Bun.ServerWebSocket<PanelSocket>) {
    client.data.upstream.close()
  },
}

/** Codes such as 1006 only describe a closed connection and can't be sent. */
function closeCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 4000
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]"
}
