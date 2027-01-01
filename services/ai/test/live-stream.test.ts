import { describe, expect, test } from "bun:test"
import { endWhenReplaced, ResumableStreamBuffer } from "../src/live-stream.js"

function sseResponse(blocks: ReadonlyArray<string>): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const block of blocks) {
        controller.enqueue(encoder.encode(block))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

describe("ResumableStreamBuffer", () => {
  test("stamps monotonic event IDs and replays exact missed deltas on Last-Event-ID reconnect", async () => {
    const buffer = new ResumableStreamBuffer({ epoch: "ep1", maxEvents: 16 })
    const initial = buffer.wrap(
      new Request("https://opencode.internal/api/event"),
      sseResponse([
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"Hel"}}\n\n`,
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"lo "}}\n\n`,
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"world"}}\n\n`,
      ]),
    )
    const initialText = await initial.text()
    expect(initialText).toContain("id: ep1:1\n")
    expect(initialText).toContain("id: ep1:2\n")
    expect(initialText).toContain("id: ep1:3\n")

    // Reconnecting after offset 1 replays offsets 2 and 3 before piping live chunks.
    const resumed = buffer.wrap(
      new Request("https://opencode.internal/api/event", {
        headers: { "last-event-id": "ep1:1" },
      }),
      sseResponse([`data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"!"}}\n\n`]),
    )
    const resumedText = await resumed.text()
    expect(resumedText).not.toContain("id: ep1:1\n")
    expect(resumedText).toContain("id: ep1:2\n")
    expect(resumedText).toContain("id: ep1:3\n")
    expect(resumedText).toContain("id: ep1:4\n")
  })

  test("retires buffered session deltas when session.text.ended arrives", async () => {
    const buffer = new ResumableStreamBuffer({ epoch: "ep2" })
    const res = buffer.wrap(
      new Request("https://opencode.internal/api/event"),
      sseResponse([
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_done","delta":"a"}}\n\n`,
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_keep","delta":"b"}}\n\n`,
        `data: {"type":"session.text.ended","data":{"sessionID":"ses_done"}}\n\n`,
      ]),
    )
    await res.text()
    const replayed = buffer.replayAfter("ep2:0")
    // Old deltas for ses_done were retired; ses_keep delta + ses_done ended marker remain.
    expect(replayed.some((frame) => frame.includes('"delta":"a"'))).toBe(false)
    expect(replayed.some((frame) => frame.includes('"delta":"b"'))).toBe(true)
    expect(replayed.some((frame) => frame.includes('"session.text.ended"'))).toBe(true)
  })

  test("skips partial replay when buffer evicted past client cursor and composes with endWhenReplaced", async () => {
    const buffer = new ResumableStreamBuffer({ epoch: "ep3", maxEvents: 2 })
    const first = buffer.wrap(
      new Request("https://opencode.internal/api/event"),
      sseResponse([
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"1"}}\n\n`,
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"2"}}\n\n`,
        `data: {"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"3"}}\n\n`,
      ]),
    )
    await first.text()
    // Offset 1 was evicted (only 2 and 3 remain), so cursor ep3:0 must not emit a gapped replay.
    expect(buffer.replayAfter("ep3:0")).toEqual([])
    expect(buffer.replayAfter("ep3:1").length).toBe(2)

    const wrapped = endWhenReplaced(
      buffer.wrap(
        new Request("https://opencode.internal/api/event"),
        sseResponse([`data: {"type":"server.connected"}\n\n`]),
      ),
      { put: async () => {}, sync: async () => {} },
    )
    expect(await wrapped.text()).toContain("server.connected")
  })
})
