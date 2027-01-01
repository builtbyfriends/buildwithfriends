import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import path from "node:path"
import { channelRoutes } from "./channel.js"
import { panelServer, panelWebSocket } from "./panels.js"
import type { PanelSocket } from "./panels.js"

const MAX_STDERR_TAIL_BYTES = 4096

async function readCgroupOomKills(): Promise<number | undefined> {
  if (process.platform !== "linux") return undefined
  try {
    const text = await readFile("/sys/fs/cgroup/memory.events", "utf8")
    const match = /^oom_kill\s+(\d+)$/m.exec(text)
    return match ? Number.parseInt(match[1] ?? "0", 10) : undefined
  } catch {
    return undefined
  }
}

function logExecFailure(input: {
  readonly exitCode: number
  readonly oomKilled: boolean
  readonly durationMs: number
  readonly traceparent?: string
  readonly stderrTail: string
}): void {
  const traceId = input.traceparent?.split("-")[1]
  console.warn(
    JSON.stringify({
      _time: new Date().toISOString(),
      event_name: "sandbox.lifecycle",
      domain: "sandbox",
      signal_kind: "span",
      sensitivity: "technical",
      severity: "error",
      outcome: "error",
      duration_ms: input.durationMs,
      ...(traceId ? { trace_id: traceId } : null),
      attrs: {
        phase: "exec",
        exit_code: input.exitCode,
        oom_killed: input.oomKilled,
      },
      stderr_tail: input.stderrTail.slice(-MAX_STDERR_TAIL_BYTES),
    }),
  )
}

// Zero external npm imports so the container daemon boots offline with no runtime package installs.

interface ExecPayload {
  readonly argv: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly stdin?: boolean
}

interface PathPayload {
  readonly path: string
  /** Describe what a symlink points to instead of the link. */
  readonly follow?: boolean
  readonly range?: { readonly offset: number; readonly length: number }
}

/** One command run over a WebSocket; see `execWebSocket` for the messages. */
interface ExecSocket {
  readonly kind: "exec"
  readonly root: string
  readonly traceparent?: string
  child?: ReturnType<typeof spawnIsolated>
  exited?: boolean
  /** Output readers waiting for the client to catch up. */
  readonly waiting: Set<() => void>
}

interface WritePayload {
  readonly path: string
  readonly contentBase64: string
}

interface ArchivePayload {
  readonly archiveBase64: string
}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function parseJsonObject(text: string): JsonObject | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isJsonObject(value)) return undefined
  return value
}

function parseExecPayload(text: string): ExecPayload | undefined {
  const obj = parseJsonObject(text)
  if (!obj) return undefined
  if (!Array.isArray(obj.argv) || obj.argv.length === 0 || !obj.argv.every((item) => typeof item === "string")) {
    return undefined
  }
  if (obj.cwd !== undefined && typeof obj.cwd !== "string") return undefined
  if (obj.timeoutMs !== undefined && typeof obj.timeoutMs !== "number") return undefined
  let env: Record<string, string> | undefined
  if (obj.env !== undefined) {
    if (!isJsonObject(obj.env)) return undefined
    const parsedEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj.env)) {
      if (typeof v !== "string") return undefined
      parsedEnv[k] = v
    }
    env = parsedEnv
  }
  return {
    argv: obj.argv,
    cwd: obj.cwd,
    env,
    timeoutMs: obj.timeoutMs,
    stdin: obj.stdin === true,
  }
}

function parsePathPayload(text: string): PathPayload | undefined {
  const obj = parseJsonObject(text)
  if (!obj || typeof obj.path !== "string" || obj.path.length === 0) return undefined
  let range: PathPayload["range"]
  if (obj.range !== undefined) {
    if (!isJsonObject(obj.range)) return undefined
    const offset = obj.range.offset
    const length = obj.range.length
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return undefined
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined
    range = { offset, length }
  }
  return { path: obj.path, follow: obj.follow === true, range }
}

function parseWritePayload(text: string): WritePayload | undefined {
  const obj = parseJsonObject(text)
  if (!obj || typeof obj.path !== "string" || obj.path.length === 0 || typeof obj.contentBase64 !== "string") {
    return undefined
  }
  return { path: obj.path, contentBase64: obj.contentBase64 }
}

