import type { MemberGate } from "@bwf/core/gateway/member-gate"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { bridgeWebSocket } from "@bwf/core/sandbox/websocket"
import { Option, Schema } from "effect"
import type { FetchableBinding } from "./adapters.js"

const FILES_AND_DIFFS = /^\/api\/(?:fs|vcs|pty|experimental\/fs)(?:\/|$)/u
const DIFFS = /^\/api\/vcs(?:\/|$)/u
const SESSION_TERMINALS = /^\/api\/experimental\/session\/([^/]+)\/terminal(?:\/|$)/u
const TERMINAL = /^\/api\/experimental\/persistent-pty\/(pty_[^/]+)(?:\/|$)/u

/** What the panel server knows and the agent's server, which has neither files nor terminals, doesn't. */
const PANEL_EVENTS = /^(?:pty\.|persistent-pty\.|filesystem\.changed$|vcs\.)/u

/** Using a panel keeps the sandbox awake as using the agent does; this is how often that is recorded. */
const TOUCH_EVERY_MS = 60 * 1000

const REPOSITORY_MS = 1500

const Terminal = Schema.Struct({ id: Schema.String })
const decodeTerminals = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Union([Schema.Array(Terminal), Terminal]) })),
)
const decodeRepository = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ provider: Schema.String }) })),
)
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))

const terminalKey = (terminalID: string) => `bwf:terminal:${terminalID}`

export interface PanelStorage {
  readonly get: (key: string) => Promise<MemberGate.StorageValue | undefined>
  readonly put: (key: string, value: MemberGate.StorageValue) => Promise<void>
  readonly delete: (key: string) => Promise<boolean>
  readonly sync: () => Promise<void>
}

export interface PanelOptions {
  readonly sandbox: (workspaceID: string) => FetchableBinding
  readonly storage: PanelStorage
  /** The workspace a directory belongs to. */
  readonly directoryWorkspace: (request: Request) => Promise<string | undefined>
  readonly sessionWorkspace: (sessionID: string) => Promise<string | undefined>
  /** Starts the workspace's sandbox if needed and pushes back when OpenCode puts it to sleep. */
  readonly touch: (workspaceID: string) => Promise<void>
}

interface Listener {
  readonly userID: string | null
  readonly close: () => Promise<void>
  readonly types: ReadonlySet<string> | undefined
  readonly send: (frame: string) => void
}

/**
 * Serves the file, terminal and diff panels of build channels from the stock OpenCode server in each channel's sandbox,
 * and adds that server's events to the event streams the apps have open. Everyone in a channel reaches the same server,
 * so they see the same files and share its terminals.
 */
export class SandboxPanels {
  private readonly listeners = new Set<Listener>()
  /** Event streams of the sandboxes in use, each settled once events arrive. */
  private readonly streams = new Map<string, { readonly abort: AbortController; readonly ready: Promise<void> }>()
  private readonly touched = new Map<string, number>()
  private readonly searches = new Map<string, Promise<void>>()

  constructor(private readonly options: PanelOptions) {}

