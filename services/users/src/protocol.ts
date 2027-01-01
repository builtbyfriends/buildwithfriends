import { HubEngine } from "@bwf/core/hub/engine"
import type { SocialEngine } from "@bwf/core/social/engine"
import { Hub } from "@bwf/schema/hub"
import { Option, Schema } from "effect"

export interface HubSocketAttachment {
  readonly resumed: boolean
}

export interface HubSocket {
  send(message: string): void
  serializeAttachment(value: HubSocketAttachment): void
  deserializeAttachment(): HubSocketAttachment | null | undefined
}

export interface HubHost {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly getSockets: () => ReadonlyArray<HubSocket>
  readonly now: () => number
}

const decodeClientFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Hub.ClientFrame))
const encodeServerFrame = Schema.encodeSync(Schema.fromJsonString(Hub.ServerFrame))

/** A socket gets live events only once it has resumed, so none can arrive ahead of its replay. */
const Attachment = Schema.Struct({ resumed: Schema.Boolean })
const decodeAttachment = Schema.decodeUnknownOption(Attachment)

export function greet(host: HubHost, socket: HubSocket): void {
  socket.serializeAttachment({ resumed: false })
  send(socket, { type: "hello", epoch: HubEngine.epoch(host.sql), head: HubEngine.head(host.sql) })
}

export function handleMessage(host: HubHost, socket: HubSocket, text: string): void {
  const frame = decodeClientFrame(text)
  if (Option.isNone(frame)) return
  if (frame.value.type === "ping") return send(socket, { type: "pong" })
  const replay = HubEngine.replay(host.sql, frame.value)
  if (replay.kind === "resync") {
    socket.serializeAttachment({ resumed: false })
    return send(socket, { type: "resync", epoch: replay.epoch, head: replay.head })
  }
  if (replay.events.length > 0) send(socket, { type: "events", events: replay.events })
  send(socket, { type: "live", head: HubEngine.head(host.sql) })
  socket.serializeAttachment({ resumed: true })
}

/** Logs the payloads and sends them to every resumed socket. Returns the log's new head. */
export function publish(host: HubHost, payloads: ReadonlyArray<Hub.Payload>): number {
  const expanded: Array<Hub.Payload> = []
  const alreadyWiped = new Set<string>(
    payloads.flatMap((payload) => (payload.type === "attention.space_wiped" ? [payload.space_id] : [])),
  )

  for (const payload of payloads) {
    expanded.push(payload)
    if (payload.type === "tenant.left") {
      HubEngine.wipeSpaceAttention(host.sql, payload.tenantID)
      if (!alreadyWiped.has(payload.tenantID)) {
        alreadyWiped.add(payload.tenantID)
        expanded.push({ type: "attention.space_wiped", space_id: payload.tenantID })
      }
    }
  }

  const events = HubEngine.append(host.sql, expanded, host.now())
  const resumed = host.getSockets().filter((socket) => {
    const attachment = decodeAttachment(socket.deserializeAttachment())
    return Option.isSome(attachment) && attachment.value.resumed
  })
  if (events.length > 0) resumed.forEach((socket) => send(socket, { type: "events", events }))
  return HubEngine.head(host.sql)
}

function send(socket: HubSocket, frame: Hub.ServerFrame): void {
  try {
    socket.send(encodeServerFrame(frame))
  } catch {
    // A socket that is closing misses the frame; its client resumes from its last `seq`.
  }
}
