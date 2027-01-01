import { assert, choice, host, test } from "@anomaly/tear/mbt"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { SpaceSockets } from "../src/space-sockets.js"
import type { WebSocketLike } from "../src/space-sockets.js"

const TENANTS = [Tenant.ID.make("ten_alpha1"), Tenant.ID.make("ten_beta2")] as const
const CHANNELS = [Channel.ID.make("chn_voice1"), Channel.ID.make("chn_voice2")] as const

interface FakeSocket extends WebSocketLike {
  readyState: number
  openNow(): void
  dropNow(): void
}

type AddEventListenerArgs =
  | readonly ["open", () => void]
  | readonly ["message", (event: { readonly data: unknown }) => void]
  | readonly ["close", (event: { readonly code?: number; readonly reason?: string }) => void]
  | readonly ["error", (event: unknown) => void]

function makeFakeSocket(): FakeSocket {
  const openListeners: Array<() => void> = []
  const messageListeners: Array<(event: { readonly data: unknown }) => void> = []
  const closeListeners: Array<(event: { readonly code?: number; readonly reason?: string }) => void> = []
  const errorListeners: Array<(event: unknown) => void> = []

  function addEventListener(type: "open", listener: () => void): void
  function addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  function addEventListener(
    type: "close",
    listener: (event: { readonly code?: number; readonly reason?: string }) => void,
  ): void
  function addEventListener(type: "error", listener: (event: unknown) => void): void
  function addEventListener(...args: AddEventListenerArgs): void {
    switch (args[0]) {
      case "open":
        openListeners.push(args[1])
        break
      case "message":
        messageListeners.push(args[1])
        break
      case "close":
        closeListeners.push(args[1])
        break
      case "error":
        errorListeners.push(args[1])
        break
    }
  }

  const sock: FakeSocket = {
    readyState: 0,
    send() {},
    close(code = 1000, reason = "") {
      if (sock.readyState === 3) return
      sock.readyState = 3
      for (const fn of closeListeners) fn({ code, reason })
    },
    addEventListener,
    openNow() {
      if (sock.readyState !== 0) return
      sock.readyState = 1
      for (const fn of openListeners) fn()
    },
    dropNow() {
      if (sock.readyState === 3) return
      sock.readyState = 3
      for (const fn of closeListeners) fn({ code: 1006, reason: "dropped" })
    },
  }
  return sock
}

function isOkReply(value: unknown): value is { readonly ok: boolean } {
  return typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean"
}

type Action =
  | { readonly kind: "switch"; readonly tenant: Tenant.ID }
  | { readonly kind: "join-voice"; readonly tenant: Tenant.ID; readonly channel: Channel.ID }
  | { readonly kind: "leave-voice" }
  | { readonly kind: "leave-space"; readonly tenant: Tenant.ID; readonly force: boolean }
  | { readonly kind: "drop-socket"; readonly tenant: Tenant.ID }

interface App {
  readonly sockets: Map<Tenant.ID, FakeSocket>
  readonly manager: ReturnType<typeof SpaceSockets.create>
}

const clientHost = host<
  App,
  Action,
  { readonly ok: boolean },
  { readonly open: ReadonlyArray<Tenant.ID>; readonly active?: Tenant.ID; readonly voice?: Tenant.ID }
>({
  clock: "virtual",
  open() {
    const sockets = new Map<Tenant.ID, FakeSocket>()
    const manager = SpaceSockets.create({
      baseURL: "https://app.bwf.chat",
      token: "tok_test",
      mode: "active-and-voice",
      reconnectDelayMs: 50,
      createWebSocket: (_url, { tenantID }) => {
        const sock = makeFakeSocket()
        sockets.set(tenantID, sock)
        sock.openNow()
        return sock
      },
    })
    return { sockets, manager }
  },
  async act(app, action, ctx) {
    if (action.kind === "switch") {
      app.manager.switchSpace(action.tenant)
      return { ok: true }
    }
    if (action.kind === "join-voice") {
      app.manager.joinVoice(action.tenant, action.channel)
      return { ok: true }
    }
    if (action.kind === "leave-voice") {
      app.manager.leaveVoice()
      return { ok: true }
    }
    if (action.kind === "leave-space") {
      return { ok: app.manager.leaveSpace(action.tenant, { force: action.force }) }
    }
    const sock = app.sockets.get(action.tenant)
    sock?.dropNow()
    await ctx.clock?.advanceMs(60)
    return { ok: true }
  },
  observe(app) {
    return {
      open: [...app.manager.openTenantIDs()].sort(),
      active: app.manager.getActiveTenantID(),
      voice: app.manager.getVoiceCall()?.tenantID,
    }
  },
  close(app) {
    app.manager.close()
  },
})

export default test<Action, undefined, { client: typeof clientHost }>({
  id: "space-sockets-active-and-voice",
  hosts: { client: clientHost },
  maxSteps: 16,

  choices() {
    return [
      choice<Action>({ kind: "switch", tenant: TENANTS[0] }),
      choice<Action>({ kind: "switch", tenant: TENANTS[1] }),
      choice<Action>({ kind: "join-voice", tenant: TENANTS[0], channel: CHANNELS[0] }),
      choice<Action>({ kind: "join-voice", tenant: TENANTS[1], channel: CHANNELS[1] }),
      choice<Action>({ kind: "leave-voice" }),
      choice<Action>({ kind: "leave-space", tenant: TENANTS[0], force: false }),
      choice<Action>({ kind: "leave-space", tenant: TENANTS[1], force: false }),
      choice<Action>({ kind: "leave-space", tenant: TENANTS[0], force: true }),
      choice<Action>({ kind: "drop-socket", tenant: TENANTS[0] }),
      choice<Action>({ kind: "drop-socket", tenant: TENANTS[1] }),
    ]
  },

  act(w, action) {
    w.hosts.client.send(action)
  },

  reply(w, sent, rawReply) {
    const action = sent.action
    assert(isOkReply(rawReply), "reply-is-ok-object")
    if (action.kind === "leave-space" && !action.force) {
      const voice = w.apps.client.manager.getVoiceCall()
      if (voice?.tenantID === action.tenant) {
        assert(!rawReply.ok, "cannot-leave-voice-space-without-force")
      }
    }
  },

  check(w) {
    const snap = w.snapshots.client
    const expected = new Set<Tenant.ID>()
    if (snap.active) expected.add(snap.active)
    if (snap.voice) expected.add(snap.voice)

    for (const tenantID of expected) {
      assert(snap.open.includes(tenantID), "active-and-voice-spaces-stay-open")
    }
    for (const tenantID of snap.open) {
      assert(expected.has(tenantID), "idle-spaces-evicted-in-active-and-voice-mode")
    }
  },
})
