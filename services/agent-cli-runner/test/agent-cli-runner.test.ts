import { createConnection, createServer } from "node:net"
import { describe, expect, test } from "bun:test"
import { ContainerEgressProxy } from "../container/egress-proxy.js"
import { decryptAuthBlob, encryptAuthBlob } from "../src/crypto.js"
import { AGENT_CLI_RUNNER_INTERNAL_HEADER, handleAgentCliRunnerRequest } from "../src/handler.js"
import type { AgentCliRunnerRuntime } from "../src/handler.js"
import { CLI_PROFILES, parseCliProfileID } from "../src/profiles.js"
import { CliTunnel } from "../src/tunnel.js"
import type { TunnelSocket } from "../src/tunnel.js"

function internalRequest(action: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers)
  headers.set(AGENT_CLI_RUNNER_INTERNAL_HEADER, "1")
  return new Request(`https://agent-cli-runner.internal/__bwf_internal__/${action}`, {
    ...init,
    headers,
  })
}

function makeStubRuntime(calls: Array<string>): AgentCliRunnerRuntime {
  return {
    status: async () => {
      calls.push("status")
      return [
        {
          id: "claude",
          label: CLI_PROFILES.claude.label,
          installed: true,
          authenticated: true,
        },
      ]
    },
    getByo: async () => {
      calls.push("byo:get")
      return { enabled: false, url: null, runners: [] }
    },
    setByo: async (url) => {
      calls.push(`byo:${url ?? "off"}`)
      return { enabled: Boolean(url), url, runners: url ? [url] : [] }
    },
    listModels: async (profile) => {
      calls.push(`models:${profile}`)
      return [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }]
    },
    streamPrompt: async (profile, input) => {
      const toolNames = input.tools?.map((t) => t.name).join(",") ?? ""
      calls.push(
        `stream:${profile}:${input.content}${input.model ? `:${input.model}` : ""}${toolNames ? `:tools=${toolNames}` : ""}`,
      )
      return new Response('event: delta\ndata: {"text":"hi"}\n\nevent: done\ndata: {}\n\n', {
        headers: { "content-type": "text/event-stream" },
      })
    },
    attachPty: async (profile, mode) => {
      calls.push(`pty:${profile}:${mode}`)
      return new Response(null, { status: 200 })
    },
    attachTunnel: async () => {
      calls.push("tunnel")
      return new Response(null, { status: 200 })
    },
    startLogin: async (profile) => {
      calls.push(`login-start:${profile}`)
      return { status: "pending", url: "https://example.com/auth", output: "Open https://example.com/auth" }
    },
    submitLoginInput: async (profile, text) => {
      calls.push(`login-input:${profile}:${text}`)
      return { status: "authenticated", output: "Logged in!" }
    },
    pollLogin: async (profile) => {
      calls.push(`login-poll:${profile}`)
      return { status: "authenticated", output: "Logged in!" }
    },
    snapshotAuth: async () => {
      calls.push("snapshot")
    },
    logout: async (profile) => {
      calls.push(`logout:${profile ?? "all"}`)
    },
    suspend: async () => {
      calls.push("suspend")
    },
    destroy: async () => {
      calls.push("destroy")
    },
  }
}

describe("agent-cli-runner auth crypto", () => {
  test("encrypts and decrypts auth archive bytes round-trip", async () => {
    const plaintext = new TextEncoder().encode("claude-oauth-token-payload")
    const encrypted = await encryptAuthBlob(plaintext, "test-secret-key")
    expect(encrypted.byteLength).toBeGreaterThan(plaintext.byteLength)
    const decrypted = await decryptAuthBlob(encrypted, "test-secret-key")
    expect(new TextDecoder().decode(decrypted)).toBe("claude-oauth-token-payload")
  })

  test("rejects decryption with wrong key or truncated blob", async () => {
    const encrypted = await encryptAuthBlob(new TextEncoder().encode("secret"), "key-a")
    await expect(decryptAuthBlob(encrypted, "key-b")).rejects.toThrow()
    await expect(decryptAuthBlob(new Uint8Array(8), "key-a")).rejects.toThrow("truncated")
  })
})

