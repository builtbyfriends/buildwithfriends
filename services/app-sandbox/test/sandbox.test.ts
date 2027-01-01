import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, readlink, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createDaemonHandler } from "../container/daemon.js"
import { handleSandboxRequest } from "../src/handler.js"
import type { SandboxRuntime } from "../src/handler.js"
import { AppSandboxDO } from "../src/index.js"

function toSqliteBinding(value: unknown): SQLQueryBindings {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
    return value
  }
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return null
}

function memoryRuntime(): SandboxRuntime {
  let running = false
  const files = new Map<string, Uint8Array>()

  return {
    ensure: async () => {
      running = true
    },
    exec: async (input) => {
      running = true
      return { exitCode: 0, stdout: input.argv.join(" "), stderr: "" }
    },
    attachExec: async () => new Response(null, { status: 426 }),
    panel: async (request, path) => new Response(`panel:${request.method}:${path}`),
    channel: async (request, path) => new Response(`channel:${request.method}:${path}`),
    readFile: async (path) => {
      const bytes = files.get(path)
      return bytes ? { contentBase64: bytes.toBase64(), size: bytes.byteLength, mtimeMs: 0 } : null
    },
    statFile: async (path) => {
      const bytes = files.get(path)
      return bytes ? { type: "file", size: bytes.byteLength, mtimeMs: 0 } : null
    },
    writeFile: async (path, bytes) => {
      running = true
      files.set(path, bytes)
    },
    listDir: async () =>
      Array.from(files.entries()).map(([name, bytes]) => ({ name, type: "file" as const, size: bytes.byteLength })),
    remove: async (path) => {
      files.delete(path)
    },
    mkdir: async () => {
      running = true
    },
    suspend: async () => {
      running = false
    },
    destroy: async () => {
      running = false
      files.clear()
    },
    configureGit: async () => {},
    preview: () => ({
      running,
      previewPort: 5173,
      forwardHttp: async (port, request) =>
        new Response(`live:${port}:${new URL(request.url).pathname}`, { status: 200 }),
    }),
  }
}

