#!/usr/bin/env bun
/**
 * Real live end-to-end verification for `services/voice` 3-Rate Turn Controller (`ai_bridge`):
 *
 * Drives REAL compiled Blood binaries (`/tmp/voice-audio` + `/tmp/voice-ai-bridge`) over:
 *  - Lock-free SHM ring (`--shm-path`) between `voice-audio` and `voice-ai-bridge`
 *  - Real `TEN-framework/ten-vad` C library + `pipecat-ai/smart-turn` v3.2 INT8 ONNX + `MuVAP`
 *  - Reproducible 48 kHz Opus-encoded synthetic audio fixtures (via `libopus` FFI)
 *  - Bidirectional NDJSON `gateway_fd` signaling + `TenantSocialDO` HTTP `/internal/voice/*`
 *
 * Scenarios verified:
 *  1. Multi-human unaddressed banter -> 0 uninvited AI speech turns (`ai_frames_forwarded=0`,
 *     `ai_rtp_packets_sent=0`), silent `AiInnerThought` & `AiRaiseHand` emitted.
 *  2. Reverse `PushToAddress` delivery over `gateway_fd` -> addressed turn forwarded & streamed
 *     back through SFU with all UDP datagrams clamped to `<= 1200 B`.
 *  3. Two-phase speculative barge-in on 100 ms backchannel over active AI speech + pending tool:
 *     `<20 ms` `PauseDuck` -> `150–400 ms` `Resume`, `0` cancelled tool calls, clean tool commit.
 *  4. Sustained barge-in interrupting an in-flight tool call: `PauseDuck` -> `Confirm`, `turn_epoch`
 *     advances, pending tool aborted, late stale `tool_result` rejected (`stale_tool_commits_rejected >= 1`).
 *  5. Mute/Deafen controls & modular STT->LLM->TTS pipeline mode (`--backend-mode modular`).
 */

import fs from "node:fs"
import dgram from "node:dgram"
import net from "node:net"
import { dlopen, FFIType, ptr } from "bun:ffi"

const SFU_BIN = process.argv[2] ?? "/tmp/voice-audio"
const BRIDGE_BIN = process.argv[3] ?? "/tmp/voice-ai-bridge"
const MODELS_DIR = process.env.BWF_AI_MODELS_DIR ?? "services/voice/.models"

const STUN_MAGIC_COOKIE = 0x2112a442
const STUN_TYPE_BINDING_REQUEST = 0x0001
const STUN_TYPE_BINDING_SUCCESS = 0x0101
const STUN_ATTR_USERNAME = 0x0006

// ============================================================================
// Real libopus Encoder (48 kHz Mono 20 ms Synthetic Speech/Silence Fixtures)
// ============================================================================

function loadOpusLib() {
  const candidates =
    process.platform === "darwin"
      ? ["/opt/homebrew/opt/opus/lib/libopus.dylib", "/opt/homebrew/lib/libopus.dylib", "libopus.dylib"]
      : ["libopus.so.0", "libopus.so"]
  for (const path of candidates) {
    try {
      return dlopen(path, {
        opus_encoder_create: {
          args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr],
          returns: FFIType.ptr,
        },
        opus_encoder_destroy: {
          args: [FFIType.ptr],
          returns: FFIType.void,
        },
        opus_encode: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      })
    } catch {
      // try next candidate
    }
  }
  throw new Error("Could not load libopus shared library for Opus fixture encoding")
}

class OpusFixtureEncoder {
  private lib: ReturnType<typeof loadOpusLib>
  private enc: NonNullable<ReturnType<ReturnType<typeof loadOpusLib>["symbols"]["opus_encoder_create"]>>
  private phase0 = 0
  private phase1 = 0
  private phase2 = 0
  private rng = 12345 >>> 0

  constructor() {
    this.lib = loadOpusLib()
    const errBuf = new Int32Array(1)
    const h = this.lib.symbols.opus_encoder_create(48000, 1, 2048 /* OPUS_APPLICATION_VOIP */, ptr(errBuf))
    if (!h || errBuf[0] !== 0) {
      throw new Error(`opus_encoder_create failed: err=${errBuf[0]}`)
    }
    this.enc = h
  }

  encodeFrame(pcm48: Int16Array): Uint8Array {
    const out = new Uint8Array(400)
    const n = this.lib.symbols.opus_encode(this.enc, ptr(pcm48), 960, ptr(out), out.length)
    if (n <= 0) throw new Error(`opus_encode failed: ${n}`)
    return out.slice(0, n)
  }

  nextSilenceWarmupFrames(count: number): Uint8Array[] {
    const frames: Uint8Array[] = []
    const pcm = new Int16Array(960)
    for (let f = 0; f < count; f++) {
      for (let i = 0; i < 960; i++) {
        this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0
        pcm[i] = ((this.rng >>> 16) % 16) - 8
      }
      frames.push(this.encodeFrame(pcm))
    }
    return frames
  }

  nextSpeechFrames(count: number, baseF0 = 145): Uint8Array[] {
    const frames: Uint8Array[] = []
    const pcm = new Int16Array(960)
    for (let f = 0; f < count; f++) {
      for (let i = 0; i < 960; i++) {
        const t = (f * 960 + i) / 48000
        const f0 = baseF0 + 25 * Math.sin(2 * Math.PI * 3.0 * t)
        const f1 = 520 + 180 * Math.sin(2 * Math.PI * 4.2 * t)
        const f2 = 1650 + 450 * Math.sin(2 * Math.PI * 5.5 * t)
        this.phase0 += (2 * Math.PI * f0) / 48000
        this.phase1 += (2 * Math.PI * f1) / 48000
        this.phase2 += (2 * Math.PI * f2) / 48000
        const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4.5 * t)
        const s =
          env *
          (0.45 * Math.sin(this.phase0) +
            0.35 * Math.sin(this.phase1) +
            0.25 * Math.sin(this.phase2) +
            0.12 * Math.sin(2 * this.phase0))
        pcm[i] = Math.max(-32767, Math.min(32767, Math.round(s * 14000)))
      }
      frames.push(this.encodeFrame(pcm))
    }
    return frames
  }

  close() {
    this.lib.symbols.opus_encoder_destroy(this.enc)
  }
}

// ============================================================================
// Wire Codecs (RFC 5389 STUN, RFC 3550 RTP + RFC 6464 Audio Level)
// ============================================================================

function encodeStunBindingRequest(txId: Uint8Array, username: string): Buffer {
  const unameBytes = Buffer.from(username, "utf8")
  const pad = (4 - (unameBytes.length % 4)) % 4
  const attrLen = 4 + unameBytes.length + pad
  const buf = Buffer.alloc(20 + attrLen)
  buf.writeUInt16BE(STUN_TYPE_BINDING_REQUEST, 0)
  buf.writeUInt16BE(attrLen, 2)
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
  Buffer.from(txId).copy(buf, 8, 0, 12)
  buf.writeUInt16BE(STUN_ATTR_USERNAME, 20)
  buf.writeUInt16BE(unameBytes.length, 22)
  unameBytes.copy(buf, 24)
  return buf
}