function parseArchivePayload(text: string): ArchivePayload | undefined {
  const obj = parseJsonObject(text)
  if (!obj || typeof obj.archiveBase64 !== "string") return undefined
  return { archiveBase64: obj.archiveBase64 }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/**
 * Resolves a path strictly inside `root`, rejecting traversal outside the sandbox workspace.
 * Accepts both root-relative paths (`/app/page.tsx`) and absolute paths already inside `root`
 * (`/workspace/app/page.tsx`) without duplicating the workspace prefix.
 */
export function resolveConfinedPath(root: string, target: string): string | undefined {
  const canonicalRoot = path.resolve(root)
  const direct = path.resolve(target)
  if (target.startsWith("/") && (direct === canonicalRoot || direct.startsWith(`${canonicalRoot}${path.sep}`))) {
    return direct
  }
  const relative = target.startsWith("/") ? target.slice(1) : target
  const resolved = path.resolve(canonicalRoot, relative)
  if (resolved === canonicalRoot || resolved.startsWith(`${canonicalRoot}${path.sep}`)) {
    return resolved
  }
  return undefined
}

function sanitizeChildEnv(
  base: NodeJS.ProcessEnv,
  overrides?: Readonly<Record<string, string>>,
  traceparent?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, ...overrides }
  // Never expose the control daemon secret to user/agent commands running inside the sandbox.
  delete env.BWF_DAEMON_SECRET
  if (traceparent && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(traceparent)) {
    env.TRACEPARENT = traceparent
  }
  return env
}

const SETSID_PREFIX: ReadonlyArray<string> =
  process.platform === "win32"
    ? []
    : Bun.which("setsid")
      ? ["setsid"]
      : Bun.which("perl")
        ? ["perl", "-MPOSIX=setsid", "-e", "POSIX::setsid(); exec @ARGV", "--"]
        : []

function spawnIsolated(
  argv: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string | undefined>,
  stdin: "ignore" | "pipe" = "ignore",
) {
  // Starting the command in its own process group/session ensures `-pid` kills
  // all descendants reliably on timeout without leaking orphaned subprocesses.
  const cmd = [...SETSID_PREFIX, ...argv]
  return Bun.spawn(cmd, {
    cwd,
    env,
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  })
}

function killProcessTree(child: ReturnType<typeof Bun.spawn>, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
      process.kill(-child.pid, signal)
    }
  } catch {
    // Fallback to direct child kill.
  }
  try {
    child.kill(signal)
  } catch {
    // Process already exited.
  }
}

/** How long output may still arrive after a command exits; a process it left behind can hold the pipes open. */
const OUTPUT_AFTER_EXIT_MS = 1000
/** Output waiting to be sent before reading more of it pauses. */
const MAX_BUFFERED_BYTES = 1024 * 1024
const STDOUT = 1
const STDERR = 2

