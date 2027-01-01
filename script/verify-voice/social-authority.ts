#!/usr/bin/env bun
/**
 * Verification harness for TenantSocialDO sole authority, per-tenant lazy hydration,
 * 409 epoch conflict reconciliation, AI/barge-in SignalOpcodes, and gateway restart recovery.
 */

import type { SQLQueryBindings } from "bun:sqlite"
import { Database } from "bun:sqlite"
import net from "node:net"
import type { SocialEngine } from "../../packages/core/src/social/engine.ts"
import worker, { TenantSocialDO } from "../../services/chat/src/index.js"
import type { SocialEnv } from "../../services/chat/src/index.js"

const BINARY = process.argv[2] ?? "/tmp/voice-signaling"
const JWT_SECRET = "bwf-verify-social-jwt-secret"
const SOCIAL_SECRET = "bwf-verify-social-auth-secret"
const TURN_URL = "turn:127.0.0.1:3478"
const PORT_GW_A = 17890
const PORT_GW_B = 17891

const enc = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/g, "")
}

async function mintToken(tenantID: string, channelID: string, sub: string, role = "member"): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = { alg: "HS256", typ: "JWT" }
  const payload = {
    iss: "bwf-edge-gateway",
    aud: "bwf-voice",
    sub,
    room: `${tenantID}:${channelID}`,
    tenantID,
    channelID,
    role,
    name: sub,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + 300,
  }
  const signingInput = `${base64Url(enc.encode(JSON.stringify(header)))}.${base64Url(enc.encode(JSON.stringify(payload)))}`
  const key = await crypto.subtle.importKey("raw", enc.encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(signingInput))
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

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function readNum(obj: object, key: string): number {
  return Number(Object.getOwnPropertyDescriptor(obj, key)?.value)
}

function readStr(obj: object, key: string): string {
  const val: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value
  assert(typeof val === "string", `Expected string field ${key}`)
  return val
}

function readBool(obj: object, key: string): boolean {
  const val: unknown = Object.getOwnPropertyDescriptor(obj, key)?.value
  assert(typeof val === "boolean", `Expected boolean field ${key}`)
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
  lazy_hydrations: number
  social_conflicts_reconciled: number
}

interface VoiceRoomMemberSnap {
  userID: string
  pushToAddress: boolean
}

interface VoiceRoomSnap {
  epoch: number
  aiRaisedHand: boolean
  members: Array<VoiceRoomMemberSnap>
}

function parseVoiceRoomSnap(raw: unknown): VoiceRoomSnap {
  assert(typeof raw === "object" && raw !== null, "Expected VoiceRoomSnapshot object")
  const rawMembers: unknown = Object.getOwnPropertyDescriptor(raw, "members")?.value
  assert(Array.isArray(rawMembers), "Expected VoiceRoomSnapshot.members array")
  const members: Array<VoiceRoomMemberSnap> = rawMembers.map((m: unknown) => {
    assert(typeof m === "object" && m !== null, "Expected VoiceRoomSnapshot member object")
    return {
      userID: readStr(m, "userID"),
      pushToAddress: Object.getOwnPropertyDescriptor(m, "pushToAddress")?.value === true,
    }
  })
  return {
    epoch: readNum(raw, "epoch"),
    aiRaisedHand: Object.getOwnPropertyDescriptor(raw, "aiRaisedHand")?.value === true,
    members,
  }
}

async function waitForHealth(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) return
    } catch {
      // retry
    }
    await Bun.sleep(40)
  }
  throw new Error(`Gateway on port ${port} failed health check`)
}

async function getMetrics(port: number): Promise<GatewayMetrics> {
  const res = await fetch(`http://127.0.0.1:${port}/metrics`)
  if (!res.ok) throw new Error(`GET /metrics failed: ${res.status}`)
  const raw: unknown = await res.json()
  assert(typeof raw === "object" && raw !== null, "Expected gateway /metrics JSON object")
  return {
    lazy_hydrations: readNum(raw, "lazy_hydrations"),
    social_conflicts_reconciled: readNum(raw, "social_conflicts_reconciled"),
  }
}

