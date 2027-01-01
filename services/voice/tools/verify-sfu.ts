#!/usr/bin/env bun
/**
 * Real live headless UDP load, bandwidth & chaos verification for `services/voice` SFU.
 *
 * Drives the REAL compiled Blood `voice-audio` binary over real 127.0.0.1 UDP sockets:
 *  1. ICE-Lite STUN Binding Request/Response + NAT Rebinding (new ephemeral port).
 *  2. Opus DTX silence skipping -> >=60% egress bandwidth reduction during silence.
 *  3. RTCP NACK 500ms ring buffer retransmission + RTCP TWCC congestion feedback.
 *  4. Top-N active speaker capping (--top-n 4 across 10 simultaneous speakers).
 *  5. Origin -> Edge Relay cascading (1x origin uplink -> 5x local edge fan-out).
 *  6. 1,024 active streams load test -> p99 forward latency < 2.0 ms & flat RSS.
 *  7. Chaos failover: SIGKILL primary SFU mid-call -> all clients rebind to backup
 *     over real UDP in < 250 ms with 0 dropped calls.
 *  8. With a secret: only signed names get in, a known SSRC can't be taken over, signed relaying
 *     works, and a silent peer is dropped after 30 s.
 */

import fs from "node:fs"
import { createHmac } from "node:crypto"
import dgram from "node:dgram"

const BINARY = process.argv[2] ?? "/tmp/voice-audio"

const STUN_MAGIC_COOKIE = 0x2112a442
const STUN_TYPE_BINDING_REQUEST = 0x0001
const STUN_TYPE_BINDING_SUCCESS = 0x0101
const STUN_ATTR_USERNAME = 0x0006
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020

const RTCP_PT_RTPFB = 205
const RTCP_FMT_NACK = 1
const RTCP_FMT_TWCC = 15

// ============================================================================
// Wire Codecs (RFC 5389 STUN, RFC 3550 RTP, RFC 6464 Audio Level, RFC 4585 NACK, TWCC)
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

