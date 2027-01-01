import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MemberGate } from "@bwf/core/gateway/member-gate"
import { openWebSocket } from "@bwf/core/sandbox/bun-ws"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { Tenant } from "@bwf/schema/tenant"
import { Workspace } from "@opencode/schema/workspace"
import type { EnvironmentDriver } from "@opencode/sdk/environment/effect"
import { Effect, Fiber, Redacted, Stream } from "effect"
import type { Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { DurableObjectBinding, R2BucketBinding } from "../src/adapters.js"
import { TenantOpenCodeDO, WORKSPACE_SESSION_PATH } from "../src/index.js"
import type { TenantOpenCodeBootContext } from "../src/index.js"
import { endWhenReplaced } from "../src/live-stream.js"
import { tenantLog } from "../src/logging.js"
import { makeWorkspaceProvider } from "../src/sandbox-provider.js"

function fakeDurableObjectId(name: string): DurableObjectId {
  return {
    name,
    toString: () => name,
    equals: (other: DurableObjectId) => other.toString() === name,
  }
}

const noopSaveBinding = () => Effect.void

function heartbeats(storage: { put: () => Promise<void>; sync: () => Promise<void> }) {
  const source = new TransformStream<Uint8Array, Uint8Array>()
  const writer = source.writable.getWriter()
  const body = endWhenReplaced(
    new Response(source.readable, { headers: { "content-type": "text/event-stream" } }),
    storage,
  ).body
  if (!body) throw new Error("Expected stream body")
  const reader = body.getReader()
  return {
    beat: () => {
      writer.write(new TextEncoder().encode(": heartbeat\n\n")).catch(() => {})
      return reader.read()
    },
  }
}

function memoryR2(): R2BucketBinding {
  const map = new Map<string, { readonly bytes: Uint8Array; readonly contentType?: string }>()
  return {
    put: async (key, value, options) => {
      const bytes = ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value)
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      map.set(key, { bytes: copy, contentType: options?.httpMetadata?.contentType })
      return { key, size: copy.byteLength, httpMetadata: options?.httpMetadata }
    },
    get: async (key) => {
      const entry = map.get(key)
      if (!entry) return null
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : undefined,
        arrayBuffer: async () => entry.bytes.slice().buffer,
      }
    },
    head: async (key) => {
      const entry = map.get(key)
      if (!entry) return null
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : undefined,
      }
    },
    delete: async (key) => {
      map.delete(key)
    },
  }
}

/** Stand-in for the `AppSandboxDO` namespace that passes its internal control routes to a real sandbox daemon. */
function fakeSandboxNamespace(port = 0): {
  readonly binding: DurableObjectBinding
  readonly calls: Array<{ id: string; path: string }>
} {
  const calls: Array<{ id: string; path: string }> = []
  const headers = { "x-bwf-daemon-secret": SECRET }
  return {
    calls,
    binding: {
      idFromName: fakeDurableObjectId,
      get: (id) => ({
        fetch: async (request) => {
          const action = new URL(request.url).pathname.replace("/__bwf_internal__/", "")
          calls.push({ id: String(id), path: action })
          if (["ensure", "suspend", "destroy"].includes(action)) return Response.json({ ok: true })
          if (action === "exec/attach") {
            const socket = openWebSocket(`ws://localhost:${port}/exec/attach`, headers)
            await new Promise<void>((resolve) => {
              socket.addEventListener("open", () => resolve())
            })
            // Bun's client has no `accept`: it delivers messages from the start.
            const res = new Response(null, { status: 200 })
            Object.defineProperty(res, "webSocket", { value: Object.assign(socket, { accept: () => {} }) })
            return res
          }
          const response = await fetch(`http://localhost:${port}/${action}`, {
            method: "POST",
            headers,
            body: await request.text(),
          })
          // The object answers 404 for a path that is not a regular file.
          const body = await response.json<{ readonly contentBase64?: string | null }>()
          return Response.json(body, { status: body.contentBase64 === null ? 404 : response.status })
        },
      }),
    },
  }
}