  /** Answers a panel request about a build channel, or undefined for any other request. */
  async route(request: Request): Promise<Response | undefined> {
    const pathname = new URL(request.url).pathname
    if (FILES_AND_DIFFS.test(pathname)) {
      const workspaceID = await this.options.directoryWorkspace(request)
      if (!workspaceID) return undefined
      // The app asks for its watches again whenever it reconnects, which is no reason to start a sandbox.
      if (pathname !== "/api/experimental/fs/watch") {
        if (request.method === "GET" && DIFFS.test(pathname)) await this.findRepository(workspaceID, request)
        return this.send(workspaceID, request, true)
      }
      const response = await this.send(workspaceID, request, false)
      return response.headers.has(AgentSandbox.ASLEEP_HEADER) ? new Response(null, { status: 204 }) : response
    }

    const sessionID = SESSION_TERMINALS.exec(pathname)?.[1]
    if (sessionID) {
      const workspaceID = await this.options.sessionWorkspace(decodeURIComponent(sessionID))
      if (!workspaceID) return undefined
      const response = await this.send(workspaceID, request, request.method === "POST")
      if (response.headers.has(AgentSandbox.ASLEEP_HEADER)) {
        // No terminal outlives its sandbox.
        return Response.json({ data: pathname.endsWith("/read") ? null : [] })
      }
      if (response.ok && !pathname.endsWith("/read")) await this.remember(workspaceID, await response.clone().text())
      return response
    }

    const terminalID = TERMINAL.exec(pathname)?.[1]
    if (!terminalID) return undefined
    const rawWorkspace = await this.options.storage.get(terminalKey(terminalID))
    const storedWorkspace = typeof rawWorkspace === "string" ? rawWorkspace : undefined
    const workspaceID = typeof storedWorkspace === "string" ? storedWorkspace : undefined
    const response = workspaceID ? await this.send(workspaceID, request, false) : undefined
    const gone = !response || response.status === 404 || response.headers.has(AgentSandbox.ASLEEP_HEADER)
    if (workspaceID && (gone || (request.method === "DELETE" && response.ok))) {
      await this.options.storage.delete(terminalKey(terminalID))
    }
    return gone
      ? Response.json(
          { _tag: "PtyNotFoundError", ptyID: terminalID, message: `PTY session not found: ${terminalID}` },
          { status: 404 },
        )
      : response
  }

  /** Adds an event of the channels' own to every stream that asked for its type. */
  announce(type: string, data: object): void {
    const frame = `data: ${JSON.stringify({ id: `evt_${crypto.randomUUID()}`, created: Date.now(), type, data })}\n\n`
    this.listeners.forEach((listener) => {
      if (!listener.types || listener.types.has(type)) listener.send(frame)
    })
  }

  /** Stop both OpenCode and sandbox events on every device of the removed member. */
  async revoke(userID: string) {
    await Promise.all(Array.from(this.listeners, (listener) => listener.userID === userID && listener.close()))
  }

