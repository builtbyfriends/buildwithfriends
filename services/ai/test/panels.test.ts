import { describe, expect, test } from "bun:test"
import path from "node:path"
import type { MemberGate } from "@bwf/core/gateway/member-gate"
import { SandboxPanels } from "../src/panels.js"

const WORKSPACE = "wrk_site1"

/** Panels in front of a stand-in sandbox, which records what reaches it and can be asleep. */
function setup() {
  const seen: Array<{ method: string; path: string; wake: string | null; authorization: string | null }> = []
  const stored = new Map<string, MemberGate.StorageValue>()
  const touched: Array<string> = []
  let events: ReadableStreamDefaultController<Uint8Array> | undefined
  const state = { asleep: false, repository: true, evicted: 0 }

  const panels = new SandboxPanels({
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key, value) => void stored.set(key, value),
      delete: async (key) => stored.delete(key),
      sync: async () => {},
    },
    directoryWorkspace: async (request) => request.headers.get("x-opencode-workspace") ?? undefined,
    sessionWorkspace: async (sessionID) => (sessionID === "ses_1" ? WORKSPACE : undefined),
    touch: async (workspaceID) => {
      touched.push(workspaceID)
    },
    sandbox: () => ({
      fetch: async (request) => {
        const { pathname, search } = new URL(request.url)
        const target = pathname.replace("/__bwf_internal__/panel", "")
        const wake = request.headers.get("x-bwf-sandbox-wake")
        if (wake === "1") state.asleep = false
        if (state.asleep) return new Response(null, { status: 200, headers: { "x-bwf-sandbox-asleep": "1" } })
        if (target === "/api/event") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                events = controller
                controller.enqueue(new TextEncoder().encode(frame("server.connected")))
              },
            }),
          )
        }
        seen.push({
          method: request.method,
          path: `${target}${search}`,
          wake,
          authorization: request.headers.get("authorization"),
        })
        if (target.endsWith("/terminal")) {
          const terminal = { id: "pty_1" }
          return Response.json({ data: request.method === "POST" ? terminal : [terminal] })
        }
        if (target === "/api/vcs")
          return Response.json({ data: { branch: {}, ...(state.repository && { provider: "git" }) } })
        if (target === "/api/debug/location") {
          state.evicted++
          state.repository = true
          return new Response(null, { status: 204 })
        }
        return new Response("ok")
      },
    }),
  })

  const ask = (method: string, target: string, headers: Record<string, string> = {}) =>
    panels.route(new Request(`https://opencode.internal${target}`, { method, headers }))
  const inChannel = { "x-opencode-workspace": WORKSPACE }
  return {
    panels,
    ask,
    inChannel,
    seen,
    stored,
    touched,
    state,
    publish: (text: string) => events?.enqueue(new TextEncoder().encode(text)),
  }
}

const frame = (type: string) => `data: ${JSON.stringify({ id: "evt_1", type, data: {} })}\n\n`

