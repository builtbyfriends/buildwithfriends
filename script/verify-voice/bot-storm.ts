#!/usr/bin/env bun
/**
 * End-to-end verification harness for `services/voice`.
 *
 * Drives the compiled `voice-signaling` binary on TCP/WebSocket ports:
 *  1. Exact edge-gateway HS256 JWT verification & rejection (valid, tampered, expired,
 *     mismatched channel, wrong issuer) over real RFC 6455 WebSocket.
 *  2. Real heartbeat timeout enforcement & automatic session cleanup.
 *  3. Rapid join/leave storm (200 bots across 5 rooms) -> 0 leaked rooms/connections.
 *  4. 2,050 concurrent live bot sessions (50 RFC 6455 WebSocket + 2,000 NDJSON TCP across 20 rooms)
 *     doing heartbeats, Manifold batch fan-out, and priority load shedding (AiInterrupt preserved).
 *  5. Live SFU_MIGRATE failover across all 2,050 live sessions without dropping calls.
 *  6. Real gateway process restart + 100% session recovery via resume tokens (preserving exact SSRCs)
 *     followed by full leave and assertion of 0 leaked channel state.
 */

import net from "node:net"
import type { SQLQueryBindings } from "bun:sqlite"
import { Database } from "bun:sqlite"
import { Channel } from "../../packages/schema/src/channel.ts"
import { SocialEngine } from "../../packages/core/src/social/engine.ts"
import worker, { TenantSocialDO } from "../../services/chat/src/index.js"
import type { SocialEnv } from "../../services/chat/src/index.js"

const BINARY = process.argv[2] ?? "/tmp/voice-signaling"
const SECRET = "bwf-verify-hs256-secret-2026"
const SOCIAL_SECRET = "bwf-verify-social-secret-2026"
const PORT_MAIN = 17880
const PORT_TIMEOUT = 17881

const jwtEncoder = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/g, "")
}

/** HS256 JWT signer matching `services/api/src/gateway.ts` (`/api/voice/token`). */
async function mintEdgeVoiceToken(opts: {
  tenantID: string
  channelID: string
  sub: string
  role?: string
  name?: string
  iss?: string
  aud?: string
  expOffsetSecs?: number
  secret?: string
}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = { alg: "HS256", typ: "JWT" }
  const payload = {
    iss: opts.iss ?? "bwf-edge-gateway",
    aud: opts.aud ?? "bwf-voice",
    sub: opts.sub,
    room: `${opts.tenantID}:${opts.channelID}`,
    tenantID: opts.tenantID,
    channelID: opts.channelID,
    role: opts.role ?? "member",
    name: opts.name ?? opts.sub,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + (opts.expOffsetSecs ?? 300),
  }
  const signingInput = `${base64Url(jwtEncoder.encode(JSON.stringify(header)))}.${base64Url(jwtEncoder.encode(JSON.stringify(payload)))}`
  const key = await crypto.subtle.importKey(
    "raw",
    jwtEncoder.encode(opts.secret ?? SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, jwtEncoder.encode(signingInput))
  return `${signingInput}.${base64Url(new Uint8Array(sig))}`
}

function makeFrame(
  seq: number,
  op: string,
  payloadKey: string,
  payloadVal: Record<string, string | number | boolean>,
): string {
  return JSON.stringify({
    version: 1,
    seq,
    op,
    payload: { [payloadKey]: { "0": payloadVal } },
  })
}

function readNum(obj: object, key: string): number {
  return Number(Object.getOwnPropertyDescriptor(obj, key)?.value)
}

function readStr(obj: object, key: string): string {
  const val: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value
  assert(typeof val === "string", `Expected string field ${key}`)
  return val
}

function extractVariant(payload: object, key: string): object {
  const variant: unknown = Object.getOwnPropertyDescriptor(payload, key)?.value
  assert(typeof variant === "object" && variant !== null, `Expected payload.${key} object`)
  const inner: unknown = Object.getOwnPropertyDescriptor(variant, "0")?.value
  assert(typeof inner === "object" && inner !== null, `Expected payload.${key}["0"] object`)
  return inner
}

function toSqlBindings(bindings: ReadonlyArray<unknown>): Array<SQLQueryBindings> {
  return bindings.map((v): SQLQueryBindings => {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "bigint" ||
      typeof v === "boolean" ||
      v === null
    ) {
      return v
    }
    if (ArrayBuffer.isView(v)) {
      return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    }
    return null
  })
}

interface SignalFrame {
  op: string
  payload: object
}

interface GatewayMetrics {
  heartbeat_timeouts: number
  active_connections: number
  tokens_verified: number
  tokens_rejected: number
  active_rooms: number
  rooms_cleaned_up: number
  batches_dispatched: number
  serializations_saved: number
  social_sync_requests: number
  lazy_hydrations: number
  resumes_succeeded: number
  durable_members: number
}