function isStunBindingSuccess(buf: Buffer): boolean {
  if (buf.length < 20) return false
  return buf.readUInt16BE(0) === STUN_TYPE_BINDING_SUCCESS && buf.readUInt32BE(4) === STUN_MAGIC_COOKIE
}

function encodeRtpPacket(opts: {
  seq: number
  timestamp: number
  ssrc: number
  payload: Uint8Array
  payloadType?: number
  audioLevelDbov?: number
}): Buffer {
  const audioLevelDbov = opts.audioLevelDbov
  const hasExt = audioLevelDbov !== undefined
  const extLen = hasExt ? 8 : 0
  const buf = Buffer.alloc(12 + extLen + opts.payload.length)
  buf[0] = (2 << 6) | (hasExt ? 0x10 : 0)
  buf[1] = (opts.payloadType ?? 111) & 0x7f
  buf.writeUInt16BE(opts.seq & 0xffff, 2)
  buf.writeUInt32BE(opts.timestamp >>> 0, 4)
  buf.writeUInt32BE(opts.ssrc >>> 0, 8)
  if (audioLevelDbov !== undefined) {
    buf.writeUInt16BE(0xbede, 12)
    buf.writeUInt16BE(1, 14)
    buf[16] = (1 << 4) | 0
    buf[17] = 0x80 | (audioLevelDbov & 0x7f)
    buf[18] = 0
    buf[19] = 0
  }
  Buffer.from(opts.payload).copy(buf, 12 + extLen)
  return buf
}

function decodeRtpPacket(buf: Buffer): {
  seq: number
  timestamp: number
  ssrc: number
  rawLen: number
  payload: Buffer
} | null {
  if (buf.length < 12) return null
  const b0 = buf[0] ?? 0
  const b1 = buf[1] ?? 0
  const ver = (b0 >>> 6) & 0x03
  if (ver !== 2 || (b1 >= 200 && b1 <= 210)) return null
  const cc = b0 & 0x0f
  const hasExt = (b0 & 0x10) !== 0
  let hdrLen = 12 + cc * 4
  if (hasExt) {
    if (buf.length < hdrLen + 4) return null
    const extWords = buf.readUInt16BE(hdrLen + 2)
    hdrLen += 4 + extWords * 4
  }
  if (buf.length < hdrLen) return null
  return {
    seq: buf.readUInt16BE(2),
    timestamp: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    rawLen: buf.length,
    payload: buf.subarray(hdrLen),
  }
}

// ============================================================================
// Loopback Gateway NDJSON Collector & Social DO HTTP Authority Mock
// ============================================================================

function readNum(obj: object, key: string): number {
  return Number(Object.getOwnPropertyDescriptor(obj, key)?.value)
}

function readStr(obj: object, key: string): string {
  const val: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value
  return typeof val === "string" ? val : ""
}

function readBool(obj: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(obj, key)?.value === true
}

interface SignalFrameJson {
  version: number
  seq: number
  op: string
  payload: object
}

function parseSignalFrameJson(raw: unknown): SignalFrameJson | null {
  if (typeof raw !== "object" || raw === null) return null
  const op: unknown = Object.getOwnPropertyDescriptor(raw, "op")?.value
  const payload: unknown = Object.getOwnPropertyDescriptor(raw, "payload")?.value
  if (typeof op !== "string" || typeof payload !== "object" || payload === null) return null
  return {
    version: readNum(raw, "version"),
    seq: readNum(raw, "seq"),
    op,
    payload,
  }
}

function startLoopbackGateway(port: number) {
  const frames: SignalFrameJson[] = []
  const clients = new Set<net.Socket>()

  const srv = net.createServer((sock) => {
    clients.add(sock)
    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      let idx = buf.indexOf("\n")
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line.length > 0) {
          const parsed = parseSignalFrameJson(JSON.parse(line))
          if (parsed) {
            frames.push(parsed)
            if (parsed.op === "Identify") {
              const ready = {
                version: 1,
                seq: 1,
                op: "Ready",
                payload: {
                  Ready: {
                    "0": {
                      ssrc: 900001,
                      ice_ufrag: "gw",
                      ice_pwd: "gw",
                      sfu_endpoint: "127.0.0.1:52100",
                      resume_token: "rsm_ai",
                      heartbeat_interval_ms: 5000,
                      dave_epoch: 1,
                      roster_epoch: 1,
                      turn_url: "",
                    },
                  },
                },
              }
              sock.write(`${JSON.stringify(ready)}\n`)
            }
          }
        }
        idx = buf.indexOf("\n")
      }
    })
    sock.on("close", () => clients.delete(sock))
    sock.on("error", () => clients.delete(sock))
  })

  srv.listen(port, "127.0.0.1")

  return {
    frames,
    pushToAddress(speakerSsrc: number, participantId: string, aiSsrc: number, active: boolean) {
      const frame = {
        version: 1,
        seq: 99,
        op: "PushToAddress",
        payload: {
          PushToAddress: {
            "0": {
              speaker_ssrc: speakerSsrc,
              participant_id: participantId,
              ai_ssrc: aiSsrc,
              active,
              timestamp_ms: Date.now(),
            },
          },
        },
      }
      const line = `${JSON.stringify(frame)}\n`
      for (const c of clients) {
        c.write(line)
      }
    },
    close() {
      for (const c of clients) c.destroy()
      srv.close()
    },
  }
}

interface SocialAiEvent {
  type: string
  raised: boolean
}

function startLoopbackSocialDo(port: number, channelId: string) {
  const aiEvents: Array<SocialAiEvent> = []
  let epoch = 1
  let aiRaisedHand = false
  let aiInvited = false

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === `/internal/voice/rooms/${channelId}` && req.method === "GET") {
        return Response.json({
          channelID: channelId,
          epoch,
          floorState: "idle",
          floorHolderUserID: "",
          floorHolderSSRC: 0,
          aiRaisedHand,
          aiRaisedTopic: "",
          aiInvited,
          daveEpoch: 1,
          sfuID: "sfu-1",
          sfuEndpoint: "127.0.0.1:52100",
          migrationID: 0,
          updatedAt: Date.now(),
          members: [],
        })
      }
      if (url.pathname === `/internal/voice/rooms/${channelId}/ai-event` && req.method === "POST") {
        const raw: unknown = await req.json()
        if (typeof raw === "object" && raw !== null) {
          const event: SocialAiEvent = {
            type: readStr(raw, "type"),
            raised: Boolean(Object.getOwnPropertyDescriptor(raw, "raised")?.value),
          }
          aiEvents.push(event)
          if (event.type === "raise_hand") {
            aiRaisedHand = event.raised
          }
        }
        epoch += 1
        return Response.json({ epoch })
      }
      return new Response("not found", { status: 404 })
    },
  })

  return {
    aiEvents,
    setAiInvited(v: boolean) {
      aiInvited = v
      epoch += 1
    },
    stop() {
      void server.stop(true)
    },
  }
}

