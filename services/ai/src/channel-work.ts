import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema, Stream } from "effect"
import type { FetchableBinding } from "./adapters.js"
import type { FencedStorage } from "./live-stream.js"

const ROUTE = /^\/api\/build\/session\/([^/]+)(?:\/([a-z]+))?$/u

/** Tools that touch no files of the channel. Any other may, so the files are remembered before it runs. */
const HARMLESS = new Set(["question", "todo", "webfetch", "websearch", "skill", "wait", "read", "glob", "grep"])

/** What a member can do, by whether it changes the files. That waits until the agent has stopped. */
const ACTIONS = { act: false, undo: true, restore: true, push: true, instructions: true }

function isAction(value: string): value is keyof typeof ACTIONS {
  return Object.hasOwn(ACTIONS, value)
}

/** The event that tells the apps to ask for the channel's state again. */
const CHANGED = "build.changed"

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

const stateKey = (workspaceID: string) => `bwf:channel-work:${workspaceID}`

export interface ChannelWorkOptions {
  readonly sandbox: (workspaceID: string) => FetchableBinding
  readonly storage: FencedStorage
  readonly sessionWorkspace: (sessionID: string) => Promise<string | undefined>
  /** Starts the workspace's sandbox if needed and keeps it from going to sleep. */
  readonly touch: (workspaceID: string) => Promise<void>
  /** Sends an event to every app that listens. */
  readonly announce: (type: string, data: object) => void
}

/**
 * Follows what the agent changes in each build channel, answer by answer, and serves it to the channel's members: they
 * see the changed files, undo an answer, push the work to the default branch, and use the running app.
 */
export class ChannelWork {
  /** Sessions whose agent is currently working, along with any in-flight work-start promise. */
  private readonly working = new Map<string, { begun: Promise<void> | undefined }>()

  constructor(private readonly options: ChannelWorkOptions) {}

  started(sessionID: string): void {
    if (!this.working.has(sessionID)) this.working.set(sessionID, { begun: undefined })
  }

  /** Another message reached the agent while it works, so what it changes from here on answers that one. */
  asked(sessionID: string): void {
    const work = this.working.get(sessionID)
    if (work) work.begun = undefined
  }

  /** Remembers the files as they are before the agent's first change in an answer. */
  touching(sessionID: string, messageID: string): Promise<void> {
    const existing = this.working.get(sessionID)
    const work = existing ?? { begun: undefined }
    if (!existing) this.working.set(sessionID, work)
    work.begun ??= this.tell(sessionID, "begin", { id: messageID })
    return work.begun
  }

  async stopped(sessionID: string): Promise<void> {
    if (!this.working.has(sessionID)) return
    this.working.delete(sessionID)
    await this.tell(sessionID, "end", {})
    this.options.announce(CHANGED, { sessionID })
  }

  /** Answers a request about a channel's work, or undefined for any other request. */
  async route(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url)
    const match = ROUTE.exec(url.pathname)
    if (!match) return undefined
    const sessionID = decodeURIComponent(match[1])
    const workspaceID = await this.options.sessionWorkspace(sessionID)
    if (!workspaceID) return refuse(404, "unknown", "This chat has no sandbox.")
    const action = match[2]

    if (request.method === "GET") {
      if (!action) return this.state(workspaceID, request, url.searchParams.get("wake") === "1")
      if (action !== "changes" && action !== "screen" && action !== "file")
        return refuse(404, "unknown", "Unknown request.")
      await this.options.touch(workspaceID)
      return this.ask(workspaceID, `${action}${url.search}`, true, { headers: request.headers, signal: request.signal })
    }