function parseSignalFrame(text: string): SignalFrame | null {
  const raw: unknown = JSON.parse(text)
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  if (Object.getOwnPropertyDescriptor(raw, "error")?.value) throw new Error(`Server error: ${text}`)
  const op: unknown = Object.getOwnPropertyDescriptor(raw, "op")?.value
  const payload: unknown = Object.getOwnPropertyDescriptor(raw, "payload")?.value
  if (typeof op !== "string" || typeof payload !== "object" || payload === null) return null
  return { op, payload }
}

async function waitForHealth(port: number, timeoutMs = 5000): Promise<object> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) {
        const raw: unknown = await res.json()
        if (typeof raw === "object" && raw !== null) return raw
      }
    } catch {
      // retry
    }
    await Bun.sleep(50)
  }
  throw new Error(`Gateway on port ${port} did not become healthy within ${timeoutMs}ms`)
}

async function getMetrics(port: number): Promise<GatewayMetrics> {
  const res = await fetch(`http://127.0.0.1:${port}/metrics`)
  if (!res.ok) throw new Error(`GET /metrics failed: ${res.status}`)
  const raw: unknown = await res.json()
  assert(typeof raw === "object" && raw !== null, "Expected gateway /metrics JSON object")
  return {
    heartbeat_timeouts: readNum(raw, "heartbeat_timeouts"),
    active_connections: readNum(raw, "active_connections"),
    tokens_verified: readNum(raw, "tokens_verified"),
    tokens_rejected: readNum(raw, "tokens_rejected"),
    active_rooms: readNum(raw, "active_rooms"),
    rooms_cleaned_up: readNum(raw, "rooms_cleaned_up"),
    batches_dispatched: readNum(raw, "batches_dispatched"),
    serializations_saved: readNum(raw, "serializations_saved"),
    social_sync_requests: readNum(raw, "social_sync_requests"),
    lazy_hydrations: readNum(raw, "lazy_hydrations"),
    resumes_succeeded: readNum(raw, "resumes_succeeded"),
    durable_members: readNum(raw, "durable_members"),
  }
}

async function postAdmin(port: number, path: string): Promise<object> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST" })
  if (!res.ok) throw new Error(`POST ${path} failed: ${res.status} ${await res.text()}`)
  const raw: unknown = await res.json()
  assert(typeof raw === "object" && raw !== null, `Expected JSON object from POST ${path}`)
  return raw
}

function startSocialServer() {
  const tenants = new Map<string, TenantSocialDO>()
  const sockets: Array<{
    readyState: number
    send: () => void
    close: () => void
    serializeAttachment: () => void
    deserializeAttachment: () => null
  }> = []

  const getOrCreateDO = (tenantName: string): TenantSocialDO => {
    const key = tenantName.toLowerCase()
    const existing = tenants.get(key)
    if (existing) return existing

    const db = new Database(":memory:")
    const sql: SocialEngine.SqlStorageAdapter = {
      exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
        const stmt = db.query<Row, Array<SQLQueryBindings>>(query)
        const params = toSqlBindings(bindings)
        if (query.trim().toUpperCase().startsWith("SELECT")) {
          return { toArray: () => stmt.all(...params) }
        }
        stmt.run(...params)
        return { toArray: () => [] }
      },
    }
    const env: SocialEnv = {
      SOCIAL_TENANT: {
        idFromName: (name: string) => name.toLowerCase(),
        get: (id: unknown) => ({
          fetch: (req: Request) => getOrCreateDO(String(id)).fetch(req),
        }),
      },
      OPENCODE_TENANT: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
      },
      VOICE_SIGNING_SECRET: SOCIAL_SECRET,
    }
    const instance = new TenantSocialDO(
      {
        id: { toString: () => key, name: key },
        storage: {
          sql,
          get: async () => undefined,
          put: async () => {},
          delete: async () => false,
        },
        blockConcurrencyWhile: async (cb: () => Promise<void>) => cb(),
        acceptWebSocket: () => {},
        getWebSockets: () => sockets,
      },
      env,
    )
    tenants.set(key, instance)
    return instance
  }

  const rootEnv: SocialEnv = {
    SOCIAL_TENANT: {
      idFromName: (name: string) => name.toLowerCase(),
      get: (id: unknown) => ({
        fetch: (req: Request) => getOrCreateDO(String(id)).fetch(req),
      }),
    },
    OPENCODE_TENANT: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
    },
    VOICE_SIGNING_SECRET: SOCIAL_SECRET,
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return worker.fetch(req, rootEnv)
    },
  })

  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    getRoomSnapshot: (tenantId: string, channelId: string) => {
      const doInst = tenants.get(tenantId.toLowerCase())
      if (!doInst) return undefined
      return SocialEngine.getVoiceRoomSnapshot(doInst.ctx.storage.sql, Channel.ID.make(channelId))
    },
  }
}