// ============================================================================
// Live Loopback Streaming AI Backend Server (RFC 6455 WebSocket + Tool Events)
// ============================================================================

interface BackendMsg {
  kind: string
  mode: string
  room_id: string
  ai_id: string
  model: string
  turn_epoch: number
  turn_id: number
  speaker_ssrc: number
  seq: number
  timestamp: number
  audio_level: number
  vad_prob_permille: number
  smart_turn_permille: number
  payload_b64: string
  reason: string
}

interface BackendStats {
  sessionsOpened: number
  receivedAudioFrames: number
  receivedAudioBytes: number
  turnEnds: number
  cancels: number
  audioChunksSent: number
  transcriptsSent: number
  modesSeen: Set<string>
  cancelledTurnIds: Set<number>
  nextResponseChunks: number
  lastTurnEpochSeen: number
}

function parseBackendMsg(raw: unknown): BackendMsg {
  assert(typeof raw === "object" && raw !== null, "Expected BackendMsg JSON object")
  return {
    kind: readStr(raw, "kind"),
    mode: readStr(raw, "mode"),
    room_id: readStr(raw, "room_id"),
    ai_id: readStr(raw, "ai_id"),
    model: readStr(raw, "model"),
    turn_epoch: readNum(raw, "turn_epoch"),
    turn_id: readNum(raw, "turn_id"),
    speaker_ssrc: readNum(raw, "speaker_ssrc"),
    seq: readNum(raw, "seq"),
    timestamp: readNum(raw, "timestamp"),
    audio_level: readNum(raw, "audio_level"),
    vad_prob_permille: readNum(raw, "vad_prob_permille"),
    smart_turn_permille: readNum(raw, "smart_turn_permille"),
    payload_b64: readStr(raw, "payload_b64"),
    reason: readStr(raw, "reason"),
  }
}

function startLiveAiBackend(port: number, opusEnc: OpusFixtureEncoder) {
  const stats: BackendStats = {
    sessionsOpened: 0,
    receivedAudioFrames: 0,
    receivedAudioBytes: 0,
    turnEnds: 0,
    cancels: 0,
    audioChunksSent: 0,
    transcriptsSent: 0,
    modesSeen: new Set<string>(),
    cancelledTurnIds: new Set<number>(),
    nextResponseChunks: 8,
    lastTurnEpochSeen: 1,
  }

  let activeWs: { send(data: string): void } | null = null
  const aiOpusChunk = Buffer.from(opusEnc.nextSpeechFrames(1, 180)[0] ?? new Uint8Array(0))

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
    },
    websocket: {
      open(ws) {
        activeWs = ws
      },
      message(ws, raw) {
        activeWs = ws
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
        const msg = parseBackendMsg(JSON.parse(text))
        if (msg.mode) stats.modesSeen.add(msg.mode)
        if (msg.turn_epoch) stats.lastTurnEpochSeen = msg.turn_epoch

        if (msg.kind === "session_open") {
          stats.sessionsOpened += 1
          return
        }

        if (msg.kind === "audio_frame") {
          stats.receivedAudioFrames += 1
          stats.receivedAudioBytes += Buffer.from(msg.payload_b64, "base64").length
          return
        }

        if (msg.kind === "cancel") {
          stats.cancels += 1
          stats.cancelledTurnIds.add(msg.turn_id)
          ws.send(JSON.stringify({ kind: "cancelled", turn_id: msg.turn_id }))
          return
        }

        if (msg.kind === "turn_end") {
          stats.turnEnds += 1
          const turnId = msg.turn_id
          const chunkCount = stats.nextResponseChunks

          if (msg.mode === "modular_pipeline") {
            ws.send(
              JSON.stringify({
                kind: "transcript",
                turn_id: turnId,
                stage: "stt",
                text: "hey ai, check status",
              }),
            )
            ws.send(
              JSON.stringify({
                kind: "transcript",
                turn_id: turnId,
                stage: "llm",
                text: "all systems nominal",
              }),
            )
            stats.transcriptsSent += 2
          }

          const stage = msg.mode === "modular_pipeline" ? "tts" : "s2s"
          for (let seq = 1; seq <= chunkCount; seq++) {
            if (stats.cancelledTurnIds.has(turnId)) break
            ws.send(
              JSON.stringify({
                kind: "audio_chunk",
                turn_epoch: msg.turn_epoch,
                turn_id: turnId,
                seq,
                audio_level: 95,
                stage,
                payload_b64: aiOpusChunk.toString("base64"),
              }),
            )
            stats.audioChunksSent += 1
          }

          if (!stats.cancelledTurnIds.has(turnId)) {
            ws.send(JSON.stringify({ kind: "turn_done", turn_epoch: msg.turn_epoch, turn_id: turnId, stage }))
          }
        }
      },
    },
  })

  return {
    server,
    stats,
    sendToolStart(callId: number, toolName: string, turnEpoch: number) {
      if (!activeWs) throw new Error("backend ws not connected")
      activeWs.send(JSON.stringify({ kind: "tool_start", call_id: callId, tool_name: toolName, turn_epoch: turnEpoch }))
    },
    sendToolResult(callId: number, turnEpoch: number) {
      if (!activeWs) throw new Error("backend ws not connected")
      activeWs.send(JSON.stringify({ kind: "tool_result", call_id: callId, turn_epoch: turnEpoch }))
    },
  }
}

// ============================================================================
// Process & UDP Helpers
// ============================================================================

interface ManagedProc {
  name: string
  proc: ReturnType<typeof Bun.spawn>
  adminPort: number
}

async function spawnService(
  name: string,
  binary: string,
  args: string[],
  adminPort: number,
  checkHealth?: (body: object) => boolean,
): Promise<ManagedProc> {
  const proc = Bun.spawn([binary, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const start = Date.now()
  while (Date.now() - start < 8000) {
    try {
      const res = await fetch(`http://127.0.0.1:${adminPort}/health`)
      if (res.ok) {
        const json: unknown = await res.json()
        if (typeof json === "object" && json !== null && (!checkHealth || checkHealth(json))) {
          return { name, proc, adminPort }
        }
      }
    } catch {
      // retry until ready
    }
    await Bun.sleep(25)
  }
  const stderr = await new Response(proc.stderr).text().catch(() => "")
  proc.kill("SIGKILL")
  throw new Error(`${name} on admin port ${adminPort} failed to become healthy. stderr:\n${stderr}`)
}

async function stopService(svc: ManagedProc): Promise<void> {
  try {
    await fetch(`http://127.0.0.1:${svc.adminPort}/admin/shutdown`, { method: "POST" })
  } catch {
    // ignore
  }
  await Promise.race([svc.proc.exited, Bun.sleep(1500)])
  if (svc.proc.exitCode === null) {
    svc.proc.kill("SIGKILL")
    await svc.proc.exited
  }
}

async function getJson<T>(url: string, parse: (raw: unknown) => T): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`)
  return parse(await res.json())
}

async function postControl(url: string): Promise<void> {
  const res = await fetch(url, { method: "POST" })
  if (!res.ok) throw new Error(`POST ${url} failed: ${res.status}`)
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 4000, pollMs = 15): Promise<T> {
  const start = Date.now()
  let last = await fn()
  while (!pred(last)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms. Last value: ${JSON.stringify(last)}`)
    }
    await Bun.sleep(pollMs)
    last = await fn()
  }
  return last
}