function parseSignal(value: unknown): NodeJS.Signals | undefined {
  if (
    value === "SIGTERM" ||
    value === "SIGKILL" ||
    value === "SIGINT" ||
    value === "SIGHUP" ||
    value === "SIGQUIT" ||
    value === "SIGUSR1" ||
    value === "SIGUSR2"
  ) {
    return value
  }
  return undefined
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

/**
 * Runs one command per connection. The client first sends an exec payload with an optional `stdin: true`, then
 * `{ type: "kill", signal }`, binary messages with input, and `{ type: "stdin-end" }`. The daemon answers with
 * `{ type: "started", pid }` or `{ type: "failed", message }`, binary messages of output that start with a `STDOUT`
 * or `STDERR` byte, and at the end `{ type: "exit", code, signal }`.
 *
 * A dropped connection leaves the command running, so a deploy of the services doesn't stop a dev server.
 */
const execWebSocket = {
  message(socket: Bun.ServerWebSocket<ExecSocket>, message: string | Buffer) {
    const child = socket.data.child
    if (typeof message !== "string") {
      if (!child?.stdin || socket.data.exited) return
      void child.stdin.write(message)
      void child.stdin.flush()
      return
    }
    if (!child) return startCommand(socket, message)
    const control = parseJsonObject(message)
    if (control?.type === "stdin-end") return void child.stdin?.end()
    // After the exit its process ID can belong to something else.
    if (control?.type === "kill" && !socket.data.exited) killProcessTree(child, parseSignal(control.signal))
  },
  close(socket: Bun.ServerWebSocket<ExecSocket>) {
    resumeOutput(socket)
    if (!socket.data.exited) void socket.data.child?.stdin?.end()
  },
}

function resumeOutput(socket: Bun.ServerWebSocket<ExecSocket>): void {
  socket.data.waiting.forEach((resume) => resume())
  socket.data.waiting.clear()
}

function startCommand(socket: Bun.ServerWebSocket<ExecSocket>, message: string): void {
  const fail = (reason: string) => {
    socket.send(JSON.stringify({ type: "failed", message: reason }))
    socket.close()
  }
  const parsed = parseExecPayload(message)
  if (!parsed) return fail("Invalid exec payload.")
  const cwd = parsed.cwd ? resolveConfinedPath(socket.data.root, parsed.cwd) : socket.data.root
  if (!cwd) return fail("Working directory escapes sandbox root.")

  let child: ReturnType<typeof spawnIsolated>
  try {
    child = spawnIsolated(
      parsed.argv,
      cwd,
      sanitizeChildEnv(process.env, parsed.env, socket.data.traceparent),
      parsed.stdin ? "pipe" : "ignore",
    )
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  socket.data.child = child
  socket.send(JSON.stringify({ type: "started", pid: child.pid }))

  // Keeps reading once nobody listens: a full pipe would block a command that outlives its connection.
  let open = true
  const pump = async (stream: ReadableStream<Uint8Array>, channel: number) => {
    for await (const chunk of stream) {
      if (!open || socket.readyState !== WebSocket.OPEN) continue
      const frame = new Uint8Array(chunk.byteLength + 1)
      frame[0] = channel
      frame.set(chunk, 1)
      socket.send(frame)
      if (socket.getBufferedAmount() < MAX_BUFFERED_BYTES) continue
      await new Promise<void>((resolve) => {
        socket.data.waiting.add(resolve)
      })
    }
  }
  const output = Promise.all([pump(child.stdout, STDOUT), pump(child.stderr, STDERR)])
  void child.exited.then(async () => {
    socket.data.exited = true
    await Promise.race([output, Bun.sleep(OUTPUT_AFTER_EXIT_MS)])
    open = false
    socket.send(JSON.stringify({ type: "exit", code: child.exitCode, signal: child.signalCode }))
    socket.close()
  })
}

export function createDaemonHandler(rootDir: string, options?: { readonly secret?: string }) {
  const root = path.resolve(rootDir)
  const requiredSecret = options?.secret

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === "/health") {
      return json(200, { ok: true })
    }
    if (requiredSecret && request.headers.get("x-bwf-daemon-secret") !== requiredSecret) {
      return json(403, { message: "Forbidden." })
    }
    if (request.method !== "POST") {
      return json(405, { message: "Method not allowed." })
    }

    if (url.pathname === "/archive/export") {
      // Stream tar stdout end-to-end with flat container memory and fail the stream on fatal tar exits.
      // GNU tar exit code 1 ("file changed as we read it") is a benign warning when a dev server is active.
      const child = Bun.spawn(["tar", "-czf", "-", "--exclude=./node_modules", "--exclude=node_modules", "."], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      })
      const stderrPromise = new Response(child.stderr).text()
      const reader = child.stdout.getReader()
      const bodyStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (!done) {
              if (value && value.byteLength > 0) controller.enqueue(value)
              return
            }
            const [stderr, exitCode] = await Promise.all([stderrPromise, child.exited])
            if (exitCode !== 0 && exitCode !== 1) {
              controller.error(new Error(stderr || `tar export failed (${exitCode}).`))
              return
            }
            controller.close()
          } catch (error) {
            controller.error(error)
          }
        },
        cancel() {
          killProcessTree(child)
        },
      })
      return new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "application/gzip" },
      })
    }

    if (url.pathname === "/archive/import") {
      await mkdir(root, { recursive: true })
      const contentType = request.headers.get("content-type") ?? ""
      if (contentType.includes("application/json")) {
        const parsed = parseArchivePayload(await request.text())
        if (!parsed) return json(400, { message: "Invalid archive payload." })
        const bytes = decodeBase64(parsed.archiveBase64)
        const child = Bun.spawn(["tar", "-xzf", "-", "-C", root], {
          cwd: root,
          stdin: bytes,
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
        if (exitCode !== 0) {
          return json(500, { message: stderr || `tar import failed (${exitCode}).` })
        }
        return json(200, { ok: true })
      }
      // Stream binary archive bytes into `tar` stdin with awaited backpressure and safe broken-pipe handling.
      const child = Bun.spawn(["tar", "-xzf", "-", "-C", root], {
        cwd: root,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
      const stderrPromise = new Response(child.stderr).text()
      let pipeWriteError = false
      if (request.body) {
        const reader = request.body.getReader()
        try {
          while (true) {
            const next = await reader.read()
            if (next.done) break
            const chunk: unknown = next.value
            if (ArrayBuffer.isView(chunk) && chunk.byteLength > 0) {
              const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              await Promise.resolve(child.stdin.write(bytes))
              await Promise.resolve(child.stdin.flush())
            }
          }
        } catch {
          // tar exited early (e.g. corrupt archive causing EPIPE); report via exit code below without crashing daemon.
          pipeWriteError = true
        } finally {
          try {
            await child.stdin.end()
          } catch {
            // Ignore already-closed stdin after tar exited early.
          }
        }
      } else {
        await child.stdin.end()
      }
      const [stderr, exitCode] = await Promise.all([stderrPromise, child.exited])
      if (pipeWriteError || exitCode !== 0) {
        return json(500, { message: stderr || `tar import failed (${exitCode}).` })
      }
      return json(200, { ok: true })
    }

    const bodyText = await request.text()

    if (url.pathname === "/exec") {
      const parsed = parseExecPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid exec payload." })
      const cwd = parsed.cwd ? resolveConfinedPath(root, parsed.cwd) : root
      if (!cwd) return json(403, { message: "Working directory escapes sandbox root." })

      const traceparent = request.headers.get("traceparent") ?? undefined
      const startedAt = Date.now()
      const oomBefore = await readCgroupOomKills()
      const child = spawnIsolated(parsed.argv, cwd, sanitizeChildEnv(process.env, parsed.env, traceparent))
      const timeoutMs =
        typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
          ? parsed.timeoutMs
          : undefined

      const completion = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]).then(([stdout, stderr, exitCode]) => ({ timedOut: false as const, stdout, stderr, exitCode }))

      if (timeoutMs === undefined) {
        const res = await completion
        if (res.exitCode !== 0) {
          const oomAfter = await readCgroupOomKills()
          const oomKilled =
            (oomBefore !== undefined && oomAfter !== undefined && oomAfter > oomBefore) || res.exitCode === 137
          logExecFailure({
            exitCode: res.exitCode,
            oomKilled,
            durationMs: Date.now() - startedAt,
            traceparent,
            stderrTail: res.stderr,
          })
        }
        return json(200, { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr })
      }

      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutRace = new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          killProcessTree(child)
          resolve({ timedOut: true })
        }, timeoutMs)
      })

      const outcome = await Promise.race([completion, timeoutRace]).finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
      if (outcome.timedOut) {
        return json(200, {
          exitCode: 124,
          stdout: "",
          stderr: `Command timed out after ${timeoutMs}ms.`,
        })
      }
      return json(200, { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr })
    }

    if (url.pathname === "/fs/read") {
      const parsed = parsePathPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid path payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved) return json(403, { message: "Path escapes sandbox root." })
      const file = Bun.file(resolved)
      if (!(await file.exists())) return json(200, { contentBase64: null })
      const info = await stat(resolved)
      const wanted = parsed.range ? file.slice(parsed.range.offset, parsed.range.offset + parsed.range.length) : file
      const bytes = new Uint8Array(await wanted.arrayBuffer())
      return json(200, { contentBase64: encodeBase64(bytes), size: info.size, mtimeMs: info.mtimeMs })
    }

    if (url.pathname === "/fs/stat") {
      const parsed = parsePathPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid path payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved) return json(403, { message: "Path escapes sandbox root." })
      const info = await (parsed.follow ? stat : lstat)(resolved).catch((error: unknown) => {
        const code = errorCode(error)
        if (code === "ENOENT" || code === "ENOTDIR") return undefined
        throw error
      })
      if (!info) return json(200, { info: null })
      const type = info.isFile()
        ? "file"
        : info.isDirectory()
          ? "directory"
          : info.isSymbolicLink()
            ? "symlink"
            : "other"
      return json(200, { info: { type, size: info.size, mtimeMs: info.mtimeMs } })
    }

    if (url.pathname === "/fs/write") {
      const parsed = parseWritePayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid write payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved) return json(403, { message: "Path escapes sandbox root." })
      await mkdir(path.dirname(resolved), { recursive: true })
      await Bun.write(resolved, decodeBase64(parsed.contentBase64))
      return json(200, { ok: true })
    }

    if (url.pathname === "/fs/list") {
      const parsed = parsePathPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid path payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved) return json(403, { message: "Path escapes sandbox root." })
      let dirents
      try {
        dirents = await readdir(resolved, { withFileTypes: true })
      } catch (error) {
        const code = errorCode(error)
        if (code === "ENOENT") return json(404, { message: "Directory not found." })
        return json(500, { message: "Failed to read directory." })
      }
      const entries = await Promise.all(
        dirents.map(async (entry) => {
          const info = await stat(path.join(resolved, entry.name)).catch(() => undefined)
          const type = entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file"
          return { name: entry.name, type, size: info?.size ?? 0 }
        }),
      )
      return json(200, { entries })
    }

    if (url.pathname === "/fs/remove") {
      const parsed = parsePathPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid path payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved || resolved === root) return json(403, { message: "Cannot remove sandbox root." })
      await rm(resolved, { recursive: true, force: true })
      return json(200, { ok: true })
    }

    if (url.pathname === "/fs/mkdir") {
      const parsed = parsePathPayload(bodyText)
      if (!parsed) return json(400, { message: "Invalid path payload." })
      const resolved = resolveConfinedPath(root, parsed.path)
      if (!resolved) return json(403, { message: "Path escapes sandbox root." })
      await mkdir(resolved, { recursive: true })
      return json(200, { ok: true })
    }

    return json(404, { message: "Daemon endpoint not found." })
  }
}