function spawnGateway(port: number, extraArgs: string[]) {
  const proc = Bun.spawn(
    [
      BINARY,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--secret",
      SECRET,
      "--node-id",
      "gw-verify-1",
      "--shards",
      "4",
      ...extraArgs,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  return proc
}

/** Minimal async NDJSON TCP bot client for high-density 2,000+ concurrent bot storms. */
class TcpBot {
  sock: net.Socket
  buf = ""
  queue: string[] = []
  waiters: Array<(line: string | null) => void> = []
  closed = false
  ssrc = 0
  resumeToken = ""
  sfuEndpoint = ""
  tenantId: string
  channelId: string
  participantId: string

  constructor(port: number, tenantId: string, channelId: string, participantId: string) {
    this.tenantId = tenantId
    this.channelId = channelId
    this.participantId = participantId
    this.sock = net.createConnection({ host: "127.0.0.1", port })
    this.sock.setNoDelay(true)
    this.sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8")
      let idx = this.buf.indexOf("\n")
      while (idx !== -1) {
        const line = this.buf.slice(0, idx).replace(/\r$/, "")
        this.buf = this.buf.slice(idx + 1)
        const w = this.waiters.shift()
        if (w) w(line)
        else this.queue.push(line)
        idx = this.buf.indexOf("\n")
      }
    })
    this.sock.on("close", () => {
      this.closed = true
      for (let w = this.waiters.shift(); w !== undefined; w = this.waiters.shift()) {
        w(null)
      }
    })
    this.sock.on("error", () => {
      this.closed = true
    })
  }

  waitConnect(): Promise<void> {
    if (!this.sock.connecting) return Promise.resolve()
    return new Promise((resolve, reject) => {
      this.sock.once("connect", () => resolve())
      this.sock.once("error", reject)
    })
  }

  sendLine(line: string) {
    if (!this.closed) this.sock.write(line + "\n")
  }

  nextLine(timeoutMs = 10000): Promise<string | null> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(cb)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error(`Timeout waiting for line on ${this.participantId}`))
      }, timeoutMs)
      const cb = (line: string | null) => {
        clearTimeout(timer)
        resolve(line)
      }
      this.waiters.push(cb)
    })
  }

  async waitForOp(targetOp: string, timeoutMs = 10000): Promise<SignalFrame> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const rem = Math.max(100, deadline - Date.now())
      const line = await this.nextLine(rem)
      if (line === null) throw new Error(`Socket closed while waiting for ${targetOp} on ${this.participantId}`)
      const parsed = parseSignalFrame(line)
      if (parsed && parsed.op === targetOp) return parsed
    }
    throw new Error(`Timed out waiting for op=${targetOp} on ${this.participantId}`)
  }

  leaveAndClose() {
    if (!this.closed) {
      this.sock.write("__LEAVE__\n")
      this.sock.end()
    }
  }

  destroy() {
    this.sock.destroy()
  }
}

/** Real RFC 6455 WebSocket bot client. */
class WsBot {
  ws: WebSocket
  queue: string[] = []
  waiters: Array<(msg: string | null) => void> = []
  closed = false
  ssrc = 0
  resumeToken = ""
  sfuEndpoint = ""
  tenantId: string
  channelId: string
  participantId: string