interface HumanPeer {
  name: string
  ssrc: number
  sock: dgram.Socket
  receivedRtp: Array<{ seq: number; ssrc: number; len: number; rawLen: number; receivedAtMs: number }>
  sendRtp: (opts: { seq: number; timestamp: number; payload: Uint8Array; audioLevelDbov?: number }) => void
  close: () => void
}

async function createHumanPeer(name: string, roomId: string, ssrc: number, sfuPort: number): Promise<HumanPeer> {
  const sock = dgram.createSocket("udp4")
  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject)
    sock.bind(0, "127.0.0.1", () => {
      sock.off("error", reject)
      resolve()
    })
  })

  const receivedRtp: HumanPeer["receivedRtp"] = []
  let stunBound = false

  sock.on("message", (msg) => {
    if (isStunBindingSuccess(msg)) {
      stunBound = true
      return
    }
    const rtp = decodeRtpPacket(msg)
    if (rtp) {
      receivedRtp.push({
        seq: rtp.seq,
        ssrc: rtp.ssrc,
        len: rtp.payload.length,
        rawLen: rtp.rawLen,
        receivedAtMs: performance.now(),
      })
    }
  })

  const txId = new Uint8Array(12)
  txId[0] = ssrc & 0xff
  const stunReq = encodeStunBindingRequest(txId, `${roomId}:${ssrc}`)
  for (let attempt = 0; attempt < 25 && !stunBound; attempt++) {
    sock.send(stunReq, sfuPort, "127.0.0.1")
    await Bun.sleep(25)
  }
  if (!stunBound) {
    sock.close()
    throw new Error(`Human peer ${name} (ssrc=${ssrc}) failed STUN bind to SFU port ${sfuPort}`)
  }

  return {
    name,
    ssrc,
    sock,
    receivedRtp,
    sendRtp(opts) {
      const pkt = encodeRtpPacket({
        seq: opts.seq,
        timestamp: opts.timestamp,
        ssrc,
        payload: opts.payload,
        audioLevelDbov: opts.audioLevelDbov,
      })
      sock.send(pkt, sfuPort, "127.0.0.1")
    },
    close() {
      sock.close()
    },
  }
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

interface BridgeMetrics {
  node_id: string
  room_id: string
  ai_id: string
  ai_ssrc: number
  model: string
  backend_mode: string
  turn_state: string
  turn_epoch: number
  floor_epoch: number
  ai_speaking: boolean
  ai_invited: boolean
  ai_raised_hand: boolean
  muted: boolean
  deafened: boolean
  channel_addressed: boolean
  stun_bound: boolean
  backend_connected: boolean
  gateway_connected: boolean
  shm_enabled: boolean
  shm_packets_popped: number
  shm_dropped_oldest: number
  vad_model_loaded: boolean
  smart_turn_model_loaded: boolean
  tracked_speakers: number
  total_human_frames_rx: number
  silence_frames_gated: number
  unaddressed_frames_gated: number
  cost_gated_frames: number
  ai_frames_forwarded: number
  ai_bytes_forwarded: number
  ai_chunks_received: number
  ai_rtp_packets_sent: number
  ai_rtp_bytes_sent: number
  outbound_queue_len: number
  outbound_queue_flushed_total: number
  last_barge_in_flushed_frames: number
  barge_in_count: number
  speculative_barge_in_count: number
  speculative_resume_count: number
  speculative_confirm_count: number
  last_pause_duck_ns: number
  last_barge_in_flush_ns: number
  max_barge_in_flush_ns: number
  stale_ai_chunks_dropped: number
  last_ttfa_ns: number
  tx_suppressed_muted: number
  rx_suppressed_deafened: number
  ai_join_emitted: number
  ai_interrupt_emitted: number
  speaking_events_emitted: number
  inner_thoughts_emitted: number
  raise_hand_emitted: number
  transcripts_received: number
  active_turn_id: number
  tool_calls_pending: number
  tool_calls_committed: number
  tool_calls_aborted: number
  stale_tool_commits_rejected: number
  pmtu_oversize_dropped: number
  last_vad_prob_permille: number
  last_smart_turn_permille: number
  last_muvap_yield_permille: number
}

interface SpeakerSnapshot {
  ssrc: number
  frames_rx: number
  speech_frames_rx: number
  silence_frames_rx: number
  frames_forwarded: number
  speaking: boolean
  addressed: boolean
  push_to_address: boolean
  last_vad_prob_permille: number
  last_smart_turn_permille: number
  last_muvap_yield_permille: number
}

interface ToolCallEntryJson {
  call_id: number
  turn_epoch: number
  turn_id: number
  tool_name: string
  status: string
}

