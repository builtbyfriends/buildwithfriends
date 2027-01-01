import { assert, choice, expect, host, test } from "@anomaly/tear/mbt"
import { Schema } from "effect"
import { formatWakeEnvelope } from "../src/envelopes.js"
import { endWhenReplaced } from "../src/live-stream.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ReplySchema = Schema.Struct({
  ok: Schema.Boolean,
  chunk: Schema.optional(Schema.String),
  errored: Schema.optional(Schema.Boolean),
})
const decodeReply = Schema.decodeUnknownSync(ReplySchema)

type Action =
  | { readonly kind: "emit"; readonly seq: number }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "replace-do" }
  | { readonly kind: "check-envelope"; readonly seq: number }

interface App {
  controller: ReadableStreamDefaultController<Uint8Array>
  reader: {
    read(): Promise<{ readonly done: boolean; readonly value?: unknown }>
    cancel(): Promise<void>
  }
  replaced: boolean
  terminated: boolean
  fenceWrites: number
  delivered: string[]
}

interface Snap {
  readonly replaced: boolean
  readonly terminated: boolean
  readonly fenceWrites: number
  readonly deliveredCount: number
}

const streamHost = host<
  App,
  Action,
  { readonly ok: boolean; readonly chunk?: string; readonly errored?: boolean },
  Snap
>({
  clock: "virtual",
  open() {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c
      },
    })
    if (!ctrl) throw new Error("ReadableStream start did not run synchronously")
    const state = {
      replaced: false,
      terminated: false,
      fenceWrites: 0,
      delivered: [] as string[],
    }
    const fenced = endWhenReplaced(new Response(source, { headers: { "content-type": "text/event-stream" } }), {
      put: async () => {
        state.fenceWrites += 1
        if (state.replaced) throw new Error("Durable Object instance replaced")
      },
      sync: async () => {
        if (state.replaced) throw new Error("Durable Object instance replaced")
      },
    })
    if (!fenced.body) throw new Error("Fenced response missing body")
    const reader = fenced.body.getReader()
    const app: App = {
      controller: ctrl,
      reader: {
        read: () => reader.read(),
        cancel: () => reader.cancel(),
      },
      get replaced() {
        return state.replaced
      },
      set replaced(value: boolean) {
        state.replaced = value
      },
      get terminated() {
        return state.terminated
      },
      set terminated(value: boolean) {
        state.terminated = value
      },
      get fenceWrites() {
        return state.fenceWrites
      },
      set fenceWrites(value: number) {
        state.fenceWrites = value
      },
      delivered: state.delivered,
    }
    return app
  },

  async act(app, action, ctx) {
    if (action.kind === "advance") {
      await ctx.clock?.advanceMs(action.ms)
      return { ok: true }
    }
    if (action.kind === "replace-do") {
      app.replaced = true
      return { ok: true }
    }
    if (action.kind === "check-envelope") {
      const a = formatWakeEnvelope({
        reason: "mention",
        userID: "usr_alice1",
        messageID: `msg_${action.seq}`,
        sentAt: "2026-12-29T00:00:00Z",
        body: `hello ${action.seq}`,
      })
      const b = formatWakeEnvelope({
        reason: "mention",
        userID: "usr_alice1",
        messageID: `msg_${action.seq}`,
        sentAt: "2026-12-29T00:00:00Z",
        body: `hello ${action.seq}`,
      })
      assert(a === b, "wake-envelope-deterministic")
      assert(a.includes(`msg_${action.seq}`), "wake-envelope-includes-message-id")
      return { ok: true }
    }
    if (app.terminated) return { ok: true, errored: true }
    const text = `data: event-${action.seq}\n\n`
    app.controller.enqueue(encoder.encode(text))
    try {
      const res = await app.reader.read()
      if (res.done) {
        app.terminated = true
        return { ok: true, errored: true }
      }
      const chunk = ArrayBuffer.isView(res.value) ? decoder.decode(res.value) : ""
      app.delivered.push(chunk)
      return { ok: true, chunk }
    } catch {
      app.terminated = true
      return { ok: true, errored: true }
    }
  },

  observe(app) {
    return {
      replaced: app.replaced,
      terminated: app.terminated,
      fenceWrites: app.fenceWrites,
      deliveredCount: app.delivered.length,
    }
  },

  async close(app) {
    await app.reader.cancel().catch(() => {})
  },
})

interface State {
  seq: number
  msSinceLastCheck: number
  replaced: boolean
  terminated: boolean
  expectedWrites: number
}

export default test<Action, State, { stream: typeof streamHost }>({
  id: "ai-live-stream-fencing",
  hosts: { stream: streamHost },
  maxSteps: 16,
  state: () => ({ seq: 1, msSinceLastCheck: 0, replaced: false, terminated: false, expectedWrites: 0 }),

  choices(w) {
    const out = [
      choice<Action>({ kind: "emit", seq: w.state.seq }),
      choice<Action>({ kind: "advance", ms: 4_000 }),
      choice<Action>({ kind: "advance", ms: 11_000 }),
      choice<Action>({ kind: "check-envelope", seq: w.state.seq }),
    ]
    if (!w.state.replaced) {
      out.push(choice<Action>({ kind: "replace-do" }))
    }
    return out
  },

  act(w, action) {
    w.hosts.stream.send(action)
  },

  reply(w, sent, rawReply) {
    const action = sent.action
    const reply = decodeReply(rawReply)
    if (action.kind === "advance") {
      w.state.msSinceLastCheck += action.ms
      return
    }
    if (action.kind === "replace-do") {
      w.state.replaced = true
      return
    }
    if (action.kind === "emit") {
      w.state.seq += 1
      if (w.state.terminated) {
        assert(reply.errored === true, "terminated-stream-stays-terminated")
        return
      }
      if (w.state.msSinceLastCheck >= 10_000) {
        w.state.msSinceLastCheck = 0
        w.state.expectedWrites += 1
        if (w.state.replaced) {
          assert(reply.errored === true, "replaced-instance-terminates-stream")
          w.state.terminated = true
          return
        }
      }
      assert(!reply.errored, "live-instance-delivers-chunk")
      expect(reply.chunk, "chunk-delivered-intact").toEqual(`data: event-${action.seq}\n\n`)
    }
  },

  check(w) {
    expect(w.snapshots.stream.fenceWrites, "fence-writes-only-on-interval").toEqual(w.state.expectedWrites)
  },
})