  constructor(port: number, tenantId: string, channelId: string, participantId: string) {
    this.tenantId = tenantId
    this.channelId = channelId
    this.participantId = participantId
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/voice`)
    this.ws.onmessage = (ev) => {
      const text = typeof ev.data === "string" ? ev.data : String(ev.data)
      const w = this.waiters.shift()
      if (w) w(text)
      else this.queue.push(text)
    }
    this.ws.onclose = () => {
      this.closed = true
      for (let w = this.waiters.shift(); w !== undefined; w = this.waiters.shift()) {
        w(null)
      }
    }
    this.ws.onerror = () => {
      this.closed = true
    }
  }

  waitOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve()
    return new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true })
      this.ws.addEventListener("error", () => reject(new Error(`WS open failed for ${this.participantId}`)), {
        once: true,
      })
    })
  }

  send(text: string) {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.ws.send(text)
  }

  nextMsg(timeoutMs = 10000): Promise<string | null> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(cb)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error(`WS timeout on ${this.participantId}`))
      }, timeoutMs)
      const cb = (msg: string | null) => {
        clearTimeout(timer)
        resolve(msg)
      }
      this.waiters.push(cb)
    })
  }

  async waitForOp(targetOp: string, timeoutMs = 10000): Promise<SignalFrame> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const rem = Math.max(100, deadline - Date.now())
      const msg = await this.nextMsg(rem)
      if (msg === null) throw new Error(`WS closed while waiting for ${targetOp} on ${this.participantId}`)
      const parsed = parseSignalFrame(msg)
      if (parsed && parsed.op === targetOp) return parsed
    }
    throw new Error(`WS timed out waiting for ${targetOp}`)
  }

  leaveAndClose() {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send("__LEAVE__")
      this.ws.close()
    }
  }
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

async function main() {
  const social = startSocialServer()
  console.log("=== BWF-3296 LIVE VOICE SIGNALING GATEWAY VERIFICATION ===")
  console.log(`Binary: ${BINARY}`)
  console.log(`TenantSocialDO URL: ${social.url}`)
  console.log(`Timestamp: ${new Date().toISOString()}`)

  try {
    // --------------------------------------------------------------------------
    // PHASE 1: Heartbeat timeout & automatic cleanup
    // --------------------------------------------------------------------------
    console.log("\n[PHASE 1] Heartbeat timeout enforcement & automatic cleanup (--timeout-ms 1200)...")
    const gwTimeout = spawnGateway(PORT_TIMEOUT, [
      "--social-url",
      social.url,
      "--social-secret",
      SOCIAL_SECRET,
      "--timeout-ms",
      "1200",
      "--heartbeat-ms",
      "500",
    ])
    try {
      const h = await waitForHealth(PORT_TIMEOUT)
      console.log(`  GET /health -> ${JSON.stringify(h)}`)

      const silentBots: TcpBot[] = []
      for (let i = 0; i < 10; i++) {
        const b = new TcpBot(PORT_TIMEOUT, "ten_hb1", "chn_hb1", `usr_silent${i}`)
        await b.waitConnect()
        const tok = await mintEdgeVoiceToken({ tenantID: "ten_hb1", channelID: "chn_hb1", sub: `usr_silent${i}` })
        b.sendLine(
          makeFrame(1, "Identify", "Identify", {
            token: tok,
            tenant_id: "ten_hb1",
            channel_id: "chn_hb1",
            participant_id: `usr_silent${i}`,
          }),
        )
        const ready = await b.waitForOp("Ready")
        assert(ready.op === "Ready", "Silent bot must receive Ready")
        silentBots.push(b)
      }
      console.log("  10 silent bots joined; waiting 1.8s for gateway heartbeat timeout enforcement...")
      await Bun.sleep(1800)
      const closedCount = silentBots.filter((b) => b.closed).length
      const mTimeout = await getMetrics(PORT_TIMEOUT)
      console.log(`  Silent bots closed by server: ${closedCount}/10`)
      console.log(`  GET /metrics -> ${JSON.stringify(mTimeout)}`)
      assert(closedCount === 10, `Expected all 10 silent bots timed out and closed, got ${closedCount}`)
      assert(
        Number(mTimeout.heartbeat_timeouts) >= 10,
        `Expected heartbeat_timeouts >= 10, got ${mTimeout.heartbeat_timeouts}`,
      )
      assert(Number(mTimeout.active_connections) === 0, `Expected 0 active connections after timeout`)
      await postAdmin(PORT_TIMEOUT, "/admin/shutdown")
      await gwTimeout.exited
    } finally {
      gwTimeout.kill()
    }

    // --------------------------------------------------------------------------
    // Start Main Gateway Instance #1
    // --------------------------------------------------------------------------
    console.log("\n[PHASE 2] Starting Gateway Instance #1 (TCP + RFC 6455 WebSocket, TenantSocialDO authority)...")
    const gw1 = spawnGateway(PORT_MAIN, [
      "--social-url",
      social.url,
      "--social-secret",
      SOCIAL_SECRET,
      "--heartbeat-ms",
      "5000",
      "--timeout-ms",
      "30000",
      "--shed-threshold",
      "8",
      "--max-queue",
      "16",
    ])

    try {
      const health1 = await waitForHealth(PORT_MAIN)
      console.log(`  GET /health -> ${JSON.stringify(health1)}`)

      // ------------------------------------------------------------------------
      // PHASE 2A: Exact edge-gateway HS256 JWT verification & rejection
      // ------------------------------------------------------------------------
      console.log("\n[PHASE 2A] Verifying edge-gateway HS256 JWT acceptance & rejections over RFC 6455 WebSocket...")
      const validTok = await mintEdgeVoiceToken({ tenantID: "ten_alpha1", channelID: "chn_lobby1", sub: "usr_alice1" })
      const wsValid = new WsBot(PORT_MAIN, "ten_alpha1", "chn_lobby1", "usr_alice1")
      await wsValid.waitOpen()
      wsValid.send(
        makeFrame(1, "Identify", "Identify", {
          token: validTok,
          tenant_id: "ten_alpha1",
          channel_id: "chn_lobby1",
          participant_id: "usr_alice1",
        }),
      )
      const readyRaw = await wsValid.nextMsg()
      assert(readyRaw !== null, "Valid WS bot must receive Ready")
      console.log(`  [WIRE WS RX valid] ${readyRaw}`)
      const readyObj = parseSignalFrame(readyRaw)
      assert(readyObj !== null && readyObj.op === "Ready", "Expected Ready op")
      assert(
        readNum(extractVariant(readyObj.payload, "Ready"), "roster_epoch") >= 1,
        "Expected Ready.roster_epoch >= 1",
      )
      wsValid.leaveAndClose()

      const badCases: Array<{ label: string; token: string }> = [
        { label: "tampered_sig", token: validTok.slice(0, -4) + "AAAA" },
        {
          label: "expired_jwt",
          token: await mintEdgeVoiceToken({
            tenantID: "ten_alpha1",
            channelID: "chn_lobby1",
            sub: "usr_bob1",
            expOffsetSecs: -60,
          }),
        },
        {
          label: "mismatched_channel",
          token: await mintEdgeVoiceToken({
            tenantID: "ten_alpha1",
            channelID: "chn_other1",
            sub: "usr_carol1",
          }),
        },
        {
          label: "wrong_issuer",
          token: await mintEdgeVoiceToken({
            tenantID: "ten_alpha1",
            channelID: "chn_lobby1",
            sub: "usr_dave1",
            iss: "untrusted-issuer",
          }),
        },
      ]

      for (const bc of badCases) {
        const wsBad = new WsBot(PORT_MAIN, "ten_alpha1", "chn_lobby1", bc.label)
        await wsBad.waitOpen()
        wsBad.send(
          makeFrame(1, "Identify", "Identify", {
            token: bc.token,
            tenant_id: "ten_alpha1",
            channel_id: "chn_lobby1",
            participant_id: bc.label,
          }),
        )
        const errRaw = await wsBad.nextMsg()
        console.log(`  [WIRE WS RX ${bc.label}] ${errRaw}`)
        assert(
          errRaw !== null && errRaw.includes("UNAUTHORIZED"),
          `Expected UNAUTHORIZED for ${bc.label}, got ${errRaw}`,
        )
      }

      await Bun.sleep(150)
      const mAuth = await getMetrics(PORT_MAIN)
      assert(Number(mAuth.tokens_verified) >= 1, "tokens_verified >= 1")
      assert(Number(mAuth.tokens_rejected) === 4, `Expected tokens_rejected == 4, got ${mAuth.tokens_rejected}`)
      assert(Number(mAuth.active_rooms) === 0, `Expected 0 active rooms after alice left, got ${mAuth.active_rooms}`)
      console.log(
        `  Auth checks PASSED: tokens_verified=${mAuth.tokens_verified}, tokens_rejected=${mAuth.tokens_rejected}, active_rooms=${mAuth.active_rooms}`,
      )

      // ------------------------------------------------------------------------
      // PHASE 2B: Rapid Join/Leave Storm (200 bots across 5 rooms)
      // ------------------------------------------------------------------------
      console.log("\n[PHASE 2B] Rapid Join/Leave Storm (200 bots across 5 ephemeral rooms)...")
      const stormStart = Date.now()
      const stormPromises: Promise<void>[] = []
      for (let i = 0; i < 200; i++) {
        stormPromises.push(
          (async () => {
            const ch = `chn_eph${i % 5}`
            const b = new TcpBot(PORT_MAIN, "ten_storm1", ch, `usr_storm${i}`)
            await b.waitConnect()
            const tok = await mintEdgeVoiceToken({ tenantID: "ten_storm1", channelID: ch, sub: `usr_storm${i}` })
            b.sendLine(
              makeFrame(1, "Identify", "Identify", {
                token: tok,
                tenant_id: "ten_storm1",
                channel_id: ch,
                participant_id: `usr_storm${i}`,
              }),
            )
            await b.waitForOp("Ready")
            b.sendLine(makeFrame(2, "Heartbeat", "Heartbeat", { nonce: i, sent_at_ms: Date.now() }))
            await b.waitForOp("HeartbeatAck")
            b.leaveAndClose()
          })(),
        )
      }
      await Promise.all(stormPromises)
      await Bun.sleep(400)
      const mStorm = await getMetrics(PORT_MAIN)
      console.log(`  Rapid join/leave storm completed in ${Date.now() - stormStart}ms`)
      console.log(
        `  Post-storm metrics: active_connections=${mStorm.active_connections}, active_rooms=${mStorm.active_rooms}, rooms_cleaned_up=${mStorm.rooms_cleaned_up}`,
      )
      assert(Number(mStorm.active_connections) === 0, `Leaked connections after storm: ${mStorm.active_connections}`)
      assert(Number(mStorm.active_rooms) === 0, `Leaked rooms after storm: ${mStorm.active_rooms}`)

      // ------------------------------------------------------------------------
      // PHASE 3: 2,050 Concurrent Live Bot Sessions (50 WS + 2,000 TCP)
      // ------------------------------------------------------------------------
      const NUM_WS = 50
      const NUM_TCP = 2000
      const TOTAL_BOTS = NUM_WS + NUM_TCP
      const NUM_ROOMS = 20

      console.log(
        `\n[PHASE 3] Connecting ${TOTAL_BOTS} concurrent live bots (${NUM_WS} RFC 6455 WS + ${NUM_TCP} NDJSON TCP across ${NUM_ROOMS} rooms)...`,
      )
      const tConnectStart = Date.now()
      const wsBots: WsBot[] = []
      const tcpBots: TcpBot[] = []

      // Connect 50 WebSocket bots
      await Promise.all(
        Array.from({ length: NUM_WS }, async (_, i) => {
          const ch = `chn_room${i % NUM_ROOMS}`
          const bot = new WsBot(PORT_MAIN, "ten_prod1", ch, `usr_ws${i}`)
          await bot.waitOpen()
          const tok = await mintEdgeVoiceToken({ tenantID: "ten_prod1", channelID: ch, sub: `usr_ws${i}` })
          bot.send(
            makeFrame(1, "Identify", "Identify", {
              token: tok,
              tenant_id: "ten_prod1",
              channel_id: ch,
              participant_id: `usr_ws${i}`,
            }),
          )
          const ready = await bot.waitForOp("Ready")
          const readyPayload = extractVariant(ready.payload, "Ready")
          bot.ssrc = readNum(readyPayload, "ssrc")
          bot.resumeToken = readStr(readyPayload, "resume_token")
          bot.sfuEndpoint = readStr(readyPayload, "sfu_endpoint")
          wsBots.push(bot)
        }),
      )

      // Connect 2,000 TCP bots in waves of 200 for clean kernel SYN backlog
      for (let base = 0; base < NUM_TCP; base += 200) {
        await Promise.all(
          Array.from({ length: 200 }, async (_, offset) => {
            const i = base + offset
            const ch = `chn_room${i % NUM_ROOMS}`
            const bot = new TcpBot(PORT_MAIN, "ten_prod1", ch, `usr_tcp${i}`)
            await bot.waitConnect()
            const tok = await mintEdgeVoiceToken({ tenantID: "ten_prod1", channelID: ch, sub: `usr_tcp${i}` })
            bot.sendLine(
              makeFrame(1, "Identify", "Identify", {
                token: tok,
                tenant_id: "ten_prod1",
                channel_id: ch,
                participant_id: `usr_tcp${i}`,
              }),
            )
            const ready = await bot.waitForOp("Ready")
            const readyPayload = extractVariant(ready.payload, "Ready")
            bot.ssrc = readNum(readyPayload, "ssrc")
            bot.resumeToken = readStr(readyPayload, "resume_token")
            bot.sfuEndpoint = readStr(readyPayload, "sfu_endpoint")
            tcpBots.push(bot)
          }),
        )
      }

      const connectMs = Date.now() - tConnectStart
      console.log(`  All ${TOTAL_BOTS} bots connected & authenticated in ${connectMs}ms!`)

      // Send heartbeats from all 2,050 bots and verify HeartbeatAck
      const tHbStart = Date.now()
      await Promise.all([
        ...wsBots.map(async (b, idx) => {
          b.send(makeFrame(2, "Heartbeat", "Heartbeat", { nonce: 1000 + idx, sent_at_ms: Date.now() }))
          await b.waitForOp("HeartbeatAck")
        }),
        ...tcpBots.map(async (b, idx) => {
          b.sendLine(makeFrame(2, "Heartbeat", "Heartbeat", { nonce: 2000 + idx, sent_at_ms: Date.now() }))
          await b.waitForOp("HeartbeatAck")
        }),
      ])
      console.log(`  2,050/2,050 Heartbeat -> HeartbeatAck round-trips completed in ${Date.now() - tHbStart}ms!`)

      // Manifold batch fan-out + Priority Load Shedding burst in chn_room0
      console.log("  Driving Manifold batch fan-out & priority load shedding burst in chn_room0...")
      const room0Sender = tcpBots.find((b) => b.channelId === "chn_room0")
      const room0Listener = wsBots.find((b) => b.channelId === "chn_room0")
      assert(room0Sender !== undefined && room0Listener !== undefined, "Expected sender and listener in chn_room0")
      for (let k = 0; k < 25; k++) {
        room0Sender.sendLine(
          makeFrame(10 + k, "Speaking", "Speaking", {
            ssrc: room0Sender.ssrc,
            speaking: true,
            audio_level_db: 40,
            is_ai: false,
          }),
        )
      }
      room0Sender.sendLine(
        makeFrame(99, "AiInterrupt", "AiInterrupt", {
          ai_ssrc: 999999,
          interrupted_by_ssrc: room0Sender.ssrc,
          timestamp_ms: Date.now(),
          reason: "human_vad_barge_in",
        }),
      )
      const aiIntFrame = await room0Listener.waitForOp("AiInterrupt")
      console.log(`  [WIRE WS RX Critical AiInterrupt under Speaking spike] ${JSON.stringify(aiIntFrame)}`)

      const mPeak = await getMetrics(PORT_MAIN)
      console.log(`  Peak metrics: ${JSON.stringify(mPeak)}`)
      assert(
        Number(mPeak.active_connections) === TOTAL_BOTS,
        `Expected ${TOTAL_BOTS} active_connections, got ${mPeak.active_connections}`,
      )
      assert(Number(mPeak.active_rooms) === NUM_ROOMS, `Expected ${NUM_ROOMS} active_rooms, got ${mPeak.active_rooms}`)
      assert(Number(mPeak.batches_dispatched) > 0, "Expected Manifold batches_dispatched > 0")
      assert(Number(mPeak.serializations_saved) > 0, "Expected Manifold serializations_saved > 0")
      assert(
        Number(mPeak.social_sync_requests) >= TOTAL_BOTS,
        `Expected social_sync_requests >= ${TOTAL_BOTS}, got ${mPeak.social_sync_requests}`,
      )

      // ------------------------------------------------------------------------
      // PHASE 4: Live SFU_MIGRATE Failover Across All 2,050 Bots
      // ------------------------------------------------------------------------
      console.log(`\n[PHASE 4] Triggering live SFU_MIGRATE failover on sfu-primary-1 across ${TOTAL_BOTS} bots...`)
      const tMigStart = Date.now()
      const migPromises = [
        ...wsBots.map((b) => b.waitForOp("SfuMigrate", 15000)),
        ...tcpBots.map((b) => b.waitForOp("SfuMigrate", 15000)),
      ]
      const failoverReport = await postAdmin(PORT_MAIN, "/admin/sfu-fail?sfu=sfu-primary-1")
      console.log(`  POST /admin/sfu-fail -> ${JSON.stringify(failoverReport)}`)
      const migFrames = await Promise.all(migPromises)
      const migMs = Date.now() - tMigStart
      console.log(`  [WIRE SAMPLE SfuMigrate] ${JSON.stringify(migFrames[0])}`)
      console.log(
        `  ALL ${migFrames.length}/${TOTAL_BOTS} live bots received SFU_MIGRATE in ${migMs}ms with 0 dropped calls!`,
      )

      assert(readNum(failoverReport, "rooms_migrated") === NUM_ROOMS, `Expected ${NUM_ROOMS} rooms migrated`)
      assert(readNum(failoverReport, "sessions_notified") === TOTAL_BOTS, `Expected ${TOTAL_BOTS} sessions notified`)
      for (const f of migFrames) {
        const migPayload = extractVariant(f.payload, "SfuMigrate")
        const newSfuEndpoint = readStr(migPayload, "new_sfu_endpoint")
        const resumeToken = readStr(migPayload, "resume_token")
        assert(newSfuEndpoint === "10.0.2.20:50001", `Unexpected new_sfu_endpoint: ${newSfuEndpoint}`)
        assert(
          resumeToken.startsWith("rsm_") || resumeToken.startsWith("rtok_"),
          `Missing resume_token in SfuMigrate: ${resumeToken}`,
        )
      }

      // ------------------------------------------------------------------------
      // PHASE 5: Real Gateway Process Restart + 100% Resume-Token Recovery from TenantSocialDO
      // ------------------------------------------------------------------------
      console.log(
        "\n[PHASE 5] Shutting down Gateway Instance #1 and restarting Gateway Instance #2 (zero --state-file, TenantSocialDO lazy hydration)...",
      )
      const savedState = [
        ...wsBots.map((b) => ({
          kind: "ws" as const,
          tenantId: b.tenantId,
          channelId: b.channelId,
          participantId: b.participantId,
          ssrc: b.ssrc,
          resumeToken: b.resumeToken,
        })),
        ...tcpBots.map((b) => ({
          kind: "tcp" as const,
          tenantId: b.tenantId,
          channelId: b.channelId,
          participantId: b.participantId,
          ssrc: b.ssrc,
          resumeToken: b.resumeToken,
        })),
      ]

      const shutResp = await postAdmin(PORT_MAIN, "/admin/shutdown")
      console.log(`  POST /admin/shutdown -> ${JSON.stringify(shutResp)}`)
      const gw1Exit = await gw1.exited
      console.log(`  Gateway Instance #1 exited cleanly with code ${gw1Exit}`)
      assert(gw1Exit === 0, `Expected gw1 exit code 0, got ${gw1Exit}`)

      for (const b of tcpBots) b.destroy()
      for (const b of wsBots) {
        try {
          b.ws.close()
        } catch {
          // ignore
        }
      }

      // Launch brand-new Gateway Instance #2, hydrating lazily from TenantSocialDO.
      const gw2 = spawnGateway(PORT_MAIN, [
        "--social-url",
        social.url,
        "--social-secret",
        SOCIAL_SECRET,
        "--heartbeat-ms",
        "5000",
        "--timeout-ms",
        "30000",
      ])

      try {
        const health2 = await waitForHealth(PORT_MAIN)
        console.log(`  Gateway Instance #2 healthy -> ${JSON.stringify(health2)}`)

        const tResumeStart = Date.now()
        const resumedWs: WsBot[] = []
        const resumedTcp: TcpBot[] = []

        // Reconnect all 50 WS bots using ONLY resume_token (no JWT)
        const wsSaved = savedState.filter((s) => s.kind === "ws")
        await Promise.all(
          wsSaved.map(async (s) => {
            const bot = new WsBot(PORT_MAIN, s.tenantId, s.channelId, s.participantId)
            await bot.waitOpen()
            bot.send(
              makeFrame(1, "Identify", "Identify", {
                token: "",
                tenant_id: s.tenantId,
                channel_id: s.channelId,
                participant_id: s.participantId,
                resume_token: s.resumeToken,
              }),
            )
            const ready = await bot.waitForOp("Ready")
            const readyPayload = extractVariant(ready.payload, "Ready")
            const resumedSsrc = readNum(readyPayload, "ssrc")
            const resumedEndpoint = readStr(readyPayload, "sfu_endpoint")
            assert(resumedSsrc === s.ssrc, `SSRC mismatch on WS resume: ${resumedSsrc} != ${s.ssrc}`)
            assert(
              resumedEndpoint === "10.0.2.20:50001",
              `Expected migrated SFU endpoint after restart, got ${resumedEndpoint}`,
            )
            resumedWs.push(bot)
          }),
        )

        // Reconnect all 2,000 TCP bots in waves of 200 using ONLY resume_token (no JWT)
        const tcpSaved = savedState.filter((s) => s.kind === "tcp")
        for (let base = 0; base < tcpSaved.length; base += 200) {
          await Promise.all(
            tcpSaved.slice(base, base + 200).map(async (s) => {
              const bot = new TcpBot(PORT_MAIN, s.tenantId, s.channelId, s.participantId)
              await bot.waitConnect()
              bot.sendLine(
                makeFrame(1, "Identify", "Identify", {
                  token: "",
                  tenant_id: s.tenantId,
                  channel_id: s.channelId,
                  participant_id: s.participantId,
                  resume_token: s.resumeToken,
                }),
              )
              const ready = await bot.waitForOp("Ready")
              const readyPayload = extractVariant(ready.payload, "Ready")
              const resumedSsrc = readNum(readyPayload, "ssrc")
              const resumedEndpoint = readStr(readyPayload, "sfu_endpoint")
              assert(resumedSsrc === s.ssrc, `SSRC mismatch on TCP resume: ${resumedSsrc} != ${s.ssrc}`)
              assert(
                resumedEndpoint === "10.0.2.20:50001",
                `Expected migrated SFU endpoint after restart, got ${resumedEndpoint}`,
              )
              resumedTcp.push(bot)
            }),
          )
        }

        const resumeMs = Date.now() - tResumeStart
        console.log(
          `  100% SESSION RECOVERY VERIFIED: ${resumedWs.length + resumedTcp.length}/${TOTAL_BOTS} bots resumed from TenantSocialDO with exact original SSRCs & backup SFU in ${resumeMs}ms!`,
        )

        // Clean leave for all 2,050 bots -> prove ZERO leaked channel state in both gateway and TenantSocialDO
        for (const b of resumedWs) b.leaveAndClose()
        for (const b of resumedTcp) b.leaveAndClose()
        let mFinal = await getMetrics(PORT_MAIN)
        const drainDeadline = Date.now() + 5000
        while (
          Date.now() < drainDeadline &&
          (Number(mFinal.active_connections) > 0 || Number(mFinal.active_rooms) > 0)
        ) {
          await Bun.sleep(100)
          mFinal = await getMetrics(PORT_MAIN)
        }
        console.log(`  Final Gateway Instance #2 metrics: ${JSON.stringify(mFinal)}`)
        assert(
          Number(mFinal.lazy_hydrations) >= NUM_ROOMS,
          `Expected lazy_hydrations >= ${NUM_ROOMS}, got ${mFinal.lazy_hydrations}`,
        )
        assert(
          Number(mFinal.resumes_succeeded) === TOTAL_BOTS,
          `Expected ${TOTAL_BOTS} resumes_succeeded, got ${mFinal.resumes_succeeded}`,
        )
        assert(Number(mFinal.active_connections) === 0, `LEAKED CONNECTIONS: ${mFinal.active_connections}`)
        assert(Number(mFinal.active_rooms) === 0, `LEAKED ROOMS: ${mFinal.active_rooms}`)
        assert(Number(mFinal.durable_members) === 0, `LEAKED DURABLE MEMBERS: ${mFinal.durable_members}`)
        assert(
          Number(mFinal.rooms_cleaned_up) === NUM_ROOMS,
          `Expected ${NUM_ROOMS} rooms_cleaned_up, got ${mFinal.rooms_cleaned_up}`,
        )
        for (let r = 0; r < NUM_ROOMS; r++) {
          assert(
            social.getRoomSnapshot("ten_prod1", `chn_room${r}`) === undefined,
            `Leaked TenantSocialDO room chn_room${r}`,
          )
        }

        await postAdmin(PORT_MAIN, "/admin/shutdown")
        const gw2Exit = await gw2.exited
        assert(gw2Exit === 0, `Expected gw2 exit code 0, got ${gw2Exit}`)
        console.log(`  Gateway Instance #2 exited cleanly with code ${gw2Exit}`)
      } finally {
        gw2.kill()
      }
    } finally {
      gw1.kill()
    }
  } finally {
    await social.server.stop(true)
  }

  console.log("\n=== ALL BWF-3296 LIVE VERIFICATION GATES PASSED (100% TenantSocialDO RECOVERY, 0 LEAKED STATE) ===")
}

main().catch((error: unknown) => {
  console.error("VERIFICATION FAILED:", error)
  process.exit(1)
})