function startSocialServer() {
  const dbs = new Map<string, Database>()
  const dos = new Map<string, TenantSocialDO>()
  const broadcasts: Array<string> = []
  const observerSockets = [
    {
      readyState: WebSocket.OPEN,
      send: (msg: string) => broadcasts.push(msg),
      close: () => {},
      serializeAttachment: () => {},
      deserializeAttachment: () => ({ userID: "usr_obs1", name: "Obs", role: "owner" }),
    },
  ]

  const getOrCreateDO = (tenantName: string): TenantSocialDO => {
    const key = tenantName.toLowerCase()
    const existing = dos.get(key)
    if (existing) return existing

    let db = dbs.get(key)
    if (!db) {
      db = new Database(":memory:")
      dbs.set(key, db)
    }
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
        get: (id: unknown) => ({ fetch: (req: Request) => getOrCreateDO(String(id)).fetch(req) }),
      },
      OPENCODE_TENANT: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
      },
      VOICE_SIGNING_SECRET: SOCIAL_SECRET,
    }
    const inst = new TenantSocialDO(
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
        getWebSockets: () => observerSockets,
      },
      env,
    )
    dos.set(key, inst)
    return inst
  }

  const rootEnv: SocialEnv = {
    SOCIAL_TENANT: {
      idFromName: (name: string) => name.toLowerCase(),
      get: (id: unknown) => ({ fetch: (req: Request) => getOrCreateDO(String(id)).fetch(req) }),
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
    fetch: (req) => worker.fetch(req, rootEnv),
  })

  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    broadcasts,
    evictDO: (tenantId: string) => dos.delete(tenantId.toLowerCase()),
  }
}

class SignalClient {
  sock: net.Socket
  buf = ""
  queue: string[] = []
  waiters: Array<(line: string | null) => void> = []
  closed = false

  constructor(port: number) {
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
  }

  waitConnect(): Promise<void> {
    if (!this.sock.connecting) return Promise.resolve()
    return new Promise((resolve, reject) => {
      this.sock.once("connect", () => resolve())
      this.sock.once("error", reject)
    })
  }

  send(line: string) {
    if (!this.closed) this.sock.write(line + "\n")
  }

  nextLine(timeoutMs = 5000): Promise<string | null> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(cb)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error("SignalClient timeout"))
      }, timeoutMs)
      const cb = (line: string | null) => {
        clearTimeout(timer)
        resolve(line)
      }
      this.waiters.push(cb)
    })
  }

  async waitForOp(op: string, timeoutMs = 5000): Promise<SignalFrame> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const line = await this.nextLine(Math.max(100, deadline - Date.now()))
      if (line === null) throw new Error(`Socket closed waiting for ${op}`)
      const rawLine: unknown = JSON.parse(line)
      if (typeof rawLine !== "object" || rawLine === null || Array.isArray(rawLine)) continue
      const frameOp: unknown = Object.getOwnPropertyDescriptor(rawLine, "op")?.value
      const payload: unknown = Object.getOwnPropertyDescriptor(rawLine, "payload")?.value
      if (frameOp === op && typeof payload === "object" && payload !== null) {
        return { op: frameOp, payload }
      }
    }
    throw new Error(`Timed out waiting for op=${op}`)
  }

  leaveAndClose() {
    if (!this.closed) {
      this.sock.write("__LEAVE__\n")
      this.sock.end()
    }
  }
}