    if (request.method !== "POST" || !action || !isAction(action)) {
      return refuse(404, "unknown", "Unknown request.")
    }
    const changesFiles = ACTIONS[action]
    if (changesFiles && this.working.has(sessionID)) return refuse(409, "working", "The agent is still working.")
    await this.options.touch(workspaceID)
    const response = await this.ask(workspaceID, action, true, {
      method: "POST",
      headers: request.headers,
      body: action === "push" ? JSON.stringify(await pushAs(request)) : await request.text(),
    })
    if (changesFiles && response.ok) this.options.announce(CHANGED, { sessionID })
    return response
  }

  /** The state of a sandbox that sleeps is the one it had, except that nothing runs in it. */
  private async state(workspaceID: string, request: Request, wake: boolean): Promise<Response> {
    if (wake) await this.options.touch(workspaceID)
    const response = await this.ask(workspaceID, "state", wake, { headers: request.headers })
    if (response.headers.has(AgentSandbox.ASLEEP_HEADER)) {
      await response.body?.cancel()
      const storedState = await this.options.storage.get(stateKey(workspaceID))
      const last = Option.getOrElse(decodeState(typeof storedState === "string" ? storedState : ""), () => ({}))
      return Response.json({ turns: [], waiting: [], other: [], ...last, app: { state: "asleep" } })
    }
    if (!response.ok) return response
    const text = await response.text()
    await this.options.storage.put(stateKey(workspaceID), text)
    return new Response(text, { headers: { "content-type": "application/json" } })
  }

  /** Tells the sandbox about the agent. The agent goes on when that fails: only the undo of this answer is lost. */
  private async tell(sessionID: string, action: string, body: object): Promise<void> {
    try {
      const workspaceID = await this.options.sessionWorkspace(sessionID)
      if (!workspaceID) return
      const wake = action === "begin"
      // Starting the sandbox this way also makes the directory the agent works in.
      if (wake) await this.options.touch(workspaceID)
      const response = await this.ask(workspaceID, action, wake, {
        method: "POST",
        body: JSON.stringify(body),
      })
      const said = await response.text()
      if (!response.ok && !response.headers.has(AgentSandbox.ASLEEP_HEADER)) throw new Error(said)
    } catch (error) {
      console.warn(`Could not ${action} following the changes of session ${sessionID}: ${String(error)}`)
    }
  }

  private ask(workspaceID: string, path: string, wake: boolean, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    for (const name of ["authorization", "cookie", "origin", "content-length"]) headers.delete(name)
    headers.set("x-bwf-sandbox-internal", "1")
    headers.set(AgentSandbox.WAKE_HEADER, wake ? "1" : "0")
    return this.options
      .sandbox(workspaceID)
      .fetch(new Request(`https://sandbox.internal/__bwf_internal__/channel/${path}`, { ...init, headers }))
  }
}

/** The push is the work of the member who pressed the button. The gateway checked who that is. */
async function pushAs(request: Request) {
  const input = Option.getOrUndefined(decodePush(await request.text()))
  const person = (header: string) => decodeURIComponent(request.headers.get(header) ?? "")
  const name = person("x-bwf-user-name") || "Build with Friends"
  return { message: input?.message || "Update the app", name, email: person("x-bwf-user-email") || "build@bwf.chat" }
}
const decodePush = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))

function refuse(status: number, reason: string, message: string): Response {
  return Response.json({ reason, message }, { status })
}

/** Lets the channels' work follow the agent. */
export function makeChannelWorkPlugin(work: ChannelWork) {
  return Plugin.define({
    id: "bwf.channel-work",
    effect: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.tool.hook("execute.before", (input) =>
          HARMLESS.has(input.tool)
            ? Effect.void
            : Effect.promise(() => work.touching(input.sessionID, input.messageID)),
        )
        const events = ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.inbox.delivered",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
        })
        yield* Effect.forkScoped(
          events.pipe(
            Stream.runForEach((event) => {
              if (event.type === "session.execution.started") {
                return Effect.sync(() => work.started(event.data.sessionID))
              }
              if (event.type === "session.inbox.delivered") {
                return Effect.sync(() => work.asked(event.data.sessionID))
              }
              return Effect.promise(() => work.stopped(event.data.sessionID))
            }),
          ),
        )
      }),
  })
}