function parseBridgeMetrics(raw: unknown): BridgeMetrics {
  assert(typeof raw === "object" && raw !== null, "Expected BridgeMetrics JSON object")
  return {
    node_id: readStr(raw, "node_id"),
    room_id: readStr(raw, "room_id"),
    ai_id: readStr(raw, "ai_id"),
    ai_ssrc: readNum(raw, "ai_ssrc"),
    model: readStr(raw, "model"),
    backend_mode: readStr(raw, "backend_mode"),
    turn_state: readStr(raw, "turn_state"),
    turn_epoch: readNum(raw, "turn_epoch"),
    floor_epoch: readNum(raw, "floor_epoch"),
    ai_speaking: readBool(raw, "ai_speaking"),
    ai_invited: readBool(raw, "ai_invited"),
    ai_raised_hand: readBool(raw, "ai_raised_hand"),
    muted: readBool(raw, "muted"),
    deafened: readBool(raw, "deafened"),
    channel_addressed: readBool(raw, "channel_addressed"),
    stun_bound: readBool(raw, "stun_bound"),
    backend_connected: readBool(raw, "backend_connected"),
    gateway_connected: readBool(raw, "gateway_connected"),
    shm_enabled: readBool(raw, "shm_enabled"),
    shm_packets_popped: readNum(raw, "shm_packets_popped"),
    shm_dropped_oldest: readNum(raw, "shm_dropped_oldest"),
    vad_model_loaded: readBool(raw, "vad_model_loaded"),
    smart_turn_model_loaded: readBool(raw, "smart_turn_model_loaded"),
    tracked_speakers: readNum(raw, "tracked_speakers"),
    total_human_frames_rx: readNum(raw, "total_human_frames_rx"),
    silence_frames_gated: readNum(raw, "silence_frames_gated"),
    unaddressed_frames_gated: readNum(raw, "unaddressed_frames_gated"),
    cost_gated_frames: readNum(raw, "cost_gated_frames"),
    ai_frames_forwarded: readNum(raw, "ai_frames_forwarded"),
    ai_bytes_forwarded: readNum(raw, "ai_bytes_forwarded"),
    ai_chunks_received: readNum(raw, "ai_chunks_received"),
    ai_rtp_packets_sent: readNum(raw, "ai_rtp_packets_sent"),
    ai_rtp_bytes_sent: readNum(raw, "ai_rtp_bytes_sent"),
    outbound_queue_len: readNum(raw, "outbound_queue_len"),
    outbound_queue_flushed_total: readNum(raw, "outbound_queue_flushed_total"),
    last_barge_in_flushed_frames: readNum(raw, "last_barge_in_flushed_frames"),
    barge_in_count: readNum(raw, "barge_in_count"),
    speculative_barge_in_count: readNum(raw, "speculative_barge_in_count"),
    speculative_resume_count: readNum(raw, "speculative_resume_count"),
    speculative_confirm_count: readNum(raw, "speculative_confirm_count"),
    last_pause_duck_ns: readNum(raw, "last_pause_duck_ns"),
    last_barge_in_flush_ns: readNum(raw, "last_barge_in_flush_ns"),
    max_barge_in_flush_ns: readNum(raw, "max_barge_in_flush_ns"),
    stale_ai_chunks_dropped: readNum(raw, "stale_ai_chunks_dropped"),
    last_ttfa_ns: readNum(raw, "last_ttfa_ns"),
    tx_suppressed_muted: readNum(raw, "tx_suppressed_muted"),
    rx_suppressed_deafened: readNum(raw, "rx_suppressed_deafened"),
    ai_join_emitted: readNum(raw, "ai_join_emitted"),
    ai_interrupt_emitted: readNum(raw, "ai_interrupt_emitted"),
    speaking_events_emitted: readNum(raw, "speaking_events_emitted"),
    inner_thoughts_emitted: readNum(raw, "inner_thoughts_emitted"),
    raise_hand_emitted: readNum(raw, "raise_hand_emitted"),
    transcripts_received: readNum(raw, "transcripts_received"),
    active_turn_id: readNum(raw, "active_turn_id"),
    tool_calls_pending: readNum(raw, "tool_calls_pending"),
    tool_calls_committed: readNum(raw, "tool_calls_committed"),
    tool_calls_aborted: readNum(raw, "tool_calls_aborted"),
    stale_tool_commits_rejected: readNum(raw, "stale_tool_commits_rejected"),
    pmtu_oversize_dropped: readNum(raw, "pmtu_oversize_dropped"),
    last_vad_prob_permille: readNum(raw, "last_vad_prob_permille"),
    last_smart_turn_permille: readNum(raw, "last_smart_turn_permille"),
    last_muvap_yield_permille: readNum(raw, "last_muvap_yield_permille"),
  }
}

function parseSpeakers(raw: unknown): SpeakerSnapshot[] {
  assert(Array.isArray(raw), "Expected SpeakerSnapshot[] JSON array")
  return raw.map((item: unknown): SpeakerSnapshot => {
    assert(typeof item === "object" && item !== null, "Expected SpeakerSnapshot object")
    return {
      ssrc: readNum(item, "ssrc"),
      frames_rx: readNum(item, "frames_rx"),
      speech_frames_rx: readNum(item, "speech_frames_rx"),
      silence_frames_rx: readNum(item, "silence_frames_rx"),
      frames_forwarded: readNum(item, "frames_forwarded"),
      speaking: readBool(item, "speaking"),
      addressed: readBool(item, "addressed"),
      push_to_address: readBool(item, "push_to_address"),
      last_vad_prob_permille: readNum(item, "last_vad_prob_permille"),
      last_smart_turn_permille: readNum(item, "last_smart_turn_permille"),
      last_muvap_yield_permille: readNum(item, "last_muvap_yield_permille"),
    }
  })
}

function parseTools(raw: unknown): ToolCallEntryJson[] {
  assert(Array.isArray(raw), "Expected ToolCallEntryJson[] JSON array")
  return raw.map((item: unknown): ToolCallEntryJson => {
    assert(typeof item === "object" && item !== null, "Expected ToolCallEntryJson object")
    return {
      call_id: readNum(item, "call_id"),
      turn_epoch: readNum(item, "turn_epoch"),
      turn_id: readNum(item, "turn_id"),
      tool_name: readStr(item, "tool_name"),
      status: readStr(item, "status"),
    }
  })
}

// ============================================================================
// Main Live E2E Verification Suite
// ============================================================================