describe("agent-cli-runner profiles", () => {
  test("recognizes claude, codex, and agy and rejects unknown profiles", () => {
    expect(parseCliProfileID("claude")).toBe("claude")
    expect(parseCliProfileID("codex")).toBe("codex")
    expect(parseCliProfileID("agy")).toBe("agy")
    expect(parseCliProfileID("other")).toBeUndefined()
  })
})

describe("handleAgentCliRunnerRequest", () => {
  test("rejects requests without internal host and header", async () => {
    const calls: Array<string> = []
    const res = await handleAgentCliRunnerRequest(
      makeStubRuntime(calls),
      new Request("https://example.com/__bwf_internal__/status"),
    )
    expect(res.status).toBe(404)
    expect(calls).toEqual([])
  })

  test("routes status, stream (with tools), byo, models, login/pty, and auth lifecycle actions", async () => {
    const calls: Array<string> = []
    const runtime = makeStubRuntime(calls)

    const statusRes = await handleAgentCliRunnerRequest(runtime, internalRequest("status", { method: "GET" }))
    expect(statusRes.status).toBe(200)

    const streamRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/claude/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "hello",
          model: "claude-sonnet-4-6",
          tools: [{ name: "bwf_thread_start", description: "Start a thread", inputSchema: { type: "object" } }],
        }),
      }),
    )
    expect(streamRes.status).toBe(200)

    const byoGetRes = await handleAgentCliRunnerRequest(runtime, internalRequest("byo", { method: "GET" }))
    expect(byoGetRes.status).toBe(200)

    const byoSetRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("byo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://runner.example.com" }),
      }),
    )
    expect(byoSetRes.status).toBe(200)

    const modelsRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/claude/models", { method: "GET" }),
    )
    expect(modelsRes.status).toBe(200)
    expect(await modelsRes.json()).toEqual({ models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] })

    const loginRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/codex/login", { headers: { upgrade: "websocket" } }),
    )
    expect(loginRes.status).toBe(200)

    const ptyRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/agy/pty", { headers: { upgrade: "websocket" } }),
    )
    expect(ptyRes.status).toBe(200)

    const tunnelRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("tunnel", { headers: { upgrade: "websocket" } }),
    )
    expect(tunnelRes.status).toBe(200)

    const loginStartRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/claude/login/start", { method: "POST" }),
    )
    expect(loginStartRes.status).toBe(200)
    expect(await loginStartRes.json()).toMatchObject({ status: "pending", url: "https://example.com/auth" })

    const loginInputRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/claude/login/input", {
        method: "POST",
        body: JSON.stringify({ text: "123456" }),
      }),
    )
    expect(loginInputRes.status).toBe(200)
    expect(await loginInputRes.json()).toMatchObject({ status: "authenticated" })

    const logoutRes = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("auth/logout", {
        method: "POST",
        body: JSON.stringify({ profile: "claude" }),
      }),
    )
    expect(logoutRes.status).toBe(200)

    const badProfile = await handleAgentCliRunnerRequest(
      runtime,
      internalRequest("cli/unknown/models", { method: "GET" }),
    )
    expect(badProfile.status).toBe(400)

    expect(calls).toEqual([
      "status",
      "stream:claude:hello:claude-sonnet-4-6:tools=bwf_thread_start",
      "byo:get",
      "byo:https://runner.example.com",
      "models:claude",
      "pty:codex:login",
      "pty:agy:interactive",
      "tunnel",
      "login-start:claude",
      "login-input:claude:123456",
      "logout:claude",
    ])
  })
})

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function makeFakeTunnelPair() {
  const serverListeners = new Map<string, Array<(event: unknown) => void>>()
  const sentToDesktop: Array<JsonObject> = []
  let readyState = 1

  const serverSocket: TunnelSocket = {
    get readyState() {
      return readyState
    },
    send(data: string) {
      const parsed: unknown = JSON.parse(data)
      if (isJsonObject(parsed)) {
        sentToDesktop.push(parsed)
      }
    },
    close() {
      if (readyState === 3) return
      readyState = 3
      for (const fn of serverListeners.get("close") ?? []) fn({})
    },
    addEventListener(type, listener) {
      const list = serverListeners.get(type) ?? []
      list.push(listener)
      serverListeners.set(type, list)
    },
    accept() {},
  }

  const sendFromDesktop = (payload: JsonObject) => {
    for (const fn of serverListeners.get("message") ?? []) {
      fn({ data: JSON.stringify(payload) })
    }
  }

  return { serverSocket, sentToDesktop, sendFromDesktop }
}