const SECRET = "test-secret"

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

function memoryStorage() {
  const values = new Map<string, MemberGate.StorageValue>()
  return {
    values,
    get: async (key: string): Promise<MemberGate.StorageValue | undefined> => values.get(key),
    put: async (key: string, value: MemberGate.StorageValue) => void values.set(key, value),
    delete: async (key: string) => values.delete(key),
    sync: async () => {},
  }
}

describe("@bwf/ai", () => {
  test("boots once per tenant, wires tenant-scoped R2 blobs and AppSandbox, and forwards fetch and alarm", async () => {
    const tenantID = Tenant.ID.make("ten_alpha1")
    const sandboxNs = fakeSandboxNamespace()
    const r2 = memoryR2()
    let bootCount = 0
    let alarmCount = 0
    const deleted: Array<unknown> = []
    const located: Array<string | null> = []
    let capturedBoot: TenantOpenCodeBootContext | undefined

    const doInstance = new TenantOpenCodeDO(
      {
        id: { name: tenantID, toString: () => tenantID },
        storage: memoryStorage(),
        blockConcurrencyWhile: (fn) => fn(),
      },
      {
        OPENCODE_TENANT: sandboxNs.binding,
        APP_SANDBOX: sandboxNs.binding,
        TENANT_BLOBS: r2,
      },
      async (bootCtx) => {
        bootCount++
        capturedBoot = bootCtx
        return {
          fetch: async (request) => {
            located.push(request.headers.get("x-opencode-workspace"))
            return new Response(`opencode:${bootCtx.tenantID}:${new URL(request.url).pathname}`)
          },
          sessionWorkspace: async () => undefined,
          directoryWorkspace: async (directory) => (directory === "/workspace" ? "wrk_legacy" : undefined),
          alarm: async () => {
            alarmCount++
          },
          webSocketMessage: () => {},
          webSocketClose: () => {},
          webSocketError: () => {},
          createWorkspaceSession: async ({ workspaceID, title }) => `ses:${workspaceID}:${title}`,
          deleteWorkspaceSession: async (input) => {
            deleted.push(input)
          },
        }
      },
    )

    const res = await doInstance.fetch(
      new Request("https://opencode.internal/api/session", { headers: { "x-bwf-tenant-id": tenantID } }),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(`opencode:${tenantID}:/api/session`)
    expect(bootCount).toBe(1)

    const change = (id: string, phase: string, deadline = Date.now() + MemberGate.prepareTimeout) =>
      doInstance.fetch(
        new Request("https://opencode.internal/__bwf_internal__/member-events", {
          method: "DELETE",
          headers: {
            "x-bwf-user-id": "usr_ben",
            "x-bwf-member-change": id,
            "x-bwf-member-phase": phase,
            [MemberGate.deadlineHeader]: String(deadline),
          },
        }),
      )
    const open = (user: string) =>
      doInstance.fetch(new Request("https://opencode.internal/api/event", { headers: { "x-bwf-user-id": user } }))
    expect((await change("one", "prepare")).status).toBe(204)
    expect((await change("one", "prepare")).status).toBe(204)
    expect((await change("two", "prepare")).status).toBe(409)
    expect((await open("usr_ben")).status).toBe(503)
    expect((await open("usr_alice")).status).toBe(200)
    expect((await change("one", "abort")).status).toBe(204)
    expect((await open("usr_ben")).status).toBe(200)
    expect((await change("two", "prepare")).status).toBe(204)
    expect((await change("one", "commit")).status).toBe(204)
    expect((await open("usr_ben")).status).toBe(503)
    expect((await change("two", "commit")).status).toBe(204)
    expect((await open("usr_ben")).status).toBe(200)
    expect((await change("three", "unknown")).status).toBe(400)
    const start = Date.now()
    setSystemTime(start)
    try {
      expect((await change("three", "prepare")).headers.get(MemberGate.header)).toBe("three")
      setSystemTime(start + MemberGate.lifetime / 2)
      expect((await open("usr_ben")).status).toBe(503)
      setSystemTime(start + MemberGate.lifetime * 2)
      expect((await open("usr_ben")).status).toBe(200)
      expect((await change("late", "abort")).status).toBe(204)
      expect((await change("late", "prepare", start + MemberGate.prepareTimeout)).status).toBe(408)
      expect((await open("usr_ben")).status).toBe(200)
      expect((await change("four", "prepare")).status).toBe(204)
      expect((await change("three", "abort")).status).toBe(204)
      expect((await open("usr_ben")).status).toBe(503)
      expect((await change("four", "commit")).status).toBe(204)
    } finally {
      setSystemTime()
    }

    // A location is only a directory, so the object names the channel's workspace, whatever the client claims.
    located.length = 0
    const workspaceID = `wrk_${"a1".repeat(13)}`
    const list = (directory: string, headers: Record<string, string> = {}) =>
      doInstance.fetch(
        new Request(
          `https://opencode.internal/api/location?${new URLSearchParams({ "location[directory]": directory })}`,
          { headers: { "x-bwf-tenant-id": tenantID, ...headers } },
        ),
      )
    await list(AgentSandbox.directory(workspaceID))
    await list(`${AgentSandbox.directory(workspaceID)}/src`)
    await list("/workspace")
    await list("/elsewhere", { "x-opencode-workspace": "wrk_forged" })
    await list("", { "x-opencode-directory": encodeURIComponent(AgentSandbox.directory(workspaceID)) })
    expect(located).toEqual([workspaceID, workspaceID, "wrk_legacy", null, workspaceID])

    await doInstance.alarm()
    expect(alarmCount).toBe(1)

    if (!capturedBoot) throw new Error("Expected TenantOpenCodeDO boot context.")
    const staged = await Effect.runPromise(
      capturedBoot.blobs.stage(tenantID, new TextEncoder().encode("screenshot-bytes"), { contentType: "image/png" }),
    )
    expect(staged.key).toStartWith(`${tenantID}/blobs/`)

    expect(capturedBoot.sandboxes).toBe(sandboxNs.binding)

    const created = await doInstance.fetch(
      new Request(`https://opencode.internal${WORKSPACE_SESSION_PATH}`, {
        method: "POST",
        headers: { "x-bwf-tenant-id": tenantID },
        body: JSON.stringify({ workspaceID: "wrk_app1", title: "Site" }),
      }),
    )
    expect(await created.json()).toEqual({ id: "ses:wrk_app1:Site" })

    const removed = await doInstance.fetch(
      new Request(`https://opencode.internal${WORKSPACE_SESSION_PATH}`, {
        method: "DELETE",
        headers: { "x-bwf-tenant-id": tenantID },
        body: JSON.stringify({ workspaceID: "wrk_app1", sessionID: "ses_app1" }),
      }),
    )
    expect(removed.status).toBe(200)
    expect(deleted).toEqual([{ workspaceID: "wrk_app1", sessionID: "ses_app1" }])

    const invalid = await doInstance.fetch(
      new Request(`https://opencode.internal${WORKSPACE_SESSION_PATH}`, {
        method: "POST",
        headers: { "x-bwf-tenant-id": tenantID },
        body: JSON.stringify({ workspaceID: "wrk-not-upstream", title: "Site" }),
      }),
    )
    expect(invalid.status).toBe(400)
  })

  test("creates, connects, suspends and destroys the app's sandbox object", async () => {
    const tenantID = Tenant.ID.make("ten_alpha1")
    const workspaceID = Workspace.ID.make("wrk_site1")
    const sandboxNs = fakeSandboxNamespace()
    const provider = makeWorkspaceProvider(tenantID, sandboxNs.binding)
    const sandboxID = AgentSandbox.sandboxID(tenantID, workspaceID)
    const created = await run(provider.create({ workspaceID }))
    expect(created).toEqual({ binding: { sandboxID } })
    await run(provider.connect({ workspaceID, binding: { sandboxID }, saveBinding: noopSaveBinding }))
    await run(provider.suspendForIdle({ workspaceID, binding: { sandboxID }, saveBinding: noopSaveBinding }))
    await run(provider.destroy({ workspaceID, binding: null }))
    expect(sandboxNs.calls).toEqual(["ensure", "ensure", "suspend", "destroy"].map((path) => ({ id: sandboxID, path })))
  })
})

describe("sandbox driver", () => {
  let root: string
  let daemonProc: ReturnType<typeof Bun.spawn>
  let driver: EnvironmentDriver.Driver

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "bwf-sandbox-driver-"))
    const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") })
    const port = probe.port ?? 0
    await probe.stop(true)
    const daemonScript = path.resolve(import.meta.dir, "../../app-sandbox/container/daemon.ts")
    daemonProc = Bun.spawn([process.execPath, daemonScript], {
      env: {
        ...process.env,
        BWF_SANDBOX_ROOT: root,
        BWF_DAEMON_SECRET: SECRET,
        BWF_SANDBOX_PORT: String(port),
      },
      stdout: "ignore",
      stderr: "pipe",
    })
    const deadline = Date.now() + 5_000
    let ready = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Authorization: `Bearer ${SECRET}` },
        })
        if (res.ok) {
          ready = true
          break
        }
      } catch {
        // Daemon is still binding its listener.
      }
      await Bun.sleep(25)
    }
    if (!ready) throw new Error("Timed out waiting for sandbox control daemon to become healthy")
    const workspaceID = Workspace.ID.make("wrk_site1")
    const provider = makeWorkspaceProvider(Tenant.ID.make("ten_alpha1"), fakeSandboxNamespace(port).binding)
    driver = await run(provider.connect({ workspaceID, binding: {}, saveBinding: () => Effect.void }))
  })

  afterAll(async () => {
    daemonProc.kill()
    await daemonProc.exited
    await rm(root, { recursive: true, force: true })
  })

  const sh = (script: string, options: ChildProcess.CommandOptions = {}) =>
    ChildProcess.make("sh", ["-c", script], { cwd: root, ...options })
  // An ended process stays listed as a zombie (Z) until its parent collects it.
  const alive = async (file: string) => {
    const pid = (await Bun.file(path.join(root, file)).text()).trim()
    return /^[^Z\s]/u.test(await Bun.$`ps -o stat= -p ${pid}`.nothrow().text())
  }

  test("reads and writes files, by range and by kind", async () => {
    const files = driver.overrides!
    const file = path.join(root, "app.ts")
    await run(files.write!(file, new TextEncoder().encode("export const ready = true")))
    const whole = await run(files.read!(file))
    expect(new TextDecoder().decode(whole.bytes)).toBe("export const ready = true")
    const part = await run(files.read!(file, { offset: 7, length: 5 }))
    expect(new TextDecoder().decode(part.bytes)).toBe("const")
    // A range still reports the whole file, which is how a command's growing output is followed.
    expect(part.info.size).toBe(25)
    expect(await run(files.stat!(file))).toMatchObject({ type: "file", size: 25 })

    const missing = path.join(root, "missing.ts")
    expect(await run(Effect.flip(files.read!(missing)))).toMatchObject({ _tag: "Environment.NotFound" })
    expect(await run(Effect.flip(files.stat!(missing)))).toMatchObject({ _tag: "Environment.NotFound" })
    // The read tool lists a directory only when `read` reports it as one.
    expect(await run(Effect.flip(files.read!(root)))).toMatchObject({
      _tag: "Environment.WrongKind",
      actual: "directory",
    })
  })

  test("streams output while the command runs, then reports its exit code", async () => {
    const result = await run(
      Effect.gen(function* () {
        const handle = yield* driver.spawner.spawn(sh("echo first; while [ ! -e go ]; do sleep 0.05; done; exit 3"))
        const first = yield* handle.stdout.pipe(Stream.decodeText(), Stream.take(1), Stream.mkString)
        const running = yield* handle.isRunning
        yield* Effect.promise(() => Bun.write(path.join(root, "go"), ""))
        return { first, running, code: yield* handle.exitCode }
      }),
    )
    expect(result).toEqual({ first: "first\n", running: true, code: ChildProcessSpawner.ExitCode(3) })
  })

  test("passes input and keeps large output whole", async () => {
    const input = new Uint8Array(3 * 1024 * 1024).fill(97)
    const output = await run(driver.spawner.string(sh("cat", { stdin: Stream.make(input) })))
    expect(output.length).toBe(input.byteLength)
  })

  test("stops a command and what it started, by force when it ignores the signal", async () => {
    const error = await run(
      Effect.gen(function* () {
        const handle = yield* driver.spawner.spawn(
          sh("trap '' TERM; echo $$ > parent; sh -c 'echo $$ > child; sleep 60'; sleep 60"),
        )
        while (!existsSync(path.join(root, "child"))) yield* Effect.sleep("20 millis")
        yield* handle.kill({ killSignal: "SIGTERM", forceKillAfter: "200 millis" })
        return yield* Effect.flip(handle.exitCode)
      }),
    )
    expect(error.cause).toMatchObject({ signal: "SIGKILL" })
    expect(await alive("parent")).toBe(false)
    expect(await alive("child")).toBe(false)
  })

  test("stops the command when the agent is interrupted", async () => {
    const fiber = Effect.runFork(Effect.scoped(driver.spawner.exitCode(sh("echo $$ > interrupted; exec sleep 60"))))
    while (!(await Bun.file(path.join(root, "interrupted")).exists())) await Bun.sleep(20)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(await alive("interrupted")).toBe(false)
  })

  test("finishes when a process left in the background holds the output open", async () => {
    const output = await run(driver.spawner.string(sh("echo ready; sleep 30 & echo $! > background")))
    expect(output).toBe("ready\n")
    expect(await alive("background")).toBe(true)
    process.kill(Number(await Bun.file(path.join(root, "background")).text()))
  })
})

