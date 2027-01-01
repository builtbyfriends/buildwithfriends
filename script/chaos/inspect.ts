import { Option, Schema } from "../../services/api/node_modules/effect/dist/index.js"

const JsonRpcResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
)

const decodeRpcResponse = Schema.decodeUnknownOption(JsonRpcResponseSchema)

export interface InspectRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface InspectNode {
  readonly id: string
  readonly parent: string
  readonly kind: string
  readonly text: string
  readonly value: string
  readonly states: ReadonlyArray<string>
  readonly does: ReadonlyArray<string>
  readonly rect: InspectRect
  readonly alpha: number
}

export interface InspectWindow {
  readonly id: string
  readonly w: number
  readonly h: number
  readonly scale: number
  readonly theme: string
  readonly frame: number
  readonly idle: boolean
  readonly focus: string
  readonly clock: string
}

export interface InspectEvent {
  readonly kind: "click" | "move" | "down" | "up" | "wheel" | "key" | "text"
  readonly x?: number
  readonly y?: number
  readonly dx?: number
  readonly dy?: number
  readonly key?: string
  readonly text?: string
}

export interface AuditFinding {
  readonly rule: string
  readonly node: number
  readonly other: number
  readonly detail: string
  readonly rect: InspectRect
  readonly target_rect: InspectRect
  readonly measured: number
  readonly limit: number
}

export interface AuditDoc {
  readonly frame: number
  readonly strict: boolean
  readonly count: number
  readonly findings: ReadonlyArray<AuditFinding>
}

export interface TreeDoc {
  readonly revision: number
  readonly frame: number
  readonly nodes: ReadonlyArray<InspectNode>
}

const InspectRectSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
})

const InspectNodeSchema = Schema.Struct({
  id: Schema.String,
  parent: Schema.String,
  kind: Schema.String,
  text: Schema.String,
  value: Schema.String,
  states: Schema.Array(Schema.String),
  does: Schema.Array(Schema.String),
  rect: InspectRectSchema,
  alpha: Schema.Number,
})

const InspectWindowSchema = Schema.Struct({
  id: Schema.String,
  w: Schema.Number,
  h: Schema.Number,
  scale: Schema.Number,
  theme: Schema.String,
  frame: Schema.Number,
  idle: Schema.Boolean,
  focus: Schema.String,
  clock: Schema.String,
})

const AuditFindingSchema = Schema.Struct({
  rule: Schema.String,
  node: Schema.Number,
  other: Schema.Number,
  detail: Schema.String,
  rect: InspectRectSchema,
  target_rect: InspectRectSchema,
  measured: Schema.Number,
  limit: Schema.Number,
})

const AuditDocSchema = Schema.Struct({
  frame: Schema.Number,
  strict: Schema.Boolean,
  count: Schema.Number,
  findings: Schema.Array(AuditFindingSchema),
})

const TreeDocSchema = Schema.Struct({
  revision: Schema.Number,
  frame: Schema.Number,
  nodes: Schema.Array(InspectNodeSchema),
})

const WindowsResultSchema = Schema.Struct({
  windows: Schema.Array(InspectWindowSchema),
})

const decodeWindowsResult = Schema.decodeUnknownSync(WindowsResultSchema)
const decodeTreeDoc = Schema.decodeUnknownSync(TreeDocSchema)
const decodeAuditDoc = Schema.decodeUnknownSync(AuditDocSchema)

export interface InspectClient {
  readonly windows: () => Promise<ReadonlyArray<InspectWindow>>
  readonly tree: () => Promise<TreeDoc>
  readonly audit: (strict?: boolean) => Promise<AuditDoc>
  readonly input: (events: ReadonlyArray<InspectEvent>) => Promise<void>
  readonly action: (id: string, action?: "click" | "focus" | "show") => Promise<void>
  readonly snap: (outPath: string) => Promise<void>
  readonly clock: (advanceMs: number) => Promise<void>
  readonly setWindow: (params: { w?: number; h?: number; theme?: string }) => Promise<void>
  readonly quit: () => Promise<void>
  readonly close: () => void
}

/** Connects to a running desktop app's `--inspect-socket` Unix socket with bounded retry. */
export async function connectInspectSocket(socketPath: string, readyTimeoutMs = 12_000): Promise<InspectClient> {
  const deadline = Date.now() + readyTimeoutMs
  let lastError = "socket not ready"

  while (Date.now() < deadline) {
    try {
      return await openSocketOnce(socketPath)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await Bun.sleep(150)
    }
  }
  throw new Error(`Timed out connecting to desktop inspect socket ${socketPath}: ${lastError}`)
}

async function openSocketOnce(socketPath: string): Promise<InspectClient> {
  const waiting = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  let nextId = 0
  let buffer = ""
  const decoder = new TextDecoder()

  const failAll = (reason: string) => {
    for (const pending of waiting.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    waiting.clear()
  }

  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_, bytes) {
        const lines = (buffer + decoder.decode(bytes, { stream: true })).split("\n")
        buffer = lines.pop() ?? ""
        for (const line of lines) {
          if (!line.trim()) continue
          const decoded = decodeRpcResponse(line)
          if (Option.isNone(decoded)) continue
          const parsed = decoded.value
          const id = Number(parsed.id)
          const pending = waiting.get(id)
          if (!pending) continue
          waiting.delete(id)
          clearTimeout(pending.timer)
          if (parsed.error) {
            pending.reject(new Error(parsed.error.message))
            continue
          }
          pending.resolve(parsed.result)
        }
      },
      close: () => failAll("Desktop inspect socket closed"),
      error: (_, err) => failAll(err.message),
    },
  })

  const ask = <T>(method: string, params: object, parse: (value: unknown) => T, timeoutMs = 8_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      nextId += 1
      const id = nextId
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error(`Inspect RPC "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      waiting.set(id, {
        resolve: (value) => {
          try {
            resolve(parse(value))
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        },
        reject,
        timer,
      })
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })

  const askVoid = (method: string, params: object = {}, timeoutMs = 8_000): Promise<void> =>
    ask(method, params, () => undefined, timeoutMs)

  return {
    windows: async () => (await ask("windows", {}, decodeWindowsResult)).windows,
    tree: () => ask("tree", {}, decodeTreeDoc),
    audit: (strict = false) => ask("audit", { strict }, decodeAuditDoc),
    input: (events) => askVoid("input", { events }),
    action: (id, action = "click") => askVoid("action", { id, action }),
    snap: (outPath) => askVoid("snap", { path: outPath }),
    clock: (advanceMs) => askVoid("clock", { advance: advanceMs }),
    setWindow: (params) => askVoid("window.set", params),
    quit: async () => {
      try {
        await askVoid("quit", { confirm: true }, 2_000)
      } catch {
        // App may close socket immediately upon quit
      }
      socket.end()
    },
    close: () => socket.end(),
  }
}

export function hashTree(nodes: ReadonlyArray<InspectNode>): string {
  const signature = nodes
    .map(
      (n) => `${n.kind}:${n.text.slice(0, 32)}:${n.value.slice(0, 16)}:${Math.round(n.rect.x)},${Math.round(n.rect.y)}`,
    )
    .join("|")
  const hasher = new Bun.CryptoHasher("sha256")
  hasher.update(signature)
  return hasher.digest("hex").slice(0, 16)
}
