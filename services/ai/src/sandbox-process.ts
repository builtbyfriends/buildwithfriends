import type { AgentSandbox } from "@bwf/core/sandbox/provider"
import { Option, Schema } from "effect"

const Signal = Schema.Literals(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT", "SIGPIPE", "SIGSEGV", "SIGABRT"])

const Message = Schema.Union([
  Schema.Struct({ type: Schema.Literal("started"), pid: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("exit"),
    code: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
  }),
])
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message))
const isSignal = Schema.is(Signal)

export interface SandboxExit {
  /** Null when a signal ended the command. */
  readonly code: number | null
  readonly signal: typeof Signal.Type | null
}

/** Cloudflare refuses larger WebSocket messages. */
const MAX_INPUT_BYTES = 512 * 1024
/** First byte of an output message, as in the sandbox daemon. */
const STDOUT = 1

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]"
}

/** One command running in the container, over the connection that `execWebSocket` in the sandbox daemon serves. */
export class SandboxProcess {
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly started: Promise<number>
  readonly exited: Promise<SandboxExit>
  running = true
  private readonly connected: Promise<WebSocket>

  constructor(connecting: Promise<WebSocket>, input: AgentSandbox.ExecInput & { readonly stdin: boolean }) {
    const started = Promise.withResolvers<number>()
    const exited = Promise.withResolvers<SandboxExit>()
    // Callers may only ever wait for one of the two.
    started.promise.catch(() => {})
    exited.promise.catch(() => {})
    this.started = started.promise
    this.exited = exited.promise
    const stdout = channel()
    const stderr = channel()
    this.stdout = stdout.stream
    this.stderr = stderr.stream

    const lost = (error: Error) => {
      if (!this.running) return
      this.running = false
      started.reject(error)
      exited.reject(error)
      stdout.close()
      stderr.close()
    }
    this.connected = connecting.then((socket) => {
      socket.binaryType = "arraybuffer"
      socket.addEventListener("message", (event) => {
        const data: unknown = event.data
        if (typeof data !== "string") {
          if (!isArrayBuffer(data)) return
          const frame = new Uint8Array(data)
          const output = frame[0] === STDOUT ? stdout : stderr
          output.push(frame.subarray(1))
          return
        }
        const message = decodeMessage(data)
        if (Option.isNone(message)) return lost(new Error("The sandbox sent a message this service can't read."))
        if (message.value.type === "started") return started.resolve(message.value.pid)
        if (message.value.type === "failed") return lost(new Error(message.value.message))
        this.running = false
        exited.resolve({
          code: message.value.code,
          signal: isSignal(message.value.signal) ? message.value.signal : null,
        })
        stdout.close()
        stderr.close()
      })
      socket.addEventListener("close", () => lost(new Error("Lost the connection to the sandbox.")))
      socket.addEventListener("error", () => lost(new Error("Lost the connection to the sandbox.")))
      socket.accept()
      socket.send(JSON.stringify(input))
      return socket
    })
    this.connected.catch(lost)
  }

  write(chunk: Uint8Array): void {
    for (let offset = 0; offset < chunk.byteLength; offset += MAX_INPUT_BYTES) {
      this.send(chunk.slice(offset, offset + MAX_INPUT_BYTES))
    }
  }

  endInput(): void {
    this.send(JSON.stringify({ type: "stdin-end" }))
  }

  /** Signals the command and everything it started. */
  kill(signal: string): void {
    this.send(JSON.stringify({ type: "kill", signal }))
  }

  /** Before the connection is up, messages wait for it. */
  private send(message: string | Uint8Array): void {
    this.connected.then(
      (socket) => {
        if (this.running) socket.send(message)
      },
      () => {},
    )
  }
}

function channel() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
    },
    cancel() {
      controller = undefined
    },
  })
  return {
    stream,
    push: (chunk: Uint8Array) => controller?.enqueue(chunk),
    close: () => {
      controller?.close()
      controller = undefined
    },
  }
}