describe("CliTunnel", () => {
  test("forwards JSON status and login requests, replies to pings, and streams SSE chunks with abort", async () => {
    const tunnel = new CliTunnel()
    expect(tunnel.isConnected()).toBe(false)

    const { serverSocket, sentToDesktop, sendFromDesktop } = makeFakeTunnelPair()
    tunnel.attach(serverSocket)
    expect(tunnel.isConnected()).toBe(true)

    // Keepalive ping -> pong
    sendFromDesktop({ type: "ping" })
    expect(sentToDesktop.pop()).toEqual({ type: "pong" })

    // JSON request/response (/status)
    const statusPromise = tunnel.fetch("/status", { method: "GET" })
    const statusReq = sentToDesktop.pop()
    expect(statusReq).toMatchObject({ type: "req", method: "GET", path: "/status" })
    sendFromDesktop({
      type: "res",
      id: statusReq?.id,
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ profiles: [{ id: "claude", installed: true, authenticated: true }] }),
    })
    const statusRes = await statusPromise
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({ profiles: [{ id: "claude", installed: true, authenticated: true }] })

    // Streaming SSE response (/cli/claude/stream)
    const streamPromise = tunnel.fetch("/cli/claude/stream", {
      method: "POST",
      body: JSON.stringify({ content: "ping" }),
    })
    const streamReq = sentToDesktop.pop()
    expect(streamReq).toMatchObject({ type: "req", method: "POST", path: "/cli/claude/stream" })
    sendFromDesktop({ type: "stream_start", id: streamReq?.id, status: 200, contentType: "text/event-stream" })
    const streamRes = await streamPromise
    expect(streamRes.status).toBe(200)
    sendFromDesktop({ type: "stream_chunk", id: streamReq?.id, chunk: 'event: delta\ndata: {"text":"hello "}\n\n' })
    sendFromDesktop({
      type: "stream_chunk",
      id: streamReq?.id,
      chunk: 'event: delta\ndata: {"text":"from laptop"}\n\n',
    })
    sendFromDesktop({ type: "stream_chunk", id: streamReq?.id, chunk: "event: done\ndata: {}\n\n" })
    sendFromDesktop({ type: "stream_end", id: streamReq?.id })
    expect(await streamRes.text()).toBe(
      'event: delta\ndata: {"text":"hello "}\n\nevent: delta\ndata: {"text":"from laptop"}\n\nevent: done\ndata: {}\n\n',
    )

    // Abort propagation
    const ac = new AbortController()
    const abortPromise = tunnel.fetch("/cli/codex/stream", { method: "POST", body: "{}", signal: ac.signal })
    const abortReq = sentToDesktop.pop()
    ac.abort()
    await expect(abortPromise).rejects.toThrow("aborted")
    expect(sentToDesktop.pop()).toEqual({ type: "abort", id: abortReq?.id })

    // Disconnect clears connection state
    serverSocket.close()
    expect(tunnel.isConnected()).toBe(false)
  })

  test("keeps multiple members connected simultaneously, routes to active user, and falls back to logged-in peer", async () => {
    const tunnel = new CliTunnel()
    const alice = makeFakeTunnelPair()
    const bob = makeFakeTunnelPair()

    tunnel.attach(alice.serverSocket, { userID: "user_alice", name: "Alice" })
    tunnel.attach(bob.serverSocket, { userID: "user_bob", name: "Bob" })

    // Neither member kicks the other off.
    expect(alice.serverSocket.readyState).toBe(1)
    expect(bob.serverSocket.readyState).toBe(1)
    expect(tunnel.connectedUsers()).toEqual(["user_alice", "user_bob"])

    // Alice has no claude installed; Bob is signed into claude.
    alice.sendFromDesktop({
      type: "hello",
      client: "bwf-desktop",
      profiles: [{ id: "claude", label: "Claude Code (Sub)", installed: false, authenticated: false }],
    })
    bob.sendFromDesktop({
      type: "hello",
      client: "bwf-desktop",
      profiles: [{ id: "claude", label: "Claude Code (Sub)", installed: true, authenticated: true }],
    })

    // Prompt from Alice automatically proxies through Bob's connected laptop because Alice lacks claude.
    const fromAlice = tunnel.fetch("/cli/claude/stream", {
      method: "POST",
      body: JSON.stringify({ content: "hi" }),
      userID: "user_alice",
      profile: "claude",
    })
    expect(alice.sentToDesktop.length).toBe(0)
    const bobReq = bob.sentToDesktop.pop()
    expect(bobReq).toMatchObject({ type: "req", method: "POST", path: "/cli/claude/stream" })
    bob.sendFromDesktop({ type: "stream_start", id: bobReq?.id, status: 200, contentType: "text/event-stream" })
    const res = await fromAlice
    bob.sendFromDesktop({ type: "stream_chunk", id: bobReq?.id, chunk: 'event: delta\ndata: {"text":"from bob"}\n\n' })
    bob.sendFromDesktop({ type: "stream_end", id: bobReq?.id })
    expect(await res.text()).toBe('event: delta\ndata: {"text":"from bob"}\n\n')

    // Merged status sees claude ready across the space with Bob's name.
    const statusPromise = tunnel.mergedStatus("user_alice")
    const aStatus = alice.sentToDesktop.pop()
    const bStatus = bob.sentToDesktop.pop()
    alice.sendFromDesktop({
      type: "res",
      id: aStatus?.id,
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profiles: [{ id: "claude", label: "Claude Code (Sub)", installed: false, authenticated: false }],
      }),
    })
    bob.sendFromDesktop({
      type: "res",
      id: bStatus?.id,
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        profiles: [{ id: "claude", label: "Claude Code (Sub)", installed: true, authenticated: true }],
      }),
    })
    const merged = await statusPromise
    expect(merged).toEqual([
      {
        id: "claude",
        label: "Claude Code (Sub)",
        installed: true,
        authenticated: true,
        owner: "Bob",
      },
    ])
  })

  test("keeps multiple devices for the same user connected without kicking each other off", () => {
    const tunnel = new CliTunnel()
    const laptop = makeFakeTunnelPair()
    const workstation = makeFakeTunnelPair()

    tunnel.attach(laptop.serverSocket, { userID: "user_zack", name: "Zack" })
    tunnel.attach(workstation.serverSocket, { userID: "user_zack", name: "Zack" })

    expect(laptop.serverSocket.readyState).toBe(1)
    expect(workstation.serverSocket.readyState).toBe(1)
    expect(tunnel.connectedUsers()).toEqual(["user_zack"])

    laptop.serverSocket.close()
    expect(tunnel.isConnected("user_zack")).toBe(true)

    workstation.serverSocket.close()
    expect(tunnel.isConnected("user_zack")).toBe(false)
  })

  test("routes container HTTP CONNECT traffic through an egress-only laptop peer without executing CLIs locally", async () => {
    const tunnel = new CliTunnel()
    const laptop = makeFakeTunnelPair()
    tunnel.attach(laptop.serverSocket, { userID: "user_zack", name: "Zack" })
    laptop.sendFromDesktop({
      type: "hello",
      client: "bwf-desktop",
      egress: true,
      cliExec: false,
      profiles: [{ id: "agy", label: "Antigravity (Sub)", installed: true, authenticated: true }],
    })

    expect(tunnel.isConnected("user_zack")).toBe(true)
    expect(tunnel.hasEgress("user_zack")).toBe(true)
    expect(tunnel.hasCliExec("user_zack")).toBe(false)
    await expect(
      tunnel.fetch("/cli/agy/stream", { method: "POST", body: "{}", userID: "user_zack", profile: "agy" }),
    ).rejects.toThrow("not connected")

    // Spin up a loopback echo target server simulating an upstream API endpoint.
    const echoServer = createServer((sock) => {
      sock.on("data", (chunk) => {
        const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        sock.write(`echo:${text}`)
      })
    })
    await new Promise<void>((resolve) => {
      echoServer.listen(0, "127.0.0.1", () => resolve())
    })
    const echoAddr = echoServer.address()
    const echoPort = echoAddr && typeof echoAddr === "object" ? echoAddr.port : 0
    expect(echoPort).toBeGreaterThan(0)

    const proxy = new ContainerEgressProxy()
    const proxyPort = await proxy.listen(0)

    // Wire ContainerEgressProxy <-> CliTunnel via an in-memory WebSocket bridge pair.
    const bridgeListeners = new Map<string, Array<(event: unknown) => void>>()
    let bridgeState = 1
    const bridgeSideForProxy = {
      get readyState() {
        return bridgeState
      },
      send(data: string) {
        for (const fn of bridgeListeners.get("message") ?? []) fn({ data })
      },
      close() {
        bridgeState = 3
        for (const fn of bridgeListeners.get("close") ?? []) fn({})
      },
    }
    const bridgeSideForTunnel: TunnelSocket = {
      get readyState() {
        return bridgeState
      },
      send(data: string) {
        proxy.handleBridgeMessage(bridgeSideForProxy, data)
      },
      close() {
        bridgeState = 3
        proxy.detachBridge(bridgeSideForProxy)
      },
      addEventListener(type, listener) {
        const list = bridgeListeners.get(type) ?? []
        list.push(listener)
        bridgeListeners.set(type, list)
      },
      accept() {},
    }

    proxy.attachBridge(bridgeSideForProxy)
    tunnel.attachEgressBridge(bridgeSideForTunnel, "user_zack")
    expect(proxy.proxyUrl()).toBe(`http://127.0.0.1:${proxyPort}`)

    // Intercept laptop-bound tcp_* frames and dial the local echo server.
    const laptopSockets = new Map<string, ReturnType<typeof createConnection>>()
    const origSend = laptop.serverSocket.send
    laptop.serverSocket.send = (data: string) => {
      origSend(data)
      const raw: unknown = JSON.parse(data)
      if (typeof raw !== "object" || raw === null) return
      const frame = raw as {
        readonly type?: unknown
        readonly id?: unknown
        readonly host?: unknown
        readonly port?: unknown
        readonly data?: unknown
      }
      if (
        frame.type === "tcp_open" &&
        typeof frame.id === "string" &&
        typeof frame.host === "string" &&
        typeof frame.port === "number"
      ) {
        const connID = frame.id
        const upstream = createConnection({ host: frame.host, port: frame.port }, () => {
          laptop.sendFromDesktop({ type: "tcp_opened", id: connID })
        })
        upstream.on("data", (chunk) => {
          const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)
          laptop.sendFromDesktop({
            type: "tcp_data",
            id: connID,
            data: btoa(String.fromCharCode(...bytes)),
          })
        })
        upstream.on("close", () => {
          laptopSockets.delete(connID)
          laptop.sendFromDesktop({ type: "tcp_close", id: connID })
        })
        laptopSockets.set(connID, upstream)
      } else if (frame.type === "tcp_data" && typeof frame.id === "string" && typeof frame.data === "string") {
        const binary = atob(frame.data)
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
        laptopSockets.get(frame.id)?.write(bytes)
      } else if (frame.type === "tcp_close" && typeof frame.id === "string") {
        laptopSockets.get(frame.id)?.destroy()
        laptopSockets.delete(frame.id)
      }
    }

    // Issue an HTTP CONNECT through the container proxy and verify round-trip bytes.
    const responseText = await new Promise<string>((resolve, reject) => {
      const client = createConnection({ host: "127.0.0.1", port: proxyPort }, () => {
        client.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`)
      })
      let received = ""
      let established = false
      client.on("data", (chunk) => {
        received += chunk.toString("utf8")
        if (!established && received.includes("200 Connection Established\r\n\r\n")) {
          established = true
          received = received.slice(received.indexOf("\r\n\r\n") + 4)
          client.write("hello-via-laptop")
        }
        if (established && received.includes("echo:hello-via-laptop")) {
          client.end()
          resolve(received)
        }
      })
      client.on("error", reject)
    })

    expect(responseText).toBe("echo:hello-via-laptop")

    proxy.close()
    echoServer.close()
  })
})