describe("panels of build channels", () => {
  test("sends files to the channel's sandbox, without the caller's sign-in, and leaves the rest to the agent's server", async () => {
    const { ask, inChannel, seen, touched } = setup()
    const response = await ask("GET", "/api/fs/list?path=src&auth_token=secret", {
      ...inChannel,
      authorization: "Bearer x",
    })
    expect(await response?.text()).toBe("ok")
    expect(seen).toEqual([{ method: "GET", path: "/api/fs/list?path=src", wake: "1", authorization: null }])
    expect(touched).toEqual([WORKSPACE])

    expect(await ask("GET", "/api/fs/list")).toBeUndefined()
    expect(await ask("GET", "/api/experimental/session/ses_other/terminal")).toBeUndefined()
    expect(await ask("GET", "/api/session", inChannel)).toBeUndefined()
  })

  test("finds a terminal's sandbox by its ID until the terminal is gone", async () => {
    const { ask, seen, stored } = setup()
    expect((await ask("GET", "/api/experimental/persistent-pty/pty_1"))?.status).toBe(404)
    await ask("POST", "/api/experimental/session/ses_1/terminal")
    expect((await ask("GET", "/api/experimental/persistent-pty/pty_1"))?.status).toBe(200)
    expect(seen.at(-1)?.path).toBe("/api/experimental/persistent-pty/pty_1")
    await ask("DELETE", "/api/experimental/persistent-pty/pty_1")
    expect(stored.size).toBe(0)
    expect((await ask("GET", "/api/experimental/persistent-pty/pty_1"))?.status).toBe(404)
  })

  test("doesn't wake a sleeping sandbox to look for terminals or to watch files", async () => {
    const { ask, inChannel, state } = setup()
    await ask("POST", "/api/experimental/session/ses_1/terminal")
    state.asleep = true
    expect(await (await ask("GET", "/api/experimental/session/ses_1/terminal"))?.json()).toEqual({ data: [] })
    expect((await ask("POST", "/api/experimental/fs/watch", inChannel))?.status).toBe(204)
    expect((await ask("GET", "/api/experimental/persistent-pty/pty_1"))?.status).toBe(404)
    expect(state.asleep).toBe(true)
    await ask("GET", "/api/fs/list", inChannel)
    expect(state.asleep).toBe(false)
  })

  test("reopens a directory that gained a repository after it was opened", async () => {
    const { ask, inChannel, state, seen } = setup()
    state.repository = false
    await Promise.all([ask("GET", "/api/vcs/diff", inChannel), ask("GET", "/api/vcs/status", inChannel)])
    expect(state.evicted).toBe(1)
    expect(
      seen
        .slice(-2)
        .map((request) => request.path)
        .toSorted(),
    ).toEqual(["/api/vcs/diff", "/api/vcs/status"])
  })

  test("removing a member ends all their live reads and leaves other members connected", async () => {
    const { panels, ask, inChannel, publish } = setup()
    const cancelled: string[] = []
    const open = (user: string) => {
      const request = new Request("https://opencode.internal/api/event", { headers: { "x-bwf-user-id": user } })
      const stream = new ReadableStream<Uint8Array>({ cancel: () => void cancelled.push(user) })
      const response = panels.events(
        request,
        new Response(stream, { headers: { "content-type": "text/event-stream" } }),
      )
      if (!response.body) throw new Error("Missing event stream")
      return response.body.getReader()
    }
    const owner = open("usr_alice")
    const pending = [open("usr_ben").read(), open("usr_ben").read()]
    await ask("GET", "/api/fs/list", inChannel)
    await panels.revoke("usr_ben")
    await panels.revoke("usr_ben")
    expect(cancelled).toEqual(["usr_ben", "usr_ben"])
    for (const read of pending) expect((await read).done).toBe(true)
    publish(frame("vcs.branch.updated"))
    expect(new TextDecoder().decode((await owner.read()).value)).toBe(frame("vcs.branch.updated"))
    await owner.cancel()
    expect(cancelled.at(-1)).toBe("usr_alice")
  })

  test("adds the sandbox's panel events to every open event stream", async () => {
    const { panels, ask, inChannel, publish } = setup()
    const open = (query = "") => {
      const own = new TextEncoder().encode(frame("session.updated"))
      const upstream = new Response(new ReadableStream({ start: (controller) => controller.enqueue(own) }), {
        headers: { "content-type": "text/event-stream" },
      })
      const response = panels.events(new Request(`https://opencode.internal/api/event${query}`), upstream)
      return response.body!.pipeThrough(new TextDecoderStream()).getReader()
    }
    const readers = [open(), open(), open("?types=vcs.branch.updated")]
    for (const reader of readers) expect((await reader.read()).value).toBe(frame("session.updated"))

    await ask("GET", "/api/fs/list", inChannel)
    // Split mid-frame, as a network may; the sandbox's sessions are not the channel's.
    const text = frame("session.updated") + frame("persistent-pty.added") + frame("vcs.branch.updated")
    publish(text.slice(0, 80))
    publish(text.slice(80))
    for (const reader of readers.slice(0, 2)) {
      expect((await reader.read()).value).toBe(frame("persistent-pty.added"))
      expect((await reader.read()).value).toBe(frame("vcs.branch.updated"))
    }
    expect((await readers[2].read()).value).toBe(frame("vcs.branch.updated"))
    await Promise.all(readers.map((reader) => reader.cancel()))
  })

  test("the sandbox image has the OpenCode version that runs the agent", async () => {
    const root = path.resolve(import.meta.dir, "../../..")
    const dockerfile = await Bun.file(path.join(root, "services/app-sandbox/Dockerfile")).text()
    const { workspaces } = await Bun.file(path.join(root, "package.json")).json()
    expect(/@opencode\/cli@(\S+)/u.exec(dockerfile)?.[1]).toBe(workspaces.catalog["@opencode/sdk"])
  })
})