function decodeStunBindingSuccess(buf: Buffer): {
  txId: Buffer
  mappedIp: string
  mappedPort: number
} | null {
  if (buf.length < 20) return null
  const msgType = buf.readUInt16BE(0)
  const msgLen = buf.readUInt16BE(2)
  const magic = buf.readUInt32BE(4)
  if (msgType !== STUN_TYPE_BINDING_SUCCESS || magic !== STUN_MAGIC_COOKIE) return null
  const txId = buf.subarray(8, 20)
  let pos = 20
  const end = Math.min(buf.length, 20 + msgLen)
  let mappedIp = ""
  let mappedPort = 0
  while (pos + 4 <= end) {
    const attrType = buf.readUInt16BE(pos)
    const attrLen = buf.readUInt16BE(pos + 2)
    const valStart = pos + 4
    if (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS && attrLen >= 8) {
      const xport = buf.readUInt16BE(valStart + 2)
      const xip = buf.readUInt32BE(valStart + 4)
      mappedPort = xport ^ (STUN_MAGIC_COOKIE >>> 16)
      const ip = (xip ^ STUN_MAGIC_COOKIE) >>> 0
      mappedIp = `${(ip >>> 24) & 0xff}.${(ip >>> 16) & 0xff}.${(ip >>> 8) & 0xff}.${ip & 0xff}`
    }
    const padded = attrLen + ((4 - (attrLen % 4)) % 4)
    pos = valStart + padded
  }
  return { txId, mappedIp, mappedPort }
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
  const extLen = hasExt ? 8 : 0 // 4-byte ext header + 4-byte 1-byte ext element
  const buf = Buffer.alloc(12 + extLen + opts.payload.length)
  buf[0] = (2 << 6) | (hasExt ? 0x10 : 0)
  buf[1] = (opts.payloadType ?? 111) & 0x7f
  buf.writeUInt16BE(opts.seq & 0xffff, 2)
  buf.writeUInt32BE(opts.timestamp >>> 0, 4)
  buf.writeUInt32BE(opts.ssrc >>> 0, 8)
  if (audioLevelDbov !== undefined) {
    // RFC 6464 1-byte header extension (profile 0xBEDE, length 1 word = 4 bytes)
    buf.writeUInt16BE(0xbede, 12)
    buf.writeUInt16BE(1, 14)
    buf[16] = (1 << 4) | 0 // ext_id = 1, len = 1 byte (encoded as len-1 = 0)
    buf[17] = 0x80 | (audioLevelDbov & 0x7f) // V=1 + dBov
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
  headerLen: number
  payload: Buffer
} | null {
  if (buf.length < 12) return null
  const ver = (buf[0] >>> 6) & 0x03
  const pt = buf[1] & 0x7f
  if (ver !== 2 || (buf[1] >= 200 && buf[1] <= 210)) return null
  const cc = buf[0] & 0x0f
  const hasExt = (buf[0] & 0x10) !== 0
  let hdrLen = 12 + cc * 4
  if (hasExt) {
    if (buf.length < hdrLen + 4) return null
    const extWords = buf.readUInt16BE(hdrLen + 2)
    hdrLen += 4 + extWords * 4
  }
  if (buf.length < hdrLen) return null
  void pt
  return {
    seq: buf.readUInt16BE(2),
    timestamp: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    headerLen: hdrLen,
    payload: buf.subarray(hdrLen),
  }
}

function encodeRtcpNack(opts: {
  senderSsrc: number
  mediaSsrc: number
  entries: Array<{ pid: number; blp: number }>
}): Buffer {
  const buf = Buffer.alloc(12 + opts.entries.length * 4)
  buf[0] = (2 << 6) | RTCP_FMT_NACK
  buf[1] = RTCP_PT_RTPFB
  buf.writeUInt16BE(2 + opts.entries.length, 2)
  buf.writeUInt32BE(opts.senderSsrc >>> 0, 4)
  buf.writeUInt32BE(opts.mediaSsrc >>> 0, 8)
  opts.entries.forEach((e, idx) => {
    buf.writeUInt16BE(e.pid & 0xffff, 12 + idx * 4)
    buf.writeUInt16BE(e.blp & 0xffff, 14 + idx * 4)
  })
  return buf
}

function decodeRtcpTwcc(buf: Buffer): {
  senderSsrc: number
  mediaSsrc: number
  baseSeq: number
  pktCount: number
  refTime24: number
  fbPktCount: number
} | null {
  if (buf.length < 20) return null
  const ver = (buf[0] >>> 6) & 0x03
  const fmt = buf[0] & 0x1f
  const pt = buf[1]
  if (ver !== 2 || pt !== RTCP_PT_RTPFB || fmt !== RTCP_FMT_TWCC) return null
  return {
    senderSsrc: buf.readUInt32BE(4),
    mediaSsrc: buf.readUInt32BE(8),
    baseSeq: buf.readUInt16BE(12),
    pktCount: buf.readUInt16BE(14),
    refTime24: (buf[16] << 16) | (buf[17] << 8) | buf[18],
    fbPktCount: buf[19],
  }
}

// ============================================================================
// Process & Socket Helpers
// ============================================================================

interface SfuProc {
  proc: ReturnType<typeof Bun.spawn>
  udpPort: number
  adminPort: number
}

async function spawnSfu(args: string[], udpPort: number, adminPort: number, secret = ""): Promise<SfuProc> {
  const proc = Bun.spawn([BINARY, ...args], {
    env: { ...process.env, BWF_VOICE_TOKEN_SECRET: secret },
    stdout: "pipe",
    stderr: "pipe",
  })
  const start = Date.now()
  while (Date.now() - start < 5000) {
    try {
      const res = await fetch(`http://127.0.0.1:${adminPort}/health`)
      if (res.ok) {
        return { proc, udpPort, adminPort }
      }
    } catch {
      // retry
    }
    await Bun.sleep(30)
  }
  proc.kill("SIGKILL")
  throw new Error(`SFU on admin port ${adminPort} failed to become healthy`)
}

async function stopSfuGracefully(sfu: SfuProc): Promise<void> {
  try {
    await fetch(`http://127.0.0.1:${sfu.adminPort}/admin/shutdown`, { method: "POST" })
  } catch {
    // ignore if already dead
  }
  await Promise.race([sfu.proc.exited, Bun.sleep(1500)])
  if (sfu.proc.exitCode === null) {
    sfu.proc.kill("SIGKILL")
    await sfu.proc.exited
  }
}

interface SfuMetrics {
  nat_rebinds: number
  pmtu_oversize_dropped: number
  dtx_frames_skipped: number
  nack_retransmits: number
  top_n_suppressed: number
  relay_packets_sent: number
  relay_packets_fanned_out: number
  active_peers: number
  active_rooms: number
  rtp_packets_forwarded: number
  shm_enabled: boolean
  shm_total_pushed: number
  shm_dropped_oldest: number
}

function readNum(obj: object, key: string): number {
  const desc = Object.getOwnPropertyDescriptor(obj, key)
  return Number(desc?.value)
}

async function getSfuMetrics(adminPort: number): Promise<SfuMetrics> {
  const res = await fetch(`http://127.0.0.1:${adminPort}/metrics`)
  if (!res.ok) throw new Error(`GET /metrics failed: ${res.status}`)
  const raw: unknown = await res.json()
  assert(typeof raw === "object" && raw !== null, "Expected SFU /metrics JSON object")
  return {
    nat_rebinds: readNum(raw, "nat_rebinds"),
    pmtu_oversize_dropped: readNum(raw, "pmtu_oversize_dropped"),
    dtx_frames_skipped: readNum(raw, "dtx_frames_skipped"),
    nack_retransmits: readNum(raw, "nack_retransmits"),
    top_n_suppressed: readNum(raw, "top_n_suppressed"),
    relay_packets_sent: readNum(raw, "relay_packets_sent"),
    relay_packets_fanned_out: readNum(raw, "relay_packets_fanned_out"),
    active_peers: readNum(raw, "active_peers"),
    active_rooms: readNum(raw, "active_rooms"),
    rtp_packets_forwarded: readNum(raw, "rtp_packets_forwarded"),
    shm_enabled: "shm_enabled" in raw && raw.shm_enabled === true,
    shm_total_pushed: readNum(raw, "shm_total_pushed"),
    shm_dropped_oldest: readNum(raw, "shm_dropped_oldest"),
  }
}

function readRssKb(pid: number): number {
  if (fs.existsSync(`/proc/${pid}/status`)) {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m)
    return match ? Number(match[1]) : 0
  }
  const res = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)])
  const text = new TextDecoder().decode(res.stdout).trim()
  const val = Number(text)
  return Number.isFinite(val) ? val : 0
}

async function createUdpSocket(): Promise<{ sock: dgram.Socket; port: number }> {
  const sock = dgram.createSocket("udp4")
  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject)
    sock.bind(0, "127.0.0.1", () => {
      sock.off("error", reject)
      resolve()
    })
  })
  const addr = sock.address()
  return { sock, port: addr.port }
}