type DaemonSocket = Bun.ServerWebSocket<ExecSocket | PanelSocket>
const isPanel = (socket: DaemonSocket): socket is Bun.ServerWebSocket<PanelSocket> => socket.data.kind === "panel"
const isExec = (socket: DaemonSocket): socket is Bun.ServerWebSocket<ExecSocket> => socket.data.kind === "exec"

export function serveDaemon(rootDir: string, options: { readonly port: number; readonly secret: string }) {
  const root = path.resolve(rootDir)
  const handle = createDaemonHandler(root, { secret: options.secret })
  const panels = panelServer(root, sanitizeChildEnv(process.env))
  const channels = channelRoutes(root, sanitizeChildEnv(process.env))
  return Bun.serve<ExecSocket | PanelSocket>({
    port: options.port,
    // Remove Bun's default 128 MiB body cap so large workspace archives restore without artificial ceilings.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: async (request, server) => {
      const { pathname, search } = new URL(request.url)
      const panel = pathname.startsWith("/panel/")
      const channel = pathname.startsWith("/channel/")
      if (pathname !== "/exec/attach" && !panel && !channel) return handle(request)
      if (request.headers.get("x-bwf-daemon-secret") !== options.secret) return json(403, { message: "Forbidden." })
      if (channel) {
        // Waiting for something new on the app's screen is not being stuck.
        server.timeout(request, 0)
        return channels(request, pathname.slice("/channel/".length))
      }
      if (!panel) {
        const traceparent = request.headers.get("traceparent") ?? undefined
        if (server.upgrade(request, { data: { kind: "exec", root, traceparent, waiting: new Set() } })) return undefined
        return json(426, { message: "Expected a WebSocket upgrade." })
      }
      // Bun gives up on a quiet request after ten seconds, which would end every event stream.
      server.timeout(request, 0)
      const wake = request.headers.get("x-bwf-sandbox-wake") !== "0"
      if (!(await panels.ensure(wake))) {
        return Response.json(
          { _tag: "ServiceUnavailableError", message: "The sandbox's panel server is not running." },
          { status: 503, headers: wake ? {} : { "x-bwf-sandbox-asleep": "1" } },
        )
      }
      const target = `${pathname.slice("/panel".length)}${search}`
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return panels.fetch(request, target)
      const socket = await panels.connect(target)
      if (!socket) return json(403, { message: "The sandbox's panel server refused the connection." })
      if (server.upgrade(request, { data: socket })) return undefined
      socket.upstream.close()
      return json(426, { message: "Expected a WebSocket upgrade." })
    },
    websocket: {
      // A quiet command or terminal is not an idle one.
      idleTimeout: 0,
      maxPayloadLength: 64 * 1024 * 1024,
      open(socket) {
        if (isPanel(socket)) panelWebSocket.open(socket)
      },
      message(socket, message) {
        if (isPanel(socket)) return panelWebSocket.message(socket, message)
        if (isExec(socket)) execWebSocket.message(socket, message)
      },
      drain(socket) {
        if (isExec(socket)) resumeOutput(socket)
      },
      close(socket) {
        if (isPanel(socket)) return panelWebSocket.close(socket)
        if (isExec(socket)) execWebSocket.close(socket)
      },
    },
  })
}

if (import.meta.main) {
  const root = process.env.BWF_SANDBOX_ROOT ?? "/workspace"
  const secret = process.env.BWF_DAEMON_SECRET?.trim()
  if (!secret) {
    throw new Error("BWF_DAEMON_SECRET is required to start the sandbox control daemon.")
  }
  await mkdir(root, { recursive: true })
  serveDaemon(root, { port: Number(process.env.BWF_SANDBOX_PORT ?? "4099"), secret })
}