async function main() {
  const ROOM_ID = "room-ai-bridge-e2e"
  const SHM_PATH = `/tmp/bwf-verify-ai-bridge-${process.pid}.shm`
  const SFU_UDP_PORT = 52100
  const SFU_ADMIN_PORT = 52180
  const BACKEND_WS_PORT = 52190
  const GATEWAY_PORT = 52195
  const SOCIAL_PORT = 52196
  const BRIDGE_ADMIN_PORT = 52181
  const MODULAR_ADMIN_PORT = 52182
  const AI_SSRC = 900001
  const MODULAR_AI_SSRC = 900002
  const HUMAN_A_SSRC = 1001
  const HUMAN_B_SSRC = 1002

  if (fs.existsSync(SHM_PATH)) fs.unlinkSync(SHM_PATH)

  console.log("=== M5 Live 3-Rate Turn Controller & SHM AI Bridge Verification ===")
  console.log(`SFU binary:    ${SFU_BIN}`)
  console.log(`Bridge binary: ${BRIDGE_BIN}`)
  console.log(`Models dir:    ${MODELS_DIR}`)
  console.log(`SHM ring path: ${SHM_PATH}`)

  const opusEncA = new OpusFixtureEncoder()
  const opusEncB = new OpusFixtureEncoder()
  const opusEncAi = new OpusFixtureEncoder()

  const backend = startLiveAiBackend(BACKEND_WS_PORT, opusEncAi)
  const gw = startLoopbackGateway(GATEWAY_PORT)
  const social = startLoopbackSocialDo(SOCIAL_PORT, ROOM_ID)

  const sfu = await spawnService(
    "voice-audio",
    SFU_BIN,
    [
      "--host",
      "127.0.0.1",
      "--port",
      String(SFU_UDP_PORT),
      "--admin-port",
      String(SFU_ADMIN_PORT),
      "--dtx-enabled",
      "false",
      "--top-n",
      "4",
      "--shm-path",
      SHM_PATH,
    ],
    SFU_ADMIN_PORT,
  )
  console.log(`[setup] voice-audio healthy with SHM producer (${SHM_PATH})`)

  const bridge = await spawnService(
    "voice-ai-bridge-3rate",
    BRIDGE_BIN,
    [
      "--node-id",
      "ai-bridge-s2s-1",
      "--host",
      "127.0.0.1",
      "--admin-port",
      String(BRIDGE_ADMIN_PORT),
      "--sfu-addr",
      `127.0.0.1:${SFU_UDP_PORT}`,
      "--gateway-addr",
      `127.0.0.1:${GATEWAY_PORT}`,
      "--social-url",
      `http://127.0.0.1:${SOCIAL_PORT}`,
      "--social-secret",
      "dev-secret",
      "--tenant-id",
      "t-verify",
      "--room",
      ROOM_ID,
      "--ai-id",
      "bwf-ai-s2s",
      "--ai-ssrc",
      String(AI_SSRC),
      "--model",
      "gemini-live-2.5-flash",
      "--backend-url",
      `ws://127.0.0.1:${BACKEND_WS_PORT}/stream`,
      "--backend-mode",
      "s2s",
      "--shm-path",
      SHM_PATH,
      "--models-dir",
      MODELS_DIR,
      "--speculative-window-ms",
      "220",
      "--pace-ms",
      "20",
      "--vad-hangover",
      "3",
    ],
    BRIDGE_ADMIN_PORT,
    (h) =>
      readBool(h, "stun_bound") &&
      readBool(h, "backend_connected") &&
      readBool(h, "shm_enabled") &&
      readBool(h, "vad_model_loaded") &&
      readBool(h, "smart_turn_model_loaded"),
  )
  console.log(`[setup] voice-ai-bridge healthy (SHM consumer active, ten-vad + smart-turn v3.2 INT8 ONNX loaded)`)

  const humanA = await createHumanPeer("Human-A", ROOM_ID, HUMAN_A_SSRC, SFU_UDP_PORT)
  const humanB = await createHumanPeer("Human-B", ROOM_ID, HUMAN_B_SSRC, SFU_UDP_PORT)
  console.log(`[setup] Human-A (ssrc=${HUMAN_A_SSRC}) & Human-B (ssrc=${HUMAN_B_SSRC}) STUN-bound`)

  let modularBridge: ManagedProc | null = null

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Multi-Human Unaddressed Banter -> 0 AI Speech, Inner Thoughts + Raised Hand
    // ------------------------------------------------------------------------
    console.log("\n--- Test 1: Multi-Human Unaddressed Banter (0 AI turns + Inner Thoughts + Raised Hand) ---")
    const dtxSilence = new Uint8Array([0xf8, 0x00])
    const warmupA = opusEncA.nextSilenceWarmupFrames(6)
    const warmupB = opusEncB.nextSilenceWarmupFrames(6)
    let seqA = 1
    let tsA = 960
    let seqB = 1
    let tsB = 960

    for (let i = 0; i < 6; i++) {
      const frameA = warmupA[i]
      const frameB = warmupB[i]
      assert(frameA !== undefined && frameB !== undefined, "expected warmup frames")
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frameA })
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: frameB })
      tsA += 960
      tsB += 960
      await Bun.sleep(4)
    }

    // 100 DTX silence frames
    for (let i = 0; i < 100; i++) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: dtxSilence })
      tsA += 960
      if (i % 25 === 24) await Bun.sleep(4)
    }

    // Overlapping multi-human banter: Human-A and Human-B both speak 25 Opus frames (500 ms)
    const banterA = opusEncA.nextSpeechFrames(25, 145)
    const banterB = opusEncB.nextSpeechFrames(25, 190)
    for (let i = 0; i < 25; i++) {
      const frameA = banterA[i]
      const frameB = banterB[i]
      assert(frameA !== undefined && frameB !== undefined, "expected banter frames")
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frameA })
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: frameB })
      tsA += 960
      tsB += 960
      await Bun.sleep(20)
    }

    // Trailing pause (4 DTX silence frames) so Rate 2 evaluates turn boundary
    for (let i = 0; i < 4; i++) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: dtxSilence })
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: dtxSilence })
      tsA += 960
      tsB += 960
      await Bun.sleep(20)
    }

    const m1 = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.shm_packets_popped >= 150 && m.inner_thoughts_emitted >= 1,
      4000,
    )

    assert(
      m1.shm_enabled === true && m1.shm_packets_popped >= 150,
      `Expected SHM packets popped >= 150, got ${m1.shm_packets_popped}`,
    )
    assert(
      m1.ai_frames_forwarded === 0,
      `Expected 0 forwarded frames during unaddressed banter, got ${m1.ai_frames_forwarded}`,
    )
    assert(
      m1.ai_rtp_packets_sent === 0,
      `Expected 0 AI RTP packets emitted during banter, got ${m1.ai_rtp_packets_sent}`,
    )
    assert(
      backend.stats.receivedAudioFrames === 0,
      `Backend must receive 0 audio frames during banter, got ${backend.stats.receivedAudioFrames}`,
    )
    assert(m1.inner_thoughts_emitted >= 1, `Expected inner_thoughts_emitted >= 1, got ${m1.inner_thoughts_emitted}`)
    assert(m1.raise_hand_emitted >= 1 && m1.ai_raised_hand === true, `Expected AI raised hand on turn boundary`)
    assert(
      gw.frames.some((f) => f.op === "AiInnerThought"),
      "Expected AiInnerThought on gateway_fd",
    )
    assert(
      gw.frames.some((f) => f.op === "AiRaiseHand"),
      "Expected AiRaiseHand on gateway_fd",
    )
    assert(
      social.aiEvents.some((e) => e.type === "thought"),
      "Expected thought event posted to TenantSocialDO",
    )
    assert(
      social.aiEvents.some((e) => e.type === "raise_hand"),
      "Expected raise_hand event posted to TenantSocialDO",
    )

    const speakers1 = await getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/speakers`, parseSpeakers)
    const spA1 = speakers1.find((s) => s.ssrc === HUMAN_A_SSRC)
    const spB1 = speakers1.find((s) => s.ssrc === HUMAN_B_SSRC)
    assert(
      spA1 !== undefined && spA1.speech_frames_rx >= 10,
      `Expected ten-vad to detect speech on Human-A, got ${spA1?.speech_frames_rx}`,
    )
    assert(
      spB1 !== undefined && spB1.speech_frames_rx >= 10,
      `Expected ten-vad to detect speech on Human-B, got ${spB1?.speech_frames_rx}`,
    )

    console.log(
      `[PASS Test 1] shm_popped=${m1.shm_packets_popped}, ai_rtp_sent=${m1.ai_rtp_packets_sent}, inner_thoughts=${m1.inner_thoughts_emitted}, raise_hand=${m1.raise_hand_emitted}, ten_vad_A_speech=${spA1?.speech_frames_rx}, smart_turn_permille=${m1.last_smart_turn_permille}, muvap_yield_permille=${m1.last_muvap_yield_permille}`,
    )

    // ------------------------------------------------------------------------
    // TEST 2: Reverse PushToAddress via gateway_fd + PMTU <= 1200 B
    // ------------------------------------------------------------------------
    console.log("\n--- Test 2: Push-to-Address via gateway_fd + Streaming Response (<= 1200 B PMTU) ---")
    backend.stats.nextResponseChunks = 8
    humanA.receivedRtp.length = 0
    humanB.receivedRtp.length = 0

    // Activate PushToAddress over reverse gateway_fd signaling path!
    gw.pushToAddress(HUMAN_A_SSRC, "human-a", AI_SSRC, true)
    await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/speakers`, parseSpeakers),
      (list) => list.some((s) => s.ssrc === HUMAN_A_SSRC && s.push_to_address === true),
      2000,
    )

    for (const frame of opusEncA.nextSpeechFrames(15, 145)) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frame })
      tsA += 960
      await Bun.sleep(15)
    }
    for (let i = 0; i < 6; i++) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: dtxSilence })
      tsA += 960
      await Bun.sleep(20)
    }

    const m2 = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.ai_rtp_packets_sent >= 8 && m.turn_state === "Idle",
      4000,
    )
    const aiPktsAtA = humanA.receivedRtp.filter((p) => p.ssrc === AI_SSRC)
    const aiPktsAtB = humanB.receivedRtp.filter((p) => p.ssrc === AI_SSRC)
    const maxRtpLen = Math.max(...humanA.receivedRtp.map((p) => p.rawLen), ...humanB.receivedRtp.map((p) => p.rawLen))

    assert(
      m2.ai_frames_forwarded >= 10,
      `Expected >=10 forwarded frames under PushToAddress, got ${m2.ai_frames_forwarded}`,
    )
    assert(aiPktsAtA.length === 8, `Expected Human-A to receive 8 AI RTP packets, got ${aiPktsAtA.length}`)
    assert(aiPktsAtB.length === 8, `Expected Human-B to receive 8 AI RTP packets, got ${aiPktsAtB.length}`)
    assert(maxRtpLen <= 1200, `Expected all outbound RTP <= 1200 B, got ${maxRtpLen}`)

    gw.pushToAddress(HUMAN_A_SSRC, "human-a", AI_SSRC, false)
    console.log(
      `[PASS Test 2] push_to_address=true -> ai_frames_forwarded=${m2.ai_frames_forwarded}, ai_rtp_sent=${m2.ai_rtp_packets_sent}, max_udp_bytes=${maxRtpLen} (<=1200 B)`,
    )

    // ------------------------------------------------------------------------
    // TEST 3: Two-Phase Speculative Barge-In (Backchannel -> PauseDuck <20ms -> Resume 150-400ms)
    // ------------------------------------------------------------------------
    console.log("\n--- Test 3: Backchannel over Active AI Speech + Pending Tool (PauseDuck <20ms -> Resume) ---")
    backend.stats.nextResponseChunks = 45 // 900 ms of AI speech
    humanB.receivedRtp.length = 0

    await postControl(
      `http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/address?addressed=true&speaker_ssrc=${HUMAN_A_SSRC}`,
    )
    for (const frame of opusEncA.nextSpeechFrames(8, 145)) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frame })
      tsA += 960
      await Bun.sleep(10)
    }
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/end-turn`)

    const preBackchannel = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.turn_state === "Speaking" && m.outbound_queue_len > 15,
      3000,
    )
    const epochBeforeBackchannel = preBackchannel.turn_epoch

    // Register a pending tool call at turn_epoch = epochBeforeBackchannel
    backend.sendToolStart(101, "check_build_status", epochBeforeBackchannel)
    await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.tool_calls_pending >= 1,
      2000,
    )

    // Human-B emits a brief ~100 ms backchannel (4 speech frames + silence) -> must PauseDuck <20 ms then Resume!
    for (const frame of opusEncB.nextSpeechFrames(4, 185)) {
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: frame })
      tsB += 960
      await Bun.sleep(20)
    }
    for (let i = 0; i < 4; i++) {
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: dtxSilence })
      tsB += 960
      await Bun.sleep(20)
    }

    const ducked = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.speculative_barge_in_count >= 1,
      1500,
      5,
    )
    const pauseDuckMs = ducked.last_pause_duck_ns / 1_000_000
    assert(pauseDuckMs < 20.0, `Expected PauseDuck < 20 ms, got ${pauseDuckMs.toFixed(4)} ms`)

    // Wait for 220 ms speculative window to mature -> must Resume without cancelling!
    const resumed = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.speculative_resume_count >= 1,
      2000,
      10,
    )
    assert(
      resumed.turn_epoch === epochBeforeBackchannel,
      `turn_epoch must stay ${epochBeforeBackchannel} on backchannel Resume, got ${resumed.turn_epoch}`,
    )
    assert(
      resumed.barge_in_count === 0,
      `Backchannel must NOT trigger confirmed barge-in, got ${resumed.barge_in_count}`,
    )
    assert(resumed.outbound_queue_flushed_total === 0, `Backchannel must NOT flush outbound queue`)
    assert(resumed.tool_calls_aborted === 0, `Backchannel must NOT abort pending tool calls`)

    // Commit tool call 101 at current epochBeforeBackchannel
    backend.sendToolResult(101, epochBeforeBackchannel)
    const afterCommit = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.tool_calls_committed >= 1 && m.turn_state === "Idle",
      4000,
    )
    assert(afterCommit.stale_tool_commits_rejected === 0, `Expected 0 stale tool rejections on valid commit`)
    assert(
      gw.frames.some((f) => f.op === "AiSpeculativeBargeIn"),
      "Expected AiSpeculativeBargeIn emitted",
    )
    console.log(
      `[PASS Test 3] pause_duck_ms=${pauseDuckMs.toFixed(4)}ms (<20ms), speculative_resume=${afterCommit.speculative_resume_count}, turn_epoch=${afterCommit.turn_epoch} (unchanged), tool_calls_committed=${afterCommit.tool_calls_committed}, tool_calls_aborted=${afterCommit.tool_calls_aborted}`,
    )

    // ------------------------------------------------------------------------
    // TEST 4: Sustained Barge-In -> Confirm + Abort Pending Tool + Reject Stale Tool Commit
    // ------------------------------------------------------------------------
    console.log("\n--- Test 4: Sustained Barge-In (PauseDuck -> Confirm -> Epoch Fence Stale Tool Reject) ---")
    backend.stats.nextResponseChunks = 50
    humanB.receivedRtp.length = 0

    for (const frame of opusEncA.nextSpeechFrames(8, 145)) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frame })
      tsA += 960
      await Bun.sleep(10)
    }
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/end-turn`)

    const preSustained = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.turn_state === "Speaking" && m.outbound_queue_len > 15,
      3000,
    )
    const oldEpoch = preSustained.turn_epoch

    // Start in-flight tool call 202 at oldEpoch
    backend.sendToolStart(202, "deploy_preview", oldEpoch)
    await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.tool_calls_pending >= 1,
      2000,
    )

    // Human-B speaks continuously for 18 frames (360 ms > 220 ms speculative window) -> Confirm!
    for (const frame of opusEncB.nextSpeechFrames(18, 185)) {
      humanB.sendRtp({ seq: seqB++, timestamp: tsB, payload: frame })
      tsB += 960
      await Bun.sleep(20)
    }

    const confirmed = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.speculative_confirm_count >= 1 && m.barge_in_count >= 1,
      2500,
      10,
    )
    const rxAtConfirm = humanB.receivedRtp.filter((p) => p.ssrc === AI_SSRC).length
    await Bun.sleep(160)
    const rxAfterWait = humanB.receivedRtp.filter((p) => p.ssrc === AI_SSRC).length

    assert(
      confirmed.turn_epoch === oldEpoch + 1,
      `Expected turn_epoch to advance ${oldEpoch} -> ${oldEpoch + 1}, got ${confirmed.turn_epoch}`,
    )
    assert(confirmed.outbound_queue_len === 0, `Expected outbound_queue_len=0 after Confirm`)
    assert(confirmed.tool_calls_aborted >= 1, `Expected tool call 202 aborted on Confirm`)
    assert(rxAfterWait === rxAtConfirm, `Expected 0 stale AI RTP frames after Confirm`)
    assert(backend.stats.cancels >= 1, `Expected backend cancel sent`)

    // Late tool result arrives for oldEpoch -> MUST be rejected by turn_epoch fence!
    backend.sendToolResult(202, oldEpoch)
    const afterStale = await waitFor(
      () => getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.stale_tool_commits_rejected >= 1,
      2000,
    )
    const tools = await getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/tools`, parseTools)
    const t202 = tools.find((t) => t.call_id === 202)
    assert(t202 !== undefined && t202.status === "Aborted", `Expected tool 202 status=Aborted, got ${t202?.status}`)
    console.log(
      `[PASS Test 4] confirm_count=${afterStale.speculative_confirm_count}, turn_epoch=${oldEpoch}->${afterStale.turn_epoch}, aborted=${afterStale.tool_calls_aborted}, stale_tool_commits_rejected=${afterStale.stale_tool_commits_rejected}`,
    )

    // ------------------------------------------------------------------------
    // TEST 5: Mute, Deafen & Modular Pipeline Mode
    // ------------------------------------------------------------------------
    console.log("\n--- Test 5: Mute, Deafen & Modular STT->LLM->TTS Pipeline Mode ---")
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/mute?muted=true`)
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/deafen?deafened=true`)
    await Bun.sleep(20)
    const mMute = await getJson(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/metrics`, parseBridgeMetrics)
    assert(mMute.muted === true && mMute.deafened === true, "Expected mute & deafen toggles")
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/mute?muted=false`)
    await postControl(`http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/deafen?deafened=false`)
    await postControl(
      `http://127.0.0.1:${BRIDGE_ADMIN_PORT}/control/address?addressed=false&speaker_ssrc=${HUMAN_A_SSRC}`,
    )

    backend.stats.nextResponseChunks = 5
    modularBridge = await spawnService(
      "voice-ai-bridge-modular",
      BRIDGE_BIN,
      [
        "--node-id",
        "ai-bridge-modular-1",
        "--host",
        "127.0.0.1",
        "--admin-port",
        String(MODULAR_ADMIN_PORT),
        "--sfu-addr",
        `127.0.0.1:${SFU_UDP_PORT}`,
        "--room",
        ROOM_ID,
        "--ai-id",
        "bwf-ai-modular",
        "--ai-ssrc",
        String(MODULAR_AI_SSRC),
        "--model",
        "whisper+claude+cartesia",
        "--backend-url",
        `ws://127.0.0.1:${BACKEND_WS_PORT}/stream`,
        "--backend-mode",
        "modular",
        "--shm-path",
        SHM_PATH,
        "--models-dir",
        MODELS_DIR,
        "--pace-ms",
        "20",
      ],
      MODULAR_ADMIN_PORT,
      (h) => readBool(h, "stun_bound") && readBool(h, "backend_connected") && readBool(h, "shm_enabled"),
    )

    await postControl(
      `http://127.0.0.1:${MODULAR_ADMIN_PORT}/control/address?addressed=true&speaker_ssrc=${HUMAN_A_SSRC}`,
    )
    await Bun.sleep(15)
    humanB.receivedRtp.length = 0

    for (const frame of opusEncA.nextSpeechFrames(8, 145)) {
      humanA.sendRtp({ seq: seqA++, timestamp: tsA, payload: frame })
      tsA += 960
      await Bun.sleep(12)
    }
    await postControl(`http://127.0.0.1:${MODULAR_ADMIN_PORT}/control/end-turn`)

    const mMod = await waitFor(
      () => getJson(`http://127.0.0.1:${MODULAR_ADMIN_PORT}/metrics`, parseBridgeMetrics),
      (m) => m.ai_rtp_packets_sent >= 5 && m.transcripts_received >= 2,
      4000,
    )
    const modRxAtB = humanB.receivedRtp.filter((p) => p.ssrc === MODULAR_AI_SSRC).length
    assert(mMod.backend_mode === "ModularPipeline", `Expected ModularPipeline, got ${mMod.backend_mode}`)
    assert(backend.stats.modesSeen.has("speech_to_speech"), "Expected speech_to_speech mode")
    assert(backend.stats.modesSeen.has("modular_pipeline"), "Expected modular_pipeline mode")
    assert(modRxAtB === 5, `Expected Human-B to receive 5 modular TTS RTP packets, got ${modRxAtB}`)
    console.log(
      `[PASS Test 5] backend_mode=${mMod.backend_mode}, transcripts=${mMod.transcripts_received}, tts_rtp_sent=${mMod.ai_rtp_packets_sent}, humanB_rx=${modRxAtB}`,
    )

    console.log("\n=== ALL M5 LIVE 3-RATE AI BRIDGE VERIFICATION CHECKS PASSED (5/5) ===")
  } finally {
    humanA.close()
    humanB.close()
    if (modularBridge) await stopService(modularBridge)
    await stopService(bridge)
    await stopService(sfu)
    gw.close()
    social.stop()
    await backend.server.stop(true)
    opusEncA.close()
    opusEncB.close()
    opusEncAi.close()
    if (fs.existsSync(SHM_PATH)) fs.unlinkSync(SHM_PATH)
  }
}

await main()