function sendUdp(sock: dgram.Socket, port: number, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sock.send(data, port, "127.0.0.1", (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

/** The `ice_ufrag` the gateway hands out: see `sign_media_credential` in `src/token.blood`. */
function credential(secret: string, room: string, ssrc: number, expiresInSecs = 300): string {
  const body = `${room}|${ssrc}|peer|${Math.floor(Date.now() / 1000) + expiresInSecs}`
  return `${body}|${createHmac("sha256", secret).update(`media|${body}`).digest("base64url")}`
}

function stunRefused(sock: dgram.Socket, port: number, username: string): Promise<boolean> {
  return stunBind(sock, port, username).then(
    () => false,
    () => true,
  )
}

async function stunBind(
  sock: dgram.Socket,
  sfuPort: number,
  username: string,
): Promise<{ mappedIp: string; mappedPort: number }> {
  const txId = crypto.getRandomValues(new Uint8Array(12))
  const req = encodeStunBindingRequest(txId, username)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off("message", onMsg)
      reject(new Error(`STUN bind timeout for ${username}`))
    }, 2000)
    const onMsg = (msg: Buffer) => {
      const parsed = decodeStunBindingSuccess(msg)
      if (parsed && Buffer.compare(parsed.txId, Buffer.from(txId)) === 0) {
        clearTimeout(timer)
        sock.off("message", onMsg)
        resolve({ mappedIp: parsed.mappedIp, mappedPort: parsed.mappedPort })
      }
    }
    sock.on("message", onMsg)
    sock.send(req, sfuPort, "127.0.0.1", (err) => {
      if (err) {
        clearTimeout(timer)
        sock.off("message", onMsg)
        reject(err)
      }
    })
  })
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

// ============================================================================
// Verification Suite
// ============================================================================