describe("tenantLog", () => {
  test("writes an entry to the console with its error text and without redacted values", () => {
    const error = spyOn(console, "error").mockImplementation(() => {})
    tenantLog("ten_test").emit({
      level: "error",
      message: "client MCP attach failed",
      attributes: { name: "rune", error: new Error("handshake refused"), token: Redacted.make("s3cret") },
      cause: new Error("socket closed"),
    })
    const written = JSON.stringify(error.mock.calls)
    error.mockRestore()

    expect(written).toContain("client MCP attach failed")
    expect(written).toContain("ten_test")
    expect(written).toContain("handshake refused")
    expect(written).toContain("socket closed")
    expect(written).not.toContain("s3cret")
  })
})

describe("endWhenReplaced", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("keeps the stream open while this instance is current, and drops it once replaced", async () => {
    const start = new Date("2026-12-21T20:00:00Z").getTime()
    setSystemTime(start)
    let replaced = false
    let writes = 0
    const stream = heartbeats({
      put: async () => {
        writes++
        if (replaced) throw new Error("Durable Object reset because its code was updated.")
      },
      sync: async () => {},
    })

    expect((await stream.beat()).done).toBe(false)
    expect(writes).toBe(0)
    setSystemTime(start + 15_000)
    expect((await stream.beat()).done).toBe(false)
    expect(writes).toBe(1)

    replaced = true
    setSystemTime(start + 30_000)
    await expect(stream.beat()).rejects.toThrow("its code was updated")
  })

  test("leaves other responses untouched", () => {
    const response = Response.json({ ok: true })
    expect(endWhenReplaced(response, { put: async () => {}, sync: async () => {} })).toBe(response)
  })
})