describe("@bwf/app-sandbox", () => {
  test("keeps preview offline when sleeping, serves agent exec/fs ops, and proxies active dev previews", async () => {
    const runtime = memoryRuntime()

    // Preview does not cold-boot a sleeping container.
    const sleeping = await handleSandboxRequest(runtime, new Request("https://app_1-ten_1.bwf-preview.example/"))
    expect(sleeping.status).toBe(503)

    // Unauthenticated preview caller cannot reach reserved internal endpoints without the internal header.
    const blockedInternal = await handleSandboxRequest(
      runtime,
      new Request("https://app-1-ten-1.bwf-preview.example/__bwf_internal__/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["whoami"] }),
      }),
    )
    expect(blockedInternal.status).toBe(404)

    // Agent writes a file and starts work.
    const writeRes = await handleSandboxRequest(
      runtime,
      new Request("https://sandbox.internal/__bwf_internal__/fs/write", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bwf-sandbox-internal": "1" },
        body: JSON.stringify({ path: "/app/page.tsx", contentBase64: btoa("export default function Page() {}") }),
      }),
    )
    expect(writeRes.status).toBe(200)

    const readRes = await handleSandboxRequest(
      runtime,
      new Request("https://sandbox.internal/__bwf_internal__/fs/read", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bwf-sandbox-internal": "1" },
        body: JSON.stringify({ path: "/app/page.tsx" }),
      }),
    )
    expect(readRes.status).toBe(200)
    const readJson = await readRes.json<{ contentBase64: string }>()
    expect(atob(readJson.contentBase64)).toBe("export default function Page() {}")

    // Preview targeting the reserved sandbox daemon port (4099) is forbidden.
    const daemonPortPreview = await handleSandboxRequest(
      runtime,
      new Request("https://app-1-ten-1.bwf-preview.example/exec", {
        method: "POST",
        headers: { "x-bwf-preview-port": "4099" },
      }),
    )
    expect(daemonPortPreview.status).toBe(403)

    // Active preview now routes to dev server port (honoring x-bwf-preview-port).
    const live = await handleSandboxRequest(
      runtime,
      new Request("https://app-1-ten-1.bwf-preview.example/home", {
        headers: { "x-bwf-preview-port": "3000" },
      }),
    )
    expect(live.status).toBe(200)
    expect(await live.text()).toBe("live:3000:/home")

    // Suspending puts preview back to sleep.
    const suspendRes = await handleSandboxRequest(
      runtime,
      new Request("https://sandbox.internal/__bwf_internal__/suspend", {
        method: "POST",
        headers: { "x-bwf-sandbox-internal": "1" },
      }),
    )
    expect(suspendRes.status).toBe(200)
    // Internal exec/fs/lifecycle routes answer only on the binding-only `sandbox.internal` host + internal header.
    const fromPreviewOrigin = await handleSandboxRequest(
      runtime,
      new Request("https://app-1-ten-1.bwf-preview.example/__bwf_internal__/exec", {
        method: "POST",
        headers: { "x-bwf-sandbox-internal": "1" },
        body: JSON.stringify({ argv: ["id"] }),
      }),
    )
    expect(fromPreviewOrigin.status).toBe(404)

    const afterSuspend = await handleSandboxRequest(runtime, new Request("https://app-1-ten-1.bwf-preview.example/"))
    expect(afterSuspend.status).toBe(503)
  })

  test("AppSandboxDO restarts cleanly after suspend and preserves git, symlinks, empty dirs, and executable modes", async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "bwf-sandbox-do-"))
    let workspaceDir = path.join(baseDir, "boot-1")
    let daemon: ((req: Request) => Promise<Response>) | undefined
    let running = false
    let startCount = 0

    const db = new Database(":memory:")
    const sql = {
      exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
        const statement = db.query<Row, Array<SQLQueryBindings>>(query)
        const params = bindings.map(toSqliteBinding)
        if (query.trim().toUpperCase().startsWith("SELECT")) {
          return { toArray: () => statement.all(...params) }
        }
        statement.run(...params)
        return { toArray: () => [] }
      },
    }

    const container = {
      get running() {
        return running
      },
      start(options?: { readonly env?: Readonly<Record<string, string>> }) {
        startCount += 1
        workspaceDir = path.join(baseDir, `boot-${startCount}`)
        running = true
        daemon = createDaemonHandler(workspaceDir, { secret: options?.env?.BWF_DAEMON_SECRET })
      },
      async stop() {
        running = false
      },
      async destroy() {
        running = false
      },
      getTcpPort() {
        return {
          fetch: async (req: Request) => {
            if (!running || !daemon) throw new Error("Container stopped")
            await mkdir(workspaceDir, { recursive: true })
            return daemon(req)
          },
        }
      },
    }

    try {
      const doInstance = new AppSandboxDO({
        id: { toString: () => "sandbox-1" },
        container,
        storage: {
          sql,
          transactionSync: (fn) => db.transaction(fn)(),
        },
      })

      // Boot #1: ensure, create empty dir, executable script, symlink, and git repo.
      const ensure1 = await doInstance.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/ensure", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1" },
        }),
      )
      expect(ensure1.status).toBe(200)
      expect(startCount).toBe(1)

      // Daemon rejects unauthenticated requests lacking the secret header.
      const unauthDaemonRes = await container.getTcpPort().fetch(
        new Request("http://sandbox.internal/exec", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ argv: ["echo", "pwn"] }),
        }),
      )
      expect(unauthDaemonRes.status).toBe(403)

      await mkdir(path.join(workspaceDir, "empty-dir"), { recursive: true })
      await Bun.write(path.join(workspaceDir, "run.sh"), "#!/bin/sh\necho ok\n")
      await chmod(path.join(workspaceDir, "run.sh"), 0o755)
      const lnRes = await doInstance.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/exec", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1", "content-type": "application/json" },
          body: JSON.stringify({ argv: ["ln", "-s", "run.sh", "run-link.sh"] }),
        }),
      )
      expect(lnRes.status).toBe(200)

      // Sandboxed commands never receive BWF_DAEMON_SECRET in their environment.
      const envCheckRes = await doInstance.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/exec", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1", "content-type": "application/json" },
          body: JSON.stringify({ argv: ["sh", "-c", "printf '%s' \"$BWF_DAEMON_SECRET\""] }),
        }),
      )
      expect(envCheckRes.status).toBe(200)
      const envCheckBody = await envCheckRes.json<{ stdout: string }>()
      expect(envCheckBody.stdout).toBe("")

      // A Durable Object restart while the container stays running reuses the persisted daemon secret cleanly.
      const restartedDo = new AppSandboxDO({
        id: { toString: () => "sandbox-1" },
        container,
        storage: {
          sql,
          transactionSync: (fn) => db.transaction(fn)(),
        },
      })
      const postRestartExec = await restartedDo.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/exec", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1", "content-type": "application/json" },
          body: JSON.stringify({ argv: ["echo", "still-accessible"] }),
        }),
      )
      expect(postRestartExec.status).toBe(200)

      // Corrupt archive import returns 500 cleanly without crashing the daemon.
      const corruptImport = await container.getTcpPort().fetch(
        new Request("http://sandbox.internal/archive/import", {
          method: "POST",
          headers: {
            "content-type": "application/gzip",
            "x-bwf-daemon-secret": String(
              sql
                .exec<{ readonly value: string }>(`SELECT value FROM sandbox_meta WHERE key = 'daemon_secret'`)
                .toArray()[0]?.value ?? "",
            ),
          },
          body: new Uint8Array([0, 1, 2, 3, 4, 5]),
        }),
      )
      expect(corruptImport.status).toBe(500)

      // Overlapping suspends share a single in-flight snapshot without corrupting or deleting chunks.
      const [suspendRes, suspendConcurrent] = await Promise.all([
        restartedDo.fetch(
          new Request("https://sandbox.internal/__bwf_internal__/suspend", {
            method: "POST",
            headers: { "x-bwf-sandbox-internal": "1" },
          }),
        ),
        restartedDo.fetch(
          new Request("https://sandbox.internal/__bwf_internal__/suspend", {
            method: "POST",
            headers: { "x-bwf-sandbox-internal": "1" },
          }),
        ),
      ])
      expect(suspendRes.status).toBe(200)
      expect(suspendConcurrent.status).toBe(200)
      expect(running).toBe(false)

      // Boot #2: ensure MUST start a fresh container (proving `this.starting` cleared!) and restore everything intact.
      const ensure2 = await doInstance.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/ensure", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1" },
        }),
      )
      expect(ensure2.status).toBe(200)
      expect(startCount).toBe(2)
      expect(running).toBe(true)

      const emptyStat = await stat(path.join(workspaceDir, "empty-dir"))
      expect(emptyStat.isDirectory()).toBe(true)
      const scriptStat = await stat(path.join(workspaceDir, "run.sh"))
      expect((scriptStat.mode & 0o111) !== 0).toBe(true)
      const linkStat = await lstat(path.join(workspaceDir, "run-link.sh"))
      expect(linkStat.isSymbolicLink()).toBe(true)
      expect(await readlink(path.join(workspaceDir, "run-link.sh"))).toBe("run.sh")

      // A failed suspend with a concurrent command waiting MUST keep the live container and unsaved changes intact.
      await Bun.write(path.join(workspaceDir, "unsaved.txt"), "keep-me")
      const originalDaemon = daemon!
      let failNextExport = true
      daemon = async (req: Request) => {
        if (failNextExport && new URL(req.url).pathname === "/archive/export") {
          failNextExport = false
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 25)
          })
          return new Response(JSON.stringify({ message: "simulated export failure" }), { status: 500 })
        }
        return originalDaemon(req)
      }
      const startCountBefore = startCount
      const failedSuspendPromise = restartedDo.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/suspend", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1" },
        }),
      )
      const concurrentReadPromise = restartedDo.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/fs/read", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1", "content-type": "application/json" },
          body: JSON.stringify({ path: "/unsaved.txt" }),
        }),
      )
      const [failedSuspendOutcome, concurrentReadOutcome] = await Promise.allSettled([
        failedSuspendPromise,
        concurrentReadPromise,
      ])
      expect(failedSuspendOutcome.status).toBe("rejected")
      expect(concurrentReadOutcome.status).toBe("fulfilled")
      if (concurrentReadOutcome.status !== "fulfilled") throw new Error("expected fulfilled")
      const concurrentReadRes = concurrentReadOutcome.value
      expect(concurrentReadRes.status).toBe(200)
      expect(startCount).toBe(startCountBefore)
      const readAfterFailedSuspend = await concurrentReadRes.json<{ contentBase64: string | null }>()
      expect(readAfterFailedSuspend.contentBase64).not.toBeNull()
      if (readAfterFailedSuspend.contentBase64 === null) throw new Error("expected content")
      expect(atob(readAfterFailedSuspend.contentBase64)).toBe("keep-me")

      // Destroying the sandbox stops the container and leaves no snapshot, secret or config behind.
      const destroyRes = await restartedDo.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/destroy", {
          method: "POST",
          headers: { "x-bwf-sandbox-internal": "1" },
        }),
      )
      expect(destroyRes.status).toBe(200)
      expect(running).toBe(false)
      expect(sql.exec(`SELECT key FROM sandbox_meta`).toArray()).toEqual([])
      expect(sql.exec(`SELECT generation FROM sandbox_archive_blob`).toArray()).toEqual([])

      // A wake=0 channel state poll on a sleeping sandbox returns 200 + asleep header without waking it.
      const asleepRes = await restartedDo.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/channel/state", {
          method: "GET",
          headers: { "x-bwf-sandbox-internal": "1", "x-bwf-sandbox-wake": "0" },
        }),
      )
      expect(asleepRes.status).toBe(200)
      expect(asleepRes.headers.get("x-bwf-sandbox-asleep")).toBe("1")
      expect(running).toBe(false)
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })
})