async function main() {
  console.log("========================================================================")
  console.log("  BWF-3297: Native Blood Edge UDP SFU Live Verification Suite")
  console.log(`  Binary: ${BINARY}`)
  console.log("========================================================================")

  // --------------------------------------------------------------------------
  // Suite 1: Core SFU Features (STUN/ICE-Lite + NAT Rebind, DTX, NACK, TWCC, Top-N)
  // --------------------------------------------------------------------------
  const coreSfu = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50100", "--admin-port", "50101", "--top-n", "4", "--workers", "4"],
    50100,
    50101,
  )

  try {
    // --- TEST 1: ICE-Lite STUN Binding & NAT Rebinding ---
    console.log("\n[TEST 1] ICE-Lite STUN Binding Request/Response + NAT Rebinding...")
    const a = await createUdpSocket()
    const b1 = await createUdpSocket()
    const b2 = await createUdpSocket()

    const bindA = await stunBind(a.sock, coreSfu.udpPort, "room-ice:1001")
    const bindB1 = await stunBind(b1.sock, coreSfu.udpPort, "room-ice:1002")
    assert(bindA.mappedIp === "127.0.0.1" && bindA.mappedPort === a.port, `STUN XOR-MAPPED-ADDRESS mismatch for A`)
    assert(bindB1.mappedIp === "127.0.0.1" && bindB1.mappedPort === b1.port, `STUN XOR-MAPPED-ADDRESS mismatch for B1`)

    // Rebind peer 1002 from a new ephemeral UDP port (NAT rebinding)
    const bindB2 = await stunBind(b2.sock, coreSfu.udpPort, "room-ice:1002")
    assert(bindB2.mappedPort === b2.port && b2.port !== b1.port, "NAT rebind port mismatch")

    let b2GotRtp = false
    let b2GotOversize = false
    let maxRxBytesTest1 = 0
    b2.sock.on("message", (msg) => {
      maxRxBytesTest1 = Math.max(maxRxBytesTest1, msg.length)
      const rtp = decodeRtpPacket(msg)
      if (rtp && rtp.ssrc === 1001 && rtp.seq === 42) b2GotRtp = true
      if (rtp && rtp.ssrc === 1001 && rtp.seq === 43) b2GotOversize = true
    })
    await sendUdp(
      a.sock,
      coreSfu.udpPort,
      encodeRtpPacket({ seq: 42, timestamp: 960, ssrc: 1001, payload: Buffer.alloc(64, 0xaa) }),
    )
    // Send oversize RTP packet (>1200 B PMTU limit) -> must be dropped by SFU
    await sendUdp(
      a.sock,
      coreSfu.udpPort,
      encodeRtpPacket({ seq: 43, timestamp: 1920, ssrc: 1001, payload: Buffer.alloc(1300, 0xbb) }),
    )
    await Bun.sleep(40)
    assert(b2GotRtp, "Peer B did not receive RTP on rebound NAT address")
    assert(!b2GotOversize, "Peer B must NOT receive oversize (>1200 B) RTP packet")
    assert(maxRxBytesTest1 <= 1200, `Observed UDP packet > 1200 B: ${maxRxBytesTest1}`)
    const m1 = await getSfuMetrics(coreSfu.adminPort)
    assert(Number(m1.nat_rebinds) >= 1, `Expected nat_rebinds >= 1, got ${m1.nat_rebinds}`)
    assert(
      Number(m1.pmtu_oversize_dropped) >= 1,
      `Expected pmtu_oversize_dropped >= 1, got ${m1.pmtu_oversize_dropped}`,
    )
    console.log(
      `  PASS: STUN XOR-MAPPED-ADDRESS verified (${bindA.mappedIp}:${bindA.mappedPort}), NAT rebind ${b1.port} -> ${b2.port} succeeded (nat_rebinds=${m1.nat_rebinds}, pmtu_oversize_dropped=${m1.pmtu_oversize_dropped})`,
    )
    a.sock.close()
    b1.sock.close()
    b2.sock.close()

    // --- TEST 2: Opus DTX Silence Skipping (>=60% Bandwidth Drop) ---
    console.log("\n[TEST 2] Opus DTX Silence Skipping (>=60% Bandwidth Reduction)...")
    const dtxSpk = await createUdpSocket()
    const dtxLst = await createUdpSocket()
    await stunBind(dtxSpk.sock, coreSfu.udpPort, "room-dtx:2001")
    await stunBind(dtxLst.sock, coreSfu.udpPort, "room-dtx:2002")

    let speechBytes = 0
    let speechPkts = 0
    let silenceBytes = 0
    let silencePkts = 0
    let phase: "speech" | "silence" = "speech"

    dtxLst.sock.on("message", (msg) => {
      const rtp = decodeRtpPacket(msg)
      if (!rtp || rtp.ssrc !== 2001) return
      if (phase === "speech") {
        speechBytes += msg.length
        speechPkts += 1
      } else {
        silenceBytes += msg.length
        silencePkts += 1
      }
    })

    // Phase A: 100 active speech Opus frames (80-byte payload each)
    const speechPayload = Buffer.alloc(80, 0x55)
    for (let i = 0; i < 100; i++) {
      await sendUdp(
        dtxSpk.sock,
        coreSfu.udpPort,
        encodeRtpPacket({ seq: 100 + i, timestamp: i * 960, ssrc: 2001, payload: speechPayload }),
      )
    }
    await Bun.sleep(60)

    // Phase B: 100 Opus DTX silence frames (1-byte TOC silence payload 0xF8)
    phase = "silence"
    const dtxPayload = Buffer.from([0xf8])
    for (let i = 0; i < 100; i++) {
      await sendUdp(
        dtxSpk.sock,
        coreSfu.udpPort,
        encodeRtpPacket({ seq: 200 + i, timestamp: (100 + i) * 960, ssrc: 2001, payload: dtxPayload }),
      )
    }
    await Bun.sleep(60)

    const bwReductionPct = ((speechBytes - silenceBytes) / speechBytes) * 100
    const m2 = await getSfuMetrics(coreSfu.adminPort)
    assert(speechPkts >= 95, `Expected >=95 speech packets received, got ${speechPkts}`)
    assert(bwReductionPct >= 60, `Expected >=60% DTX bandwidth drop, got ${bwReductionPct.toFixed(1)}%`)
    assert(Number(m2.dtx_frames_skipped) >= 85, `Expected dtx_frames_skipped >= 85, got ${m2.dtx_frames_skipped}`)
    console.log(
      `  PASS: Speech=${speechBytes}B (${speechPkts} pkts) -> DTX Silence=${silenceBytes}B (${silencePkts} pkts) = ${bwReductionPct.toFixed(2)}% bandwidth reduction (dtx_frames_skipped=${m2.dtx_frames_skipped})`,
    )
    dtxSpk.sock.close()
    dtxLst.sock.close()

    // --- TEST 3: RTCP NACK Retransmission + RTCP TWCC Feedback ---
    console.log("\n[TEST 3] RTCP NACK 500ms Ring Buffer Retransmission + RTCP TWCC Feedback...")
    const nackSpk = await createUdpSocket()
    const nackLst = await createUdpSocket()
    await stunBind(nackSpk.sock, coreSfu.udpPort, "room-nack:3001")
    await stunBind(nackLst.sock, coreSfu.udpPort, "room-nack:3002")

    const twccReceived: Array<{ baseSeq: number; pktCount: number; mediaSsrc: number }> = []
    nackSpk.sock.on("message", (msg) => {
      const twcc = decodeRtcpTwcc(msg)
      if (twcc) twccReceived.push(twcc)
    })

    const receivedSeqCounts = new Map<number, number>()
    nackLst.sock.on("message", (msg) => {
      const rtp = decodeRtpPacket(msg)
      if (!rtp || rtp.ssrc !== 3001) return
      receivedSeqCounts.set(rtp.seq, (receivedSeqCounts.get(rtp.seq) ?? 0) + 1)
    })

    // Send 24 RTP packets (triggers >=1 TWCC feedback at 16 packets, populates 32-slot NACK ring)
    for (let i = 0; i < 24; i++) {
      const payload = Buffer.alloc(48, i & 0xff)
      await sendUdp(
        nackSpk.sock,
        coreSfu.udpPort,
        encodeRtpPacket({ seq: 500 + i, timestamp: i * 960, ssrc: 3001, payload }),
      )
    }
    await Bun.sleep(50)

    // Listener requests NACK retransmission for seqs 510, 511 (bit 0), 513 (bit 2)
    const nackPkt = encodeRtcpNack({
      senderSsrc: 3002,
      mediaSsrc: 3001,
      entries: [{ pid: 510, blp: 0b0000_0000_0000_0101 }],
    })
    await sendUdp(nackLst.sock, coreSfu.udpPort, nackPkt)
    await Bun.sleep(50)

    const m3 = await getSfuMetrics(coreSfu.adminPort)
    assert(
      (receivedSeqCounts.get(510) ?? 0) >= 2,
      `Expected seq 510 retransmitted (count>=2), got ${receivedSeqCounts.get(510)}`,
    )
    assert(
      (receivedSeqCounts.get(511) ?? 0) >= 2,
      `Expected seq 511 retransmitted (count>=2), got ${receivedSeqCounts.get(511)}`,
    )
    assert(
      (receivedSeqCounts.get(513) ?? 0) >= 2,
      `Expected seq 513 retransmitted (count>=2), got ${receivedSeqCounts.get(513)}`,
    )
    assert(twccReceived.length >= 1, `Expected >=1 RTCP TWCC feedback packet, got ${twccReceived.length}`)
    assert(twccReceived[0].mediaSsrc === 3001 && twccReceived[0].pktCount >= 16, `Invalid TWCC feedback content`)
    console.log(
      `  PASS: NACK retransmitted seqs [510,511,513] (nack_retransmits=${m3.nack_retransmits}), TWCC feedback received (count=${twccReceived.length}, base_seq=${twccReceived[0].baseSeq}, pkts=${twccReceived[0].pktCount})`,
    )
    nackSpk.sock.close()
    nackLst.sock.close()

    // --- TEST 4: Top-N Active Speaker Capping (--top-n 4 across 10 speakers) ---
    console.log("\n[TEST 4] Top-N Active Speaker Capping (10 speakers -> Top 4 forwarded)...")
    const topnSpeakers = await Promise.all(Array.from({ length: 10 }, () => createUdpSocket()))
    const topnListener = await createUdpSocket()
    await stunBind(topnListener.sock, coreSfu.udpPort, "room-topn:4099")
    for (let i = 0; i < 10; i++) {
      await stunBind(topnSpeakers[i].sock, coreSfu.udpPort, `room-topn:${4001 + i}`)
    }

    // Round 1 (warm up speaker audio levels): speaker 4001 is loudest (10 dBov) .. 4010 quietest (100 dBov)
    for (let i = 0; i < 10; i++) {
      await sendUdp(
        topnSpeakers[i].sock,
        coreSfu.udpPort,
        encodeRtpPacket({
          seq: 1,
          timestamp: 960,
          ssrc: 4001 + i,
          payload: Buffer.alloc(60, 0x33),
          audioLevelDbov: 10 + i * 10,
        }),
      )
    }
    await Bun.sleep(40)

    // Round 2 (steady state): record which SSRCs are forwarded to listener
    const steadySsrcs = new Set<number>()
    topnListener.sock.on("message", (msg) => {
      const rtp = decodeRtpPacket(msg)
      if (rtp && rtp.seq >= 2) steadySsrcs.add(rtp.ssrc)
    })

    for (let seq = 2; seq <= 6; seq++) {
      for (let i = 0; i < 10; i++) {
        await sendUdp(
          topnSpeakers[i].sock,
          coreSfu.udpPort,
          encodeRtpPacket({
            seq,
            timestamp: seq * 960,
            ssrc: 4001 + i,
            payload: Buffer.alloc(60, 0x33),
            audioLevelDbov: 10 + i * 10,
          }),
        )
      }
      await Bun.sleep(10)
    }
    await Bun.sleep(40)

    const m4 = await getSfuMetrics(coreSfu.adminPort)
    assert(
      steadySsrcs.size <= 4,
      `Expected <= 4 active speakers forwarded, got ${steadySsrcs.size}: ${[...steadySsrcs].join(",")}`,
    )
    assert(
      steadySsrcs.has(4001) && steadySsrcs.has(4002) && steadySsrcs.has(4003) && steadySsrcs.has(4004),
      `Expected loudest 4 speakers [4001..4004], got ${[...steadySsrcs].join(",")}`,
    )
    assert(Number(m4.top_n_suppressed) >= 30, `Expected top_n_suppressed >= 30, got ${m4.top_n_suppressed}`)
    console.log(
      `  PASS: Forwarded exactly ${steadySsrcs.size} loudest speakers [${[...steadySsrcs].sort((x, y) => x - y).join(", ")}], suppressed ${m4.top_n_suppressed} excess speaker packets`,
    )
    for (const s of topnSpeakers) s.sock.close()
    topnListener.sock.close()
  } finally {
    await stopSfuGracefully(coreSfu)
  }

  // --------------------------------------------------------------------------
  // TEST 5: Origin -> Edge Relay Cascading
  // --------------------------------------------------------------------------
  console.log("\n[TEST 5] Origin -> Edge Relay Cascading (1x Origin Uplink -> 5x Edge Fan-Out)...")
  const edgeRelay = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50120", "--admin-port", "50121", "--node-id", "sfu-edge-relay"],
    50120,
    50121,
  )
  const originSfu = await spawnSfu(
    [
      "--host",
      "127.0.0.1",
      "--port",
      "50110",
      "--admin-port",
      "50111",
      "--node-id",
      "sfu-origin-1",
      "--relay-target",
      "127.0.0.1:50120",
    ],
    50110,
    50111,
  )

  try {
    const originSpeaker = await createUdpSocket()
    await stunBind(originSpeaker.sock, originSfu.udpPort, "room-cascade:5001")

    const edgeListeners = await Promise.all(Array.from({ length: 5 }, () => createUdpSocket()))
    const listenerCounts = new Array<number>(5).fill(0)
    for (let i = 0; i < 5; i++) {
      await stunBind(edgeListeners[i].sock, edgeRelay.udpPort, `room-cascade:${5011 + i}`)
      const idx = i
      edgeListeners[i].sock.on("message", (msg) => {
        const rtp = decodeRtpPacket(msg)
        if (rtp && rtp.ssrc === 5001) listenerCounts[idx] += 1
      })
    }

    // Speaker sends 20 RTP packets to Origin SFU
    for (let i = 0; i < 20; i++) {
      await sendUdp(
        originSpeaker.sock,
        originSfu.udpPort,
        encodeRtpPacket({ seq: 1 + i, timestamp: i * 960, ssrc: 5001, payload: Buffer.alloc(64, 0x77) }),
      )
      await Bun.sleep(2)
    }
    await Bun.sleep(60)

    const mOrigin = await getSfuMetrics(originSfu.adminPort)
    const mEdge = await getSfuMetrics(edgeRelay.adminPort)
    assert(
      Number(mOrigin.relay_packets_sent) === 20,
      `Origin should send exactly 20 (1x) packets to relay, got ${mOrigin.relay_packets_sent}`,
    )
    assert(
      Number(mEdge.relay_packets_fanned_out) === 100,
      `Edge relay should fan out 100 (5x20) packets locally, got ${mEdge.relay_packets_fanned_out}`,
    )
    for (let i = 0; i < 5; i++) {
      assert(listenerCounts[i] === 20, `Edge listener ${i} received ${listenerCounts[i]}/20 packets`)
    }
    console.log(
      `  PASS: Origin sent 1x uplink (${mOrigin.relay_packets_sent} pkts) -> Edge Relay fanned out 5x locally (${mEdge.relay_packets_fanned_out} pkts, per-listener=[${listenerCounts.join(",")}])`,
    )
    originSpeaker.sock.close()
    for (const l of edgeListeners) l.sock.close()
  } finally {
    await stopSfuGracefully(originSfu)
    await stopSfuGracefully(edgeRelay)
  }

  // --------------------------------------------------------------------------
  // TEST 6: 1,024 Active Streams Load Test (p99 < 2.0 ms, Stalled SHM Consumer, <=1200 B PMTU)
  // --------------------------------------------------------------------------
  console.log("\n[TEST 6] 1,024 Active Streams Load Test (p99 < 2.0 ms, Stalled SHM Consumer, <=1200 B PMTU)...")
  const SHM_PATH = "/tmp/bwf-verify-sfu-load.shm"
  if (fs.existsSync(SHM_PATH)) fs.unlinkSync(SHM_PATH)
  const loadSfu = await spawnSfu(
    [
      "--host",
      "127.0.0.1",
      "--port",
      "50140",
      "--admin-port",
      "50141",
      "--top-n",
      "4",
      "--workers",
      "4",
      "--shm-path",
      SHM_PATH,
    ],
    50140,
    50141,
  )

  try {
    // 512 rooms x 2 peers = 1,024 active streams across 32 multiplexed real UDP sockets.
    // Even-indexed sockets send, odd-indexed sockets receive and measure exact wire latency.
    // SHM consumer is intentionally stalled (0 reads) to verify drop-oldest non-blocking isolation.
    const NUM_SOCKETS = 32
    const ROOMS = 512
    const sockets = await Promise.all(Array.from({ length: NUM_SOCKETS }, () => createUdpSocket()))
    const latenciesUs: number[] = []
    let maxForwardedBytes = 0

    let recordingLatency = false
    for (let s = 0; s < NUM_SOCKETS; s++) {
      sockets[s].sock.on("message", (msg) => {
        maxForwardedBytes = Math.max(maxForwardedBytes, msg.length)
        const rtp = decodeRtpPacket(msg)
        if (!rtp || rtp.payload.length < 8) return
        if (!recordingLatency) return
        const sentNs = rtp.payload.readBigInt64BE(0)
        const nowNs = process.hrtime.bigint()
        const deltaUs = Number(nowNs - sentNs) / 1000
        if (deltaUs >= 0 && deltaUs < 100_000) {
          latenciesUs.push(deltaUs)
        }
      })
    }

    // Bind 1,024 active peers (2 per room x 512 rooms) via real STUN Binding Requests
    for (let r = 0; r < ROOMS; r++) {
      const txSock = sockets[(r * 2) % NUM_SOCKETS].sock
      const rxSock = sockets[(r * 2 + 1) % NUM_SOCKETS].sock
      const ssrcA = 10000 + r * 2
      const ssrcB = 10000 + r * 2 + 1
      await Promise.all([
        stunBind(txSock, loadSfu.udpPort, `load-room-${r}:${ssrcA}`),
        stunBind(rxSock, loadSfu.udpPort, `load-room-${r}:${ssrcB}`),
      ])
    }

    const rssAfterBindKb = readRssKb(loadSfu.proc.pid)

    // Drive 1 warmup wave + 5 measured waves of real RTP packets across all 1,024 active streams (6,144 packets)
    const payloadBuf = Buffer.alloc(64, 0x42)
    let rssMidLoadKb = rssAfterBindKb
    for (let wave = 0; wave <= 5; wave++) {
      recordingLatency = wave >= 1
      for (let r = 0; r < ROOMS; r++) {
        const txSock = sockets[(r * 2) % NUM_SOCKETS].sock
        const rxSock = sockets[(r * 2 + 1) % NUM_SOCKETS].sock
        const ssrcA = 10000 + r * 2
        const ssrcB = 10000 + r * 2 + 1
        payloadBuf.writeBigInt64BE(process.hrtime.bigint(), 0)
        await sendUdp(
          txSock,
          loadSfu.udpPort,
          encodeRtpPacket({ seq: wave + 1, timestamp: (wave + 1) * 960, ssrc: ssrcA, payload: payloadBuf }),
        )
        payloadBuf.writeBigInt64BE(process.hrtime.bigint(), 0)
        await sendUdp(
          rxSock,
          loadSfu.udpPort,
          encodeRtpPacket({ seq: wave + 1, timestamp: (wave + 1) * 960, ssrc: ssrcB, payload: payloadBuf }),
        )
        if ((r & 1) === 1) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve)
          })
        }
      }
      await Bun.sleep(5)
      if (wave === 3) rssMidLoadKb = readRssKb(loadSfu.proc.pid)
    }
    await Bun.sleep(60)

    const rssAfterLoadKb = readRssKb(loadSfu.proc.pid)
    const mLoad = await getSfuMetrics(loadSfu.adminPort)
    latenciesUs.sort((x, y) => x - y)
    const p50Ms = percentile(latenciesUs, 50) / 1000
    const p95Ms = percentile(latenciesUs, 95) / 1000
    const p99Ms = percentile(latenciesUs, 99) / 1000
    const rssDeltaKb = Math.abs(rssAfterLoadKb - rssAfterBindKb)

    console.log(
      `  METRICS: ${mLoad.active_peers} active streams across ${mLoad.active_rooms} rooms, ${mLoad.rtp_packets_forwarded} pkts forwarded | latency p50=${p50Ms.toFixed(3)}ms p95=${p95Ms.toFixed(3)}ms p99=${p99Ms.toFixed(3)}ms (<2.0ms target) | max_pkt=${maxForwardedBytes}B (<=1200 B) | SHM pushed=${mLoad.shm_total_pushed} dropped_oldest=${mLoad.shm_dropped_oldest} | RSS bind=${rssAfterBindKb}KB mid=${rssMidLoadKb}KB post=${rssAfterLoadKb}KB (delta=${rssDeltaKb}KB)`,
    )
    assert(Number(mLoad.active_peers) >= 1000, `Expected >= 1000 active streams, got ${mLoad.active_peers}`)
    assert(
      Number(mLoad.rtp_packets_forwarded) >= 5000,
      `Expected >= 5000 forwarded packets, got ${mLoad.rtp_packets_forwarded}`,
    )
    assert(
      maxForwardedBytes > 0 && maxForwardedBytes <= 1200,
      `Expected all forwarded packets <= 1200 B, got ${maxForwardedBytes}`,
    )
    assert(mLoad.shm_enabled === true, "Expected shm_enabled === true")
    assert(Number(mLoad.shm_total_pushed) >= 5000, `Expected shm_total_pushed >= 5000, got ${mLoad.shm_total_pushed}`)
    assert(
      Number(mLoad.shm_dropped_oldest) > 0,
      `Expected shm_dropped_oldest > 0 with stalled consumer, got ${mLoad.shm_dropped_oldest}`,
    )
    assert(fs.existsSync(SHM_PATH), `Expected SHM backing file at ${SHM_PATH}`)
    const shmHdr = fs.readFileSync(SHM_PATH).subarray(0, 264)
    assert(shmHdr.readUInt32LE(0) === 0x42574652, "Invalid SHM magic")
    assert(shmHdr.readUInt32LE(4) === 1, "Invalid SHM version")
    assert(shmHdr.readUInt32LE(8) === 1024, "Invalid SHM capacity")
    assert(shmHdr.readUInt32LE(12) === 1280, "Invalid SHM slot_size")
    assert(p99Ms < 2.0, `Expected p99 forward latency < 2.0 ms, got ${p99Ms.toFixed(3)} ms`)
    assert(rssDeltaKb < 2048, `Expected flat RSS (<2048 KB growth), got ${rssDeltaKb} KB`)
    console.log(
      "  PASS: 1,024 active streams load test passed (<2.0 ms p99, stalled SHM drop-oldest > 0, <=1200 B PMTU)!",
    )
    for (const s of sockets) s.sock.close()
  } finally {
    await stopSfuGracefully(loadSfu)
    if (fs.existsSync(SHM_PATH)) fs.unlinkSync(SHM_PATH)
  }

  // --------------------------------------------------------------------------
  // TEST 7: Chaos Failover (SIGKILL Primary Mid-Call -> Backup Rebind < 250 ms, 0 Dropped Calls)
  // --------------------------------------------------------------------------
  console.log("\n[TEST 7] Chaos Failover (SIGKILL Primary SFU -> Rebind to Backup < 250 ms)...")
  const primarySfu = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50130", "--admin-port", "50131", "--node-id", "sfu-primary"],
    50130,
    50131,
  )
  const backupSfu = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50132", "--admin-port", "50133", "--node-id", "sfu-backup"],
    50132,
    50133,
  )

  try {
    const CALLS = 10
    const peers = await Promise.all(
      Array.from({ length: CALLS }, async (_, c) => {
        const a = await createUdpSocket()
        const b = await createUdpSocket()
        const room = `chaos-room-${c}`
        const ssrcA = 7000 + c * 2
        const ssrcB = 7000 + c * 2 + 1
        await stunBind(a.sock, primarySfu.udpPort, `${room}:${ssrcA}`)
        await stunBind(b.sock, primarySfu.udpPort, `${room}:${ssrcB}`)
        return { room, ssrcA, ssrcB, a, b, primaryRx: 0, backupRx: 0 }
      }),
    )

    let failedOver = false
    for (const p of peers) {
      p.b.sock.on("message", (msg) => {
        const rtp = decodeRtpPacket(msg)
        if (!rtp || rtp.ssrc !== p.ssrcA) return
        if (!failedOver) p.primaryRx += 1
        else p.backupRx += 1
      })
    }

    // Exchange active media on Primary SFU before chaos kill
    for (let seq = 1; seq <= 5; seq++) {
      await Promise.all(
        peers.map((p) =>
          sendUdp(
            p.a.sock,
            primarySfu.udpPort,
            encodeRtpPacket({ seq, timestamp: seq * 960, ssrc: p.ssrcA, payload: Buffer.alloc(64, 0x99) }),
          ),
        ),
      )
      await Bun.sleep(10)
    }
    await Bun.sleep(30)
    for (const p of peers) {
      assert(p.primaryRx >= 4, `Call ${p.room} did not receive media on Primary SFU before kill`)
    }

    // SIGKILL Primary SFU mid-call!
    const killStart = performance.now()
    primarySfu.proc.kill("SIGKILL")
    await primarySfu.proc.exited
    failedOver = true

    // Immediately rebind all 20 peers (10 calls) to Backup SFU via real STUN + resume RTP
    await Promise.all(
      peers.flatMap((p) => [
        stunBind(p.a.sock, backupSfu.udpPort, `${p.room}:${p.ssrcA}`),
        stunBind(p.b.sock, backupSfu.udpPort, `${p.room}:${p.ssrcB}`),
      ]),
    )

    // Send post-failover RTP frames and wait for all 10 calls to receive media on Backup SFU
    await Promise.all(
      peers.map((p) =>
        sendUdp(
          p.a.sock,
          backupSfu.udpPort,
          encodeRtpPacket({ seq: 100, timestamp: 100 * 960, ssrc: p.ssrcA, payload: Buffer.alloc(64, 0xaa) }),
        ),
      ),
    )

    const deadline = performance.now() + 250
    while (performance.now() < deadline && peers.some((p) => p.backupRx === 0)) {
      await Bun.sleep(2)
    }
    const rebindMs = performance.now() - killStart
    const droppedCalls = peers.filter((p) => p.backupRx === 0).length

    assert(droppedCalls === 0, `Expected 0 dropped calls on SIGKILL failover, got ${droppedCalls}`)
    assert(rebindMs < 250, `Expected failover rebind < 250 ms, took ${rebindMs.toFixed(2)} ms`)
    console.log(
      `  PASS: SIGKILL Primary SFU -> ${CALLS}/${CALLS} calls rebound to Backup SFU over real UDP in ${rebindMs.toFixed(2)} ms (<250 ms target) with ${droppedCalls} dropped calls!`,
    )

    for (const p of peers) {
      p.a.sock.close()
      p.b.sock.close()
    }
  } finally {
    await stopSfuGracefully(backupSfu)
  }

  // --------------------------------------------------------------------------
  // TEST 8: Signed Names
  // --------------------------------------------------------------------------
  console.log("\n[TEST 8] Signed names, SSRC takeover, signed relay and silent peers...")
  const secret = "verify-sfu-secret"
  const signedEdge = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50152", "--admin-port", "50153"],
    50152,
    50153,
    secret,
  )
  const signedSfu = await spawnSfu(
    ["--host", "127.0.0.1", "--port", "50150", "--admin-port", "50151", "--relay-target", "127.0.0.1:50152"],
    50150,
    50151,
    secret,
  )
  try {
    const room = "ten_a:chn_b"
    const [alice, bob, moved, mallory, remote] = await Promise.all(Array.from({ length: 5 }, () => createUdpSocket()))
    const heard = { bob: 0, moved: 0, mallory: 0, remote: 0 }
    const count = (who: keyof typeof heard, sock: dgram.Socket) =>
      sock.on("message", (msg) => {
        if (decodeRtpPacket(msg)?.ssrc === 8001) heard[who] += 1
      })
    count("bob", bob.sock)
    count("moved", moved.sock)
    count("mallory", mallory.sock)
    count("remote", remote.sock)
    const say = async (from: dgram.Socket, seq: number) => {
      await sendUdp(
        from,
        50150,
        encodeRtpPacket({ seq, timestamp: seq * 960, ssrc: 8001, payload: Buffer.alloc(64, 0x55) }),
      )
      await Bun.sleep(40)
    }

    await stunBind(alice.sock, 50150, credential(secret, room, 8001))
    await stunBind(bob.sock, 50150, credential(secret, room, 8002))
    await stunBind(remote.sock, 50152, credential(secret, room, 8003))
    const refused = await Promise.all([
      stunRefused(mallory.sock, 50150, `${room}:8004`),
      stunRefused(mallory.sock, 50150, credential("wrong", room, 8004)),
      stunRefused(mallory.sock, 50150, credential(secret, room, 8004, -10)),
    ])
    assert(refused.every(Boolean), `Unsigned, forged and expired names must be refused, got ${refused}`)

    await say(alice.sock, 1)
    await say(mallory.sock, 2)
    assert(heard.bob === 1, `Bob should hear only Alice's own packet, heard ${heard.bob}`)

    await stunBind(moved.sock, 50150, credential(secret, room, 8002, -10))
    await say(alice.sock, 3)
    assert(heard.moved === 1 && heard.bob === 1, `Bob's call should move with him, got ${JSON.stringify(heard)}`)
    assert(heard.remote === 2, `The signed relay should carry both packets, got ${heard.remote}`)
    assert(heard.mallory === 0, "Mallory heard the room")

    const until = Date.now() + 32_000
    while (Date.now() < until) {
      await sendUdp(
        alice.sock,
        50150,
        encodeStunBindingRequest(crypto.getRandomValues(new Uint8Array(12)), credential(secret, room, 8001)),
      )
      await Bun.sleep(2000)
    }
    const left = await getSfuMetrics(50151)
    assert(Number(left.active_peers) === 1, `Only Alice should remain, got ${left.active_peers}`)
    console.log(
      `  PASS: strangers refused, takeover ignored, network change kept, relay signed, silent peer dropped (${JSON.stringify(heard)})`,
    )
    for (const s of [alice, bob, moved, mallory, remote]) s.sock.close()
  } finally {
    await stopSfuGracefully(signedSfu)
    await stopSfuGracefully(signedEdge)
  }

  console.log("\n========================================================================")
  console.log("  ALL 8 LIVE UDP SFU VERIFICATION TESTS PASSED!")
  console.log("========================================================================")
}

main().catch((error: unknown) => {
  console.error("\nVERIFICATION FAILED:", error)
  process.exit(1)
})
