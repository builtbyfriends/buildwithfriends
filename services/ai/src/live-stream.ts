import type { MemberGate } from "@bwf/core/gateway/member-gate"
import { Option, Schema } from "effect"

/** The part of Durable Object storage used beside OpenCode's own database. */
export interface FencedStorage {
  readonly get: (key: string) => Promise<MemberGate.StorageValue | undefined>
  readonly put: (key: string, value: MemberGate.StorageValue) => Promise<void>
  readonly delete: (key: string) => Promise<boolean>
  readonly sync: () => Promise<void>
}

const KEY = "bwf:live-stream"
/** Shorter than OpenCode's 15 s heartbeat, so every heartbeat on a quiet stream checks. */
const CHECK_EVERY_MS = 10 * 1000
const DEFAULT_MAX_EVENTS = 512
const DEFAULT_MAX_BYTES = 512 * 1024

interface BufferedEvent {
  readonly offset: number
  readonly sessionID: string | undefined
  readonly frame: string
  readonly bytes: number
}

/**
 * Bounded in-memory offset-addressed ring buffer for ephemeral SSE token streams.
 * Keeps 30-60 tok/s LLM deltas off DO SQLite while allowing clients reconnecting with
 * `Last-Event-ID: <epoch>:<offset>` to replay exact missed chunks before live delivery.
 */
export class ResumableStreamBuffer {
  readonly epoch: string
  private readonly maxEvents: number
  private readonly maxBytes: number
  private nextOffset = 1
  private evictedThrough = 0
  private totalBytes = 0
  private readonly events: BufferedEvent[] = []

  constructor(options?: { readonly epoch?: string; readonly maxEvents?: number; readonly maxBytes?: number }) {
    this.epoch = options?.epoch ?? crypto.randomUUID().replaceAll("-", "").slice(0, 16)
    this.maxEvents = options?.maxEvents ?? DEFAULT_MAX_EVENTS
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
  }

  currentOffset(): number {
    return this.nextOffset - 1
  }

  size(): number {
    return this.events.length
  }

  parseCursor(headerValue: string | null): number | undefined {
    if (!headerValue) return undefined
    const sep = headerValue.indexOf(":")
    if (sep <= 0) return undefined
    const epoch = headerValue.slice(0, sep)
    if (epoch !== this.epoch) return undefined
    const offset = Number(headerValue.slice(sep + 1))
    if (!Number.isSafeInteger(offset) || offset < 0) return undefined
    return offset
  }

  record(rawBlock: string): string {
    const trimmed = rawBlock.trim()
    if (!trimmed || trimmed.startsWith(":")) return rawBlock
    const offset = this.nextOffset
    this.nextOffset += 1
    const idLine = `id: ${this.epoch}:${offset}`
    const hasID = rawBlock.split("\n").some((line) => line.startsWith("id:"))
    const stamped = hasID ? rawBlock : `${idLine}\n${rawBlock}`
    const meta = inspectEventBlock(rawBlock)
    if (meta.retireSessionID) {
      this.retireSession(meta.retireSessionID)
    }
    const bytes = stamped.length
    this.events.push({ offset, sessionID: meta.sessionID, frame: stamped, bytes })
    this.totalBytes += bytes
    while (this.events.length > this.maxEvents || this.totalBytes > this.maxBytes) {
      const dropped = this.events.shift()
      if (!dropped) break
      this.totalBytes -= dropped.bytes
      if (dropped.offset > this.evictedThrough) this.evictedThrough = dropped.offset
    }
    return stamped
  }

  replayAfter(cursorHeader: string | null, sessionFilter?: string): ReadonlyArray<string> {
    const afterOffset = this.parseCursor(cursorHeader)
    if (afterOffset === undefined) return []
    // If the ring buffer already evicted past the client's cursor, skip partial replay
    // so the client's open-triggered HTTP page read remains authoritative.
    if (afterOffset < this.evictedThrough) return []
    return this.events
      .filter((item) => item.offset > afterOffset && (!sessionFilter || item.sessionID === sessionFilter))
      .map((item) => item.frame)
  }

  retireSession(sessionID: string): void {
    let writeIdx = 0
    for (let i = 0; i < this.events.length; i += 1) {
      const item = this.events[i]
      if (!item) continue
      if (item.sessionID === sessionID) {
        this.totalBytes -= item.bytes
        continue
      }
      this.events[writeIdx] = item
      writeIdx += 1
    }
    this.events.length = writeIdx
  }

  wrap(request: Request, response: Response): Response {
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const cursor = request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("afterOffset")
    const replay = this.replayAfter(cursor)
    let remainder = ""
    const buffer = this
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          start(controller) {
            for (const frame of replay) {
              controller.enqueue(encoder.encode(frame))
            }
          },
          transform(chunk, controller) {
            remainder += decoder.decode(chunk, { stream: true })
            let splitAt = remainder.indexOf("\n\n")
            while (splitAt !== -1) {
              const block = remainder.slice(0, splitAt + 2)
              remainder = remainder.slice(splitAt + 2)
              controller.enqueue(encoder.encode(buffer.record(block)))
              splitAt = remainder.indexOf("\n\n")
            }
          },
          flush(controller) {
            const tail = remainder + decoder.decode()
            if (tail.length > 0) controller.enqueue(encoder.encode(tail))
          },
        }),
      ),
      response,
    )
  }
}

interface EventBlockMeta {
  readonly sessionID?: string
  readonly retireSessionID?: string
}

const StreamEventPayload = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.optional(Schema.String),
    data: Schema.optional(
      Schema.Struct({
        sessionID: Schema.optional(Schema.String),
      }),
    ),
  }),
)

const decodeStreamEventPayload = Schema.decodeUnknownOption(StreamEventPayload)

function inspectEventBlock(block: string): EventBlockMeta {
  const dataLines: string[] = []
  for (const line of block.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return {}
  const decoded = decodeStreamEventPayload(dataLines.join("\n"))
  if (Option.isNone(decoded)) return {}
  const kind = decoded.value.type ?? ""
  const sessionID = decoded.value.data?.sessionID
  const retireSessionID =
    sessionID &&
    (kind === "session.text.ended" ||
      kind === "session.execution.succeeded" ||
      kind === "session.execution.failed" ||
      kind === "session.execution.interrupted")
      ? sessionID
      : undefined
  return { sessionID, retireSessionID }
}

/**
 * Ends an event stream once a newer instance has replaced this Durable Object.
 *
 * After a deploy, Cloudflare lets the old instance finish its open requests until one of them
 * touches storage. An event stream never does, so it would keep sending heartbeats while the new
 * instance does the work, and the app would wait for replies that can't arrive. Writing to storage
 * makes Cloudflare reset an old instance, which drops the stream; the app then reconnects to the
 * current instance and reloads what it missed.
 */
export function endWhenReplaced(response: Response, storage: Pick<FencedStorage, "put" | "sync">): Response {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response
  let checkedAt = Date.now()
  return new Response(
    response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          const now = Date.now()
          if (now - checkedAt >= CHECK_EVERY_MS) {
            checkedAt = now
            // A rejection errors the stream, which is what we want here.
            await storage.put(KEY, now)
            await storage.sync()
          }
          controller.enqueue(chunk)
        },
      }),
    ),
    response,
  )
}