  /** Adds the sandboxes' events to an event stream of the agent's server. */
  events(request: Request, response: Response): Response {
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response
    const query = new URL(request.url).searchParams
    // OpenCode refuses types that it doesn't know, so an app asks for ours by another name.
    const types = [...query.getAll("types"), ...query.getAll("own")]
    const reader = response.body.getReader()
    const encoder = new TextEncoder()
    let listener: Listener | undefined
    const stop = () => {
      if (!listener) return
      this.listeners.delete(listener)
      listener = undefined
      if (this.listeners.size === 0) this.streams.forEach((stream) => stream.abort.abort())
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          listener = {
            userID: request.headers.get("x-bwf-user-id"),
            close: () => {
              stop()
              controller.close()
              return reader.cancel()
            },
            types: types.length > 0 ? new Set(types) : undefined,
            // Each chunk OpenCode writes is one whole event, so an event of ours can go between any two.
            send: (frame) => controller.enqueue(encoder.encode(frame)),
          }
          this.listeners.add(listener)
        },
        pull: async (controller) => {
          const next = await reader.read().catch((error: unknown) => {
            stop()
            throw error
          })
          // Cancellation also resolves a pending read. The listener is already closed.
          if (!listener) return
          if (!next.done) {
            const chunk: unknown = next.value
            if (ArrayBuffer.isView(chunk)) {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
            }
            return
          }
          stop()
          controller.close()
        },
        cancel: (reason) => {
          stop()
          return reader.cancel(reason)
        },
      }),
      response,
    )
  }

  private async send(workspaceID: string, request: Request, wake: boolean): Promise<Response> {
    if (wake) await this.touch(workspaceID)
    await this.listen(workspaceID, wake)
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    // The gateway checked who is asking. The panel server has a password of its own and only this one client.
    for (const name of ["authorization", "cookie", "origin", "x-opencode-workspace"]) headers.delete(name)
    url.searchParams.delete("auth_token")
    const response = await this.fetch(workspaceID, `${url.pathname}${url.search}`, wake, {
      method: request.method,
      headers,
      body: request.body,
    })
    if (response.webSocket) {
      return bridgeWebSocket(response.webSocket, {
        // Typing in a terminal is use; output alone is not, or a forgotten one would never let the sandbox sleep.
        onInput: () => void this.touch(workspaceID).catch(() => {}),
      })
    }
    return response
  }

  /**
   * OpenCode looks for a repository once, when it opens a directory. In a build channel the first clone, or the agent's
   * `git init`, often comes later, so a directory that has gained a repository is closed for OpenCode to open it again.
   */
  private findRepository(workspaceID: string, request: Request): Promise<void> {
    const current = this.searches.get(workspaceID)
    if (current) return current
    const ask = (method: string, path: string) => {
      const url = new URL(request.url)
      url.pathname = path
      return this.send(workspaceID, new Request(url, { method, headers: request.headers }), true)
    }
    const found = async () => Option.isSome(decodeRepository(await (await ask("GET", "/api/vcs")).text()))
    // Right after opening a directory, OpenCode answers without the repository for a moment.
    const appears = async () => {
      const deadline = Date.now() + REPOSITORY_MS
      while (Date.now() < deadline) {
        if (await found()) return true
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100)
        })
      }
      return false
    }
    const search = (async () => {
      if (await found()) return
      const head = await ask("GET", "/api/fs/read/.git/HEAD")
      await head.text()
      if (!head.ok || (await appears())) return
      await ask("DELETE", "/api/debug/location")
      await appears()
    })().finally(() => this.searches.delete(workspaceID))
    this.searches.set(workspaceID, search)
    return search
  }

  private fetch(workspaceID: string, path: string, wake: boolean, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set("x-bwf-sandbox-internal", "1")
    headers.set(AgentSandbox.WAKE_HEADER, wake ? "1" : "0")
    return this.options
      .sandbox(workspaceID)
      .fetch(new Request(`https://sandbox.internal/__bwf_internal__/panel${path}`, { ...init, headers }))
  }

  private async touch(workspaceID: string): Promise<void> {
    const now = Date.now()
    if (now - (this.touched.get(workspaceID) ?? 0) < TOUCH_EVERY_MS) return
    this.touched.set(workspaceID, now)
    await this.options.touch(workspaceID).catch((error: unknown) => {
      this.touched.delete(workspaceID)
      throw error
    })
  }

  /** Records which sandbox runs each terminal, since later requests name only the terminal. */
  private async remember(workspaceID: string, body: string): Promise<void> {
    const terminals = Option.getOrUndefined(decodeTerminals(body))?.data ?? []
    await Promise.all(
      [terminals].flat().map((terminal) => this.options.storage.put(terminalKey(terminal.id), workspaceID)),
    )
  }

  /** Follows a sandbox's events while an app listens. Settles once they arrive, so none of a request's are missed. */
  private async listen(workspaceID: string, wake: boolean): Promise<void> {
    if (this.listeners.size === 0) return
    const current = this.streams.get(workspaceID)
    if (current) return current.ready
    const abort = new AbortController()
    const connected = Promise.withResolvers<void>()
    const stream = { abort, ready: connected.promise }
    this.streams.set(workspaceID, stream)
    void this.follow(workspaceID, wake, abort.signal, connected.resolve)
      // The panel request itself reports a sandbox that doesn't work.
      .catch((error: unknown) => {
        if (!abort.signal.aborted) console.warn(`Lost the events of sandbox ${workspaceID}: ${String(error)}`)
      })
      .finally(() => {
        if (this.streams.get(workspaceID) === stream) this.streams.delete(workspaceID)
        connected.resolve()
      })
    return stream.ready
  }

  private async follow(workspaceID: string, wake: boolean, signal: AbortSignal, connected: () => void): Promise<void> {
    const response = await this.fetch(workspaceID, "/api/event", wake, { signal })
    if (!response.ok || !response.body) return
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    signal.addEventListener("abort", () => void reader.cancel().catch(() => {}))
    let pending = ""
    while (true) {
      const next = await reader.read()
      if (next.done) return
      const frames = (pending + next.value).split("\n\n")
      pending = frames.pop() ?? ""
      for (const frame of frames) {
        connected()
        const event = Option.getOrUndefined(decodeEvent(frame.replace(/^data: /u, "")))
        if (!event || !PANEL_EVENTS.test(event.type)) continue
        this.listeners.forEach((listener) => {
          if (!listener.types || listener.types.has(event.type)) listener.send(`${frame}\n\n`)
        })
      }
    }
  }
}