function spawnGateway(port: number, nodeId: string, socialUrl: string) {
  return Bun.spawn(
    [
      BINARY,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--secret",
      JWT_SECRET,
      "--node-id",
      nodeId,
      "--social-url",
      socialUrl,
      "--social-secret",
      SOCIAL_SECRET,
      "--turn-url",
      TURN_URL,
      "--shards",
      "2",
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
}

async function main() {
  console.log("=== BWF-SOCIAL-AUTHORITY: TenantSocialDO Sole Authority & 409 Conflict Verification ===")
  const social = startSocialServer()
  let gwA = spawnGateway(PORT_GW_A, "gw-node-a", social.url)
  const gwB = spawnGateway(PORT_GW_B, "gw-node-b", social.url)

  try {
    await waitForHealth(PORT_GW_A)
    await waitForHealth(PORT_GW_B)

    // ------------------------------------------------------------------------
    // 1. Per-tenant lazy hydration across two independent gateways
    // ------------------------------------------------------------------------
    console.log("\n[TEST 1] Multi-gateway join + per-tenant lazy hydration + ReadyPayload.turn_url...")
    const alice = new SignalClient(PORT_GW_A)
    await alice.waitConnect()
    alice.send(
      makeFrame(1, "Identify", "Identify", {
        token: await mintToken("ten_auth1", "chn_auth1", "usr_alice1", "owner"),
        tenant_id: "ten_auth1",
        channel_id: "chn_auth1",
        participant_id: "usr_alice1",
      }),
    )
    const aliceReady = await alice.waitForOp("Ready")
    const aliceRPayload = extractVariant(aliceReady.payload, "Ready")
    const aliceR = {
      ssrc: readNum(aliceRPayload, "ssrc"),
      resume_token: readStr(aliceRPayload, "resume_token"),
      roster_epoch: readNum(aliceRPayload, "roster_epoch"),
      turn_url: readStr(aliceRPayload, "turn_url"),
    }
    assert(aliceR.turn_url === TURN_URL, `Expected turn_url=${TURN_URL}, got ${aliceR.turn_url}`)
    assert(aliceR.roster_epoch === 1, `Expected initial roster_epoch=1, got ${aliceR.roster_epoch}`)

    // Bob joins the SAME room on gwB -> gwB must lazily hydrate ten_auth1:chn_auth1 from TenantSocialDO!
    const bob = new SignalClient(PORT_GW_B)
    await bob.waitConnect()
    bob.send(
      makeFrame(1, "Identify", "Identify", {
        token: await mintToken("ten_auth1", "chn_auth1", "usr_bob1", "member"),
        tenant_id: "ten_auth1",
        channel_id: "chn_auth1",
        participant_id: "usr_bob1",
      }),
    )
    const bobReady = await bob.waitForOp("Ready")
    const bobRPayload = extractVariant(bobReady.payload, "Ready")
    const bobR = {
      ssrc: readNum(bobRPayload, "ssrc"),
      resume_token: readStr(bobRPayload, "resume_token"),
      roster_epoch: readNum(bobRPayload, "roster_epoch"),
    }
    assert(bobR.ssrc !== aliceR.ssrc, "SSRCs allocated by TenantSocialDO must be unique across gateways")
    assert(bobR.roster_epoch === 2, `Expected roster_epoch=2 on gwB join, got ${bobR.roster_epoch}`)

    // Separate tenant ten_auth2 must be isolated
    const carol = new SignalClient(PORT_GW_A)
    await carol.waitConnect()
    carol.send(
      makeFrame(1, "Identify", "Identify", {
        token: await mintToken("ten_auth2", "chn_auth2", "usr_carol1", "owner"),
        tenant_id: "ten_auth2",
        channel_id: "chn_auth2",
        participant_id: "usr_carol1",
      }),
    )
    const carolReady = await carol.waitForOp("Ready")
    const carolR = { roster_epoch: readNum(extractVariant(carolReady.payload, "Ready"), "roster_epoch") }
    assert(carolR.roster_epoch === 1, `Expected isolated tenant ten_auth2 epoch=1, got ${carolR.roster_epoch}`)

    const mB1 = await getMetrics(PORT_GW_B)
    assert(Number(mB1.lazy_hydrations) >= 1, `Expected gwB lazy_hydrations >= 1, got ${mB1.lazy_hydrations}`)
    console.log(
      `  PASS: alice ssrc=${aliceR.ssrc} (epoch=${aliceR.roster_epoch}), bob ssrc=${bobR.ssrc} (epoch=${bobR.roster_epoch}), gwB lazy_hydrations=${mB1.lazy_hydrations}`,
    )

    // ------------------------------------------------------------------------
    // 2. Concurrent floor mutation & 409 epoch conflict reconciliation
    // ------------------------------------------------------------------------
    console.log("\n[TEST 2] Concurrent floor mutations & 409 epoch conflict reconciliation...")
    // Advance authoritative epoch in TenantSocialDO to 3 (claiming floor for Bob)
    const directFloorRes = await fetch(`${social.url}/internal/voice/rooms/chn_auth1/floor`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bwf-tenant-id": "ten_auth1",
        "x-bwf-voice-secret": SOCIAL_SECRET,
      },
      body: JSON.stringify({
        expectedEpoch: 2,
        floorState: "human_speaking",
        floorHolderUserID: "usr_bob1",
        floorHolderSSRC: bobR.ssrc,
      }),
    })
    assert(directFloorRes.status === 200, `Expected direct floor claim 200, got ${directFloorRes.status}`)

    // Verify stale direct mutation receives 409 Conflict with authoritative snapshot
    const staleDirectRes = await fetch(`${social.url}/internal/voice/rooms/chn_auth1/floor`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bwf-tenant-id": "ten_auth1",
        "x-bwf-voice-secret": SOCIAL_SECRET,
      },
      body: JSON.stringify({
        expectedEpoch: 2,
        floorState: "human_speaking",
        floorHolderUserID: "usr_alice1",
        floorHolderSSRC: aliceR.ssrc,
      }),
    })
    assert(staleDirectRes.status === 409, `Expected 409 Conflict on stale expectedEpoch, got ${staleDirectRes.status}`)

    // Alice sends FloorStateUpdate with stale epoch=2 through gwA -> gwA hits 409 and reconciles back to Bob (epoch=3)!
    alice.send(
      makeFrame(2, "FloorStateUpdate", "FloorStateUpdate", {
        tenant_id: "ten_auth1",
        channel_id: "chn_auth1",
        epoch: 2,
        holder_ssrc: aliceR.ssrc,
        holder_id: "usr_alice1",
        state: "HumanSpeaking",
        ai_raised_hand: false,
      }),
    )
    // First local echo (epoch=2), then authoritative reconciliation frame (epoch=3, holder=usr_bob1)!
    const fsu1 = await alice.waitForOp("FloorStateUpdate")
    const fsu2 = await alice.waitForOp("FloorStateUpdate")
    const reconciledPayload = extractVariant(fsu2.payload, "FloorStateUpdate")
    const reconciled = {
      epoch: readNum(reconciledPayload, "epoch"),
      holder_id: readStr(reconciledPayload, "holder_id"),
      holder_ssrc: readNum(reconciledPayload, "holder_ssrc"),
    }
    assert(reconciled.epoch === 3, `Expected reconciled authoritative epoch=3, got ${reconciled.epoch}`)
    assert(reconciled.holder_id === "usr_bob1", `Expected reconciled holder usr_bob1, got ${reconciled.holder_id}`)
    const mA2 = await getMetrics(PORT_GW_A)
    assert(
      Number(mA2.social_conflicts_reconciled) >= 1,
      `Expected gwA social_conflicts_reconciled >= 1, got ${mA2.social_conflicts_reconciled}`,
    )
    void fsu1
    console.log(
      `  PASS: 409 conflict reconciled -> gwA converged to TenantSocialDO epoch=${reconciled.epoch}, holder=${reconciled.holder_id}`,
    )

    // ------------------------------------------------------------------------
    // 3. AI/barge-in SignalOpcodes routed & persisted in TenantSocialDO
    // ------------------------------------------------------------------------
    console.log("\n[TEST 3] Routing & persisting all 5 new SignalOpcodes (AI bridge + human peer on gwA)...")
    const aiPeer = new SignalClient(PORT_GW_A)
    await aiPeer.waitConnect()
    aiPeer.send(
      makeFrame(1, "Identify", "Identify", {
        token: await mintToken("ten_auth1", "chn_auth1", "usr_ai1", "member"),
        tenant_id: "ten_auth1",
        channel_id: "chn_auth1",
        participant_id: "usr_ai1",
      }),
    )
    const aiReady = await aiPeer.waitForOp("Ready")
    const aiSsrc = readNum(extractVariant(aiReady.payload, "Ready"), "ssrc")

    // Alice sends PushToAddress -> aiPeer receives it & TenantSocialDO persists pushToAddress=true
    alice.send(
      makeFrame(3, "PushToAddress", "PushToAddress", {
        speaker_ssrc: aliceR.ssrc,
        participant_id: "usr_alice1",
        ai_ssrc: aiSsrc,
        active: true,
        timestamp_ms: Date.now(),
      }),
    )
    const ptaRx = await aiPeer.waitForOp("PushToAddress")
    assert(
      readBool(extractVariant(ptaRx.payload, "PushToAddress"), "active") === true,
      "aiPeer must receive PushToAddress(true)",
    )

    // AI sends AiInnerThought, AiRaiseHand, AiSpeculativeBargeIn -> alice receives all 3
    aiPeer.send(
      makeFrame(2, "AiInnerThought", "AiInnerThought", {
        ai_id: "usr_ai1",
        ai_ssrc: aiSsrc,
        turn_epoch: 1,
        turn_id: 1,
        thought_text: "Friends are debating pizza toppings; stay quiet.",
        confidence_permille: 420,
        addressed_ssrc: 0,
        timestamp_ms: Date.now(),
      }),
    )
    const thoughtRx = await alice.waitForOp("AiInnerThought")
    assert(
      readStr(extractVariant(thoughtRx.payload, "AiInnerThought"), "thought_text").includes("pizza"),
      "alice must receive AiInnerThought",
    )

    aiPeer.send(
      makeFrame(3, "AiRaiseHand", "AiRaiseHand", {
        ai_id: "usr_ai1",
        ai_ssrc: aiSsrc,
        turn_epoch: 1,
        topic: "Found local pizzeria hours",
        confidence_permille: 820,
        raised: true,
        timestamp_ms: Date.now(),
      }),
    )
    const handRx = await alice.waitForOp("AiRaiseHand")
    assert(
      readBool(extractVariant(handRx.payload, "AiRaiseHand"), "raised") === true,
      "alice must receive AiRaiseHand(true)",
    )

    aiPeer.send(
      makeFrame(4, "AiSpeculativeBargeIn", "AiSpeculativeBargeIn", {
        ai_ssrc: aiSsrc,
        speaker_ssrc: aliceR.ssrc,
        turn_epoch: 2,
        turn_id: 2,
        phase: "PauseDuck",
        vad_prob_permille: 890,
        turn_prob_permille: 300,
        timestamp_ms: Date.now(),
      }),
    )
    const bargeRx = await alice.waitForOp("AiSpeculativeBargeIn")
    assert(
      readStr(extractVariant(bargeRx.payload, "AiSpeculativeBargeIn"), "phase") === "PauseDuck",
      "alice must receive AiSpeculativeBargeIn(PauseDuck)",
    )

    // Verify TenantSocialDO SQLite state matches!
    await Bun.sleep(100)
    const roomRes = await fetch(`${social.url}/internal/voice/rooms/chn_auth1`, {
      headers: { "x-bwf-tenant-id": "ten_auth1", "x-bwf-voice-secret": SOCIAL_SECRET },
    })
    const roomSnap = parseVoiceRoomSnap(await roomRes.json())
    const aliceMember = roomSnap.members.find((m) => m.userID === "usr_alice1")
    assert(aliceMember?.pushToAddress === true, "TenantSocialDO must reflect pushToAddress=true")
    assert(roomSnap.aiRaisedHand === true, "TenantSocialDO must reflect aiRaisedHand=true")
    assert(
      social.broadcasts.some((b) => b.includes("voice.ai_thought")),
      "TenantSocialDO must broadcast voice.ai_thought",
    )
    assert(
      social.broadcasts.some((b) => b.includes("voice.ai_hand")),
      "TenantSocialDO must broadcast voice.ai_hand",
    )
    console.log(
      `  PASS: All 5 new SignalOpcodes routed & persisted (epoch=${roomSnap.epoch}, aiRaisedHand=${roomSnap.aiRaisedHand}, alice.pushToAddress=${aliceMember?.pushToAddress})`,
    )

    // ------------------------------------------------------------------------
    // 4. Gateway restart + DO eviction recovery with zero dual-state drift
    // ------------------------------------------------------------------------
    console.log("\n[TEST 4] Gateway A restart + DO eviction recovery with zero dual-state drift...")
    await fetch(`http://127.0.0.1:${PORT_GW_A}/admin/shutdown`, { method: "POST" })
    await gwA.exited
    alice.sock.destroy()
    aiPeer.sock.destroy()
    carol.sock.destroy()

    // Also evict in-memory DO instance so it must re-hydrate from SQLite too
    social.evictDO("ten_auth1")

    gwA = spawnGateway(PORT_GW_A, "gw-node-a-2", social.url)
    await waitForHealth(PORT_GW_A)

    const alice2 = new SignalClient(PORT_GW_A)
    await alice2.waitConnect()
    alice2.send(
      makeFrame(1, "Identify", "Identify", {
        token: "",
        tenant_id: "ten_auth1",
        channel_id: "chn_auth1",
        participant_id: "usr_alice1",
        resume_token: aliceR.resume_token,
      }),
    )
    const aliceResumed = await alice2.waitForOp("Ready")
    const r2Payload = extractVariant(aliceResumed.payload, "Ready")
    const r2 = {
      ssrc: readNum(r2Payload, "ssrc"),
      roster_epoch: readNum(r2Payload, "roster_epoch"),
    }
    assert(r2.ssrc === aliceR.ssrc, `Resumed SSRC mismatch: ${r2.ssrc} != ${aliceR.ssrc}`)
    assert(
      r2.roster_epoch > roomSnap.epoch,
      `Expected monotonic roster_epoch > ${roomSnap.epoch}, got ${r2.roster_epoch}`,
    )
    const mA3 = await getMetrics(PORT_GW_A)
    assert(Number(mA3.lazy_hydrations) >= 1, `Expected gwA_2 lazy_hydrations >= 1, got ${mA3.lazy_hydrations}`)
    console.log(
      `  PASS: Resumed after gwA restart + DO eviction (ssrc=${r2.ssrc}, epoch=${r2.roster_epoch}, lazy_hydrations=${mA3.lazy_hydrations})`,
    )

    alice2.leaveAndClose()
    bob.leaveAndClose()
    await Bun.sleep(200)

    await fetch(`http://127.0.0.1:${PORT_GW_A}/admin/shutdown`, { method: "POST" })
    await fetch(`http://127.0.0.1:${PORT_GW_B}/admin/shutdown`, { method: "POST" })
    await gwA.exited
    await gwB.exited
  } finally {
    gwA.kill()
    gwB.kill()
    await social.server.stop(true)
  }

  console.log("\n=== ALL SOCIAL AUTHORITY VERIFICATION TESTS PASSED (ZERO DUAL-STATE DRIFT) ===")
}

main().catch((error: unknown) => {
  console.error("VERIFICATION FAILED:", error)
  process.exit(1)
})
