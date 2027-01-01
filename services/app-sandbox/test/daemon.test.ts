import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { createDaemonHandler, resolveConfinedPath } from "../container/daemon.js"

describe("AppSandbox container daemon", () => {
  test("confines paths strictly within workspace root", () => {
    expect(resolveConfinedPath("/workspace", "/app/index.ts")).toBe("/workspace/app/index.ts")
    expect(resolveConfinedPath("/workspace", "src/main.ts")).toBe("/workspace/src/main.ts")
    expect(resolveConfinedPath("/workspace", "../../etc/passwd")).toBeUndefined()
  })

  test("handles file write, read, list, exec, remove, and traversal rejection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bwf-sandbox-daemon-"))
    try {
      const handle = createDaemonHandler(root)

      const writeRes = await handle(
        new Request("http://sandbox.internal/fs/write", {
          method: "POST",
          body: JSON.stringify({ path: "src/hello.txt", contentBase64: btoa("hello bwf") }),
        }),
      )
      expect(writeRes.status).toBe(200)

      const readRes = await handle(
        new Request("http://sandbox.internal/fs/read", {
          method: "POST",
          body: JSON.stringify({ path: "src/hello.txt" }),
        }),
      )
      const readBody = await readRes.json<{ contentBase64: string }>()
      expect(atob(readBody.contentBase64)).toBe("hello bwf")

      const listRes = await handle(
        new Request("http://sandbox.internal/fs/list", {
          method: "POST",
          body: JSON.stringify({ path: "src" }),
        }),
      )
      const listBody = await listRes.json<{
        entries: ReadonlyArray<{ name: string; type: string; size: number }>
      }>()
      expect(listBody.entries).toEqual([{ name: "hello.txt", type: "file", size: 9 }])

      const execRes = await handle(
        new Request("http://sandbox.internal/exec", {
          method: "POST",
          body: JSON.stringify({ argv: ["bun", "-e", "console.log('sandbox-ok')"] }),
        }),
      )
      const execBody = await execRes.json<{ exitCode: number; stdout: string }>()
      expect(execBody.exitCode).toBe(0)
      expect(execBody.stdout.trim()).toBe("sandbox-ok")

      const traversalRes = await handle(
        new Request("http://sandbox.internal/fs/read", {
          method: "POST",
          body: JSON.stringify({ path: "../../etc/passwd" }),
        }),
      )
      expect(traversalRes.status).toBe(403)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
