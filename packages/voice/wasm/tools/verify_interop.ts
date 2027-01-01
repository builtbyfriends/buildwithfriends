import { dlopen, FFIType, ptr } from "bun:ffi"

const DAVE_FOOTER_LEN = 10
const DAVE_MAGIC_MARKER = 0xfafa
const DAVE_FRAME_VERSION = 1
const DAVE_FLAG_DTX = 0x01
const DAVE_FLAG_UNENCRYPTED_TOC = 0x02
const OPUS_PAYLOAD_TYPE = 111
const SAMPLE_RATE = 48000
const FRAME_SAMPLES = 960
const GRACE_WINDOW_MS = 2000n

const RTP_EXT_ONE_BYTE_PROFILE = 0xbede
const RTP_EXT_ID_TURN_META = 2

const ERR_INVALID_ARG = -1
const ERR_EPOCH_UNAVAILABLE = -4
const ERR_DECRYPT_FAILED = -6
const ERR_SENDER_UNAVAILABLE = -8
const ERR_CONTEXT_MISMATCH = -9

interface WasmExports {
  memory: WebAssembly.Memory
  __wasm_call_ctors?: () => void
  blood_alloc: (size: number, align: number) => number
  blood_free: (p: number, size: number) => void
  dave_session_size: () => number
  dave_meta_size: () => number
  dave_frame_overhead: () => number
  dave_session_init: (sessionPtr: number) => void
  dave_set_local_ssrc: (sessionPtr: number, ssrc: number) => void
  dave_install_sender_key: (
    sessionPtr: number,
    epoch: number,
    ssrc: number,
    keyPtr: number,
    keyLen: number,
    noncePtr: number,
    nonceLen: number,
    nowMs: bigint,
    graceMs: bigint,
  ) => number
  dave_clear_grace_window: (sessionPtr: number) => void
  dave_current_epoch: (sessionPtr: number) => number
  dave_encrypt_frame: (
    sessionPtr: number,
    ssrc: number,
    seq: number,
    timestamp: number,
    payloadType: number,
    marker: number,
    turnId: number,
    vad: number,
    addressee: number,
    opusPtr: number,
    opusLen: number,
    outPtr: number,
    outLen: number,
  ) => number
  dave_encrypt_frame_ext: (
    sessionPtr: number,
    ssrc: number,
    seq: number,
    timestamp: number,
    payloadType: number,
    marker: number,
    turnId: number,
    vad: number,
    addressee: number,
    extProfile: number,
    extPtr: number,
    extLen: number,
    opusPtr: number,
    opusLen: number,
    outPtr: number,
    outLen: number,
  ) => number
  dave_decrypt_frame: (
    sessionPtr: number,
    ssrc: number,
    seq: number,
    timestamp: number,
    payloadType: number,
    marker: number,
    turnId: number,
    vad: number,
    addressee: number,
    nowMs: bigint,
    framePtr: number,
    frameLen: number,
    outPtr: number,
    outLen: number,
  ) => number
  dave_decrypt_frame_ext: (
    sessionPtr: number,
    ssrc: number,
    seq: number,
    timestamp: number,
    payloadType: number,
    marker: number,
    turnId: number,
    vad: number,
    addressee: number,
    extProfile: number,
    extPtr: number,
    extLen: number,
    nowMs: bigint,
    framePtr: number,
    frameLen: number,
    outPtr: number,
    outLen: number,
  ) => number
  dave_inspect_frame: (wirePtr: number, wireLen: number, metaPtr: number) => number
}

interface RtpMeta {
  ssrc: number
  seq: number
  timestamp: number
  payloadType: number
  marker: boolean
  turnId: number
  vad: number
  addressee: number
  extProfile?: number
  extData?: Uint8Array
}

interface SenderSlot {
  epoch: number
  ssrc: number
  senderKey: Uint8Array
  baseNonce: Uint8Array
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`)
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function generateTonePcm(startSample: number, freqHz: number, amplitude: number): Int16Array {
  const pcm = new Int16Array(FRAME_SAMPLES)
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const t = (startSample + i) / SAMPLE_RATE
    const v = Math.round(Math.sin(2 * Math.PI * freqHz * t) * amplitude)
    pcm[i] = Math.max(-32768, Math.min(32767, v))
  }
  return pcm
}

function buildTurnMetaExtData(turnId: number, vad: number, addressee: number): Uint8Array {
  const out = new Uint8Array(12)
  const view = new DataView(out.buffer)
  out[0] = (RTP_EXT_ID_TURN_META << 4) | 8
  view.setUint32(1, turnId >>> 0, false)
  out[5] = vad & 0xff
  view.setUint32(6, addressee >>> 0, false)
  out[10] = 0
  out[11] = 0
  return out
}

function encodeRtpHeader(meta: RtpMeta): Uint8Array {
  const hasExt = Boolean(meta.extData && meta.extData.length > 0)
  const extData = meta.extData ?? new Uint8Array(0)
  const out = new Uint8Array(12 + (hasExt ? 4 + extData.length : 0))
  const view = new DataView(out.buffer)
  out[0] = 0x80 | (hasExt ? 0x10 : 0x00)
  out[1] = (meta.marker ? 0x80 : 0x00) | (meta.payloadType & 0x7f)
  view.setUint16(2, meta.seq & 0xffff, false)
  view.setUint32(4, meta.timestamp >>> 0, false)
  view.setUint32(8, meta.ssrc >>> 0, false)
  if (hasExt) {
    view.setUint16(12, (meta.extProfile ?? RTP_EXT_ONE_BYTE_PROFILE) & 0xffff, false)
    view.setUint16(14, (extData.length / 4) & 0xffff, false)
    out.set(extData, 16)
  }
  return out
}

function buildFrameNonce(
  baseNonce: Uint8Array,
  meta: { ssrc: number; timestamp: number; seq: number },
  epoch: number,
): Uint8Array {
  const n = new Uint8Array(12)
  const view = new DataView(n.buffer)
  view.setUint32(0, meta.ssrc >>> 0, false)
  view.setUint32(4, meta.timestamp >>> 0, false)
  view.setUint16(8, meta.seq & 0xffff, false)
  view.setUint16(10, epoch & 0xffff, false)
  return n.map((byte, i) => byte ^ (baseNonce[i] ?? 0))
}

function buildDaveFooter(epoch: number, isDtx: boolean): Uint8Array {
  const f = new Uint8Array(DAVE_FOOTER_LEN)
  const view = new DataView(f.buffer)
  view.setUint32(0, epoch >>> 0, false)
  f[4] = DAVE_FLAG_UNENCRYPTED_TOC | (isDtx ? DAVE_FLAG_DTX : 0)
  f[5] = 1
  f[6] = DAVE_FOOTER_LEN
  f[7] = DAVE_FRAME_VERSION
  view.setUint16(8, DAVE_MAGIC_MARKER, false)
  return f
}

const AAD_V2_PREFIX = new TextEncoder().encode("bwf-sframe-aad-v2")

function buildDaveAadV2(meta: RtpMeta, opusToc: number, footer: Uint8Array): Uint8Array {
  const rtp = encodeRtpHeader(meta)
  const aad = new Uint8Array(AAD_V2_PREFIX.length + rtp.length + 13 + 1 + footer.length)
  let off = 0
  aad.set(AAD_V2_PREFIX, off)
  off += AAD_V2_PREFIX.length
  aad.set(rtp, off)
  off += rtp.length
  const view = new DataView(aad.buffer)
  view.setUint32(off, meta.ssrc >>> 0, false)
  off += 4
  view.setUint32(off, meta.turnId >>> 0, false)
  off += 4
  aad[off] = meta.vad & 0xff
  off += 1
  view.setUint32(off, meta.addressee >>> 0, false)
  off += 4
  aad[off] = opusToc
  off += 1
  aad.set(footer, off)
  return aad
}

const wasmPath = process.argv[2] ?? "/tmp/dave.wasm"
const nativeLibPath = process.argv[3] ?? "/tmp/libvoice_native_shim.so"

const wasmBytes = new Uint8Array(await Bun.file(wasmPath).arrayBuffer())
const wasmMod = new WebAssembly.Module(wasmBytes)
const wasmImports = WebAssembly.Module.imports(wasmMod)
assert(wasmImports.length === 0, `expected 0 wasm imports, got ${wasmImports.length}`)

const REQUIRED_WASM_FNS = [
  "blood_alloc",
  "blood_free",
  "dave_session_size",
  "dave_meta_size",
  "dave_frame_overhead",
  "dave_session_init",
  "dave_set_local_ssrc",
  "dave_install_sender_key",
  "dave_clear_grace_window",
  "dave_current_epoch",
  "dave_encrypt_frame",
  "dave_encrypt_frame_ext",
  "dave_decrypt_frame",
  "dave_decrypt_frame_ext",
  "dave_inspect_frame",
] as const

function isWasmExports(raw: unknown): raw is WasmExports {
  if (typeof raw !== "object" || raw === null) return false
  const memory: unknown = Object.getOwnPropertyDescriptor(raw, "memory")?.value
  if (typeof memory !== "object" || memory === null || !("buffer" in memory)) return false
  const ctors: unknown = Object.getOwnPropertyDescriptor(raw, "__wasm_call_ctors")?.value
  if (ctors !== undefined && typeof ctors !== "function") return false
  return REQUIRED_WASM_FNS.every((name) => typeof Object.getOwnPropertyDescriptor(raw, name)?.value === "function")
}

const instance = new WebAssembly.Instance(wasmMod, {})
assert(isWasmExports(instance.exports), "wasm instance exports do not match expected DAVE ABI")
const exp: WasmExports = instance.exports
if (exp.__wasm_call_ctors) {
  exp.__wasm_call_ctors()
}

const nativeLib = dlopen(nativeLibPath, {
  bwf_sodium_init: { args: [], returns: FFIType.i32 },
  bwf_aead_chacha20poly1305_ietf_encrypt_detached: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  bwf_aead_chacha20poly1305_ietf_decrypt_detached: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  bwf_opus_encoder_create: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.u64 },
  bwf_opus_encoder_destroy: { args: [FFIType.u64], returns: FFIType.void },
  bwf_opus_encoder_set_bitrate: { args: [FFIType.u64, FFIType.i32], returns: FFIType.i32 },
  bwf_opus_encoder_encode: {
    args: [FFIType.u64, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  bwf_opus_decoder_create: { args: [FFIType.i32, FFIType.i32], returns: FFIType.u64 },
  bwf_opus_decoder_destroy: { args: [FFIType.u64], returns: FFIType.void },
  bwf_opus_decoder_decode: {
    args: [FFIType.u64, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32],
    returns: FFIType.i32,
  },
})

assert(nativeLib.symbols.bwf_sodium_init() >= 0, "libsodium init failed")

function allocCopy(bytes: Uint8Array): { p: number; len: number } {
  if (bytes.length === 0) {
    return { p: 0, len: 0 }
  }
  const p = exp.blood_alloc(bytes.length, 16) >>> 0
  assert(p !== 0, "wasm alloc failed")
  new Uint8Array(exp.memory.buffer, p, bytes.length).set(bytes)
  return { p, len: bytes.length }
}

function nativeEncryptFrame(slot: SenderSlot, meta: RtpMeta, opusPacket: Uint8Array): Uint8Array {
  assert(meta.ssrc === slot.ssrc, "nativeEncryptFrame ssrc mismatch")
  const toc = opusPacket[0]
  assert(toc !== undefined, "nativeEncryptFrame opusPacket must not be empty")
  const isDtx = opusPacket.length <= 2
  const footer = buildDaveFooter(slot.epoch, isDtx)
  const aad = buildDaveAadV2(meta, toc, footer)
  const nonce = buildFrameNonce(slot.baseNonce, meta, slot.epoch)
  const bodyPlain = opusPacket.subarray(1)
  const ct = new Uint8Array(bodyPlain.length)
  const tag = new Uint8Array(16)
  const rc = nativeLib.symbols.bwf_aead_chacha20poly1305_ietf_encrypt_detached(
    ptr(ct),
    ptr(tag),
    ptr(bodyPlain),
    BigInt(bodyPlain.length),
    ptr(aad),
    BigInt(aad.length),
    ptr(nonce),
    ptr(slot.senderKey),
  )
  assert(rc === 0, `native libsodium encrypt failed: ${rc}`)

  const frame = new Uint8Array(1 + ct.length + DAVE_FOOTER_LEN + 16)
  frame[0] = toc
  frame.set(ct, 1)
  frame.set(footer, 1 + ct.length)
  frame.set(tag, 1 + ct.length + DAVE_FOOTER_LEN)
  return frame
}

function nativeDecryptFrame(slot: SenderSlot, meta: RtpMeta, frame: Uint8Array): Uint8Array {
  assert(meta.ssrc === slot.ssrc, "nativeDecryptFrame ssrc mismatch")
  const wireLen = frame.length - 16
  const wire = frame.subarray(0, wireLen)
  const tag = frame.subarray(wireLen)
  const fStart = wire.length - DAVE_FOOTER_LEN
  const toc = wire[0]
  assert(toc !== undefined, "nativeDecryptFrame wire frame must not be empty")
  const footer = wire.subarray(fStart)
  const ct = wire.subarray(1, fStart)
  const aad = buildDaveAadV2(meta, toc, footer)
  const nonce = buildFrameNonce(slot.baseNonce, meta, slot.epoch)
  const plainBody = new Uint8Array(ct.length)
  const rc = nativeLib.symbols.bwf_aead_chacha20poly1305_ietf_decrypt_detached(
    ptr(plainBody),
    ptr(ct),
    BigInt(ct.length),
    ptr(tag),
    ptr(aad),
    BigInt(aad.length),
    ptr(nonce),
    ptr(slot.senderKey),
  )
  assert(rc === 0, `native libsodium decrypt failed: ${rc}`)
  const opus = new Uint8Array(1 + plainBody.length)
  opus[0] = toc
  opus.set(plainBody, 1)
  return opus
}

function wasmInstallSender(sessionPtr: number, slot: SenderSlot, nowMs: bigint, graceMs: bigint): void {
  const k = allocCopy(slot.senderKey)
  const n = allocCopy(slot.baseNonce)
  const rc = exp.dave_install_sender_key(
    sessionPtr,
    slot.epoch,
    slot.ssrc >>> 0,
    k.p,
    k.len,
    n.p,
    n.len,
    nowMs,
    graceMs,
  )
  exp.blood_free(k.p, k.len)
  exp.blood_free(n.p, n.len)
  assert(rc === 0, `dave_install_sender_key failed: ${rc}`)
}

function wasmEncryptRaw(sessionPtr: number, meta: RtpMeta, opusPacket: Uint8Array): { rc: number; frame: Uint8Array } {
  const inp = allocCopy(opusPacket)
  const outCap = opusPacket.length + exp.dave_frame_overhead()
  const outPtr = exp.blood_alloc(outCap, 16) >>> 0
  let written: number
  if (meta.extData !== undefined || meta.extProfile !== undefined) {
    const ext = allocCopy(meta.extData ?? new Uint8Array(0))
    written = exp.dave_encrypt_frame_ext(
      sessionPtr,
      meta.ssrc >>> 0,
      meta.seq & 0xffff,
      meta.timestamp >>> 0,
      meta.payloadType,
      meta.marker ? 1 : 0,
      meta.turnId >>> 0,
      meta.vad,
      meta.addressee >>> 0,
      (meta.extProfile ?? 0) >>> 0,
      ext.p,
      ext.len,
      inp.p,
      inp.len,
      outPtr,
      outCap,
    )
    if (ext.p !== 0) exp.blood_free(ext.p, ext.len)
  } else {
    written = exp.dave_encrypt_frame(
      sessionPtr,
      meta.ssrc >>> 0,
      meta.seq & 0xffff,
      meta.timestamp >>> 0,
      meta.payloadType,
      meta.marker ? 1 : 0,
      meta.turnId >>> 0,
      meta.vad,
      meta.addressee >>> 0,
      inp.p,
      inp.len,
      outPtr,
      outCap,
    )
  }
  const frame = written > 0 ? new Uint8Array(exp.memory.buffer, outPtr, written).slice() : new Uint8Array(0)
  exp.blood_free(inp.p, inp.len)
  exp.blood_free(outPtr, outCap)
  return { rc: written, frame }
}

function wasmEncrypt(sessionPtr: number, meta: RtpMeta, opusPacket: Uint8Array): Uint8Array {
  const res = wasmEncryptRaw(sessionPtr, meta, opusPacket)
  assert(res.rc > 0, `dave_encrypt_frame failed: ${res.rc}`)
  return res.frame
}

function wasmDecryptRaw(
  sessionPtr: number,
  meta: RtpMeta,
  nowMs: bigint,
  frame: Uint8Array,
): { rc: number; plain: Uint8Array } {
  const inp = allocCopy(frame)
  const outCap = Math.max(frame.length, 64)
  const outPtr = exp.blood_alloc(outCap, 16) >>> 0
  let rc: number
  if (meta.extData !== undefined || meta.extProfile !== undefined) {
    const ext = allocCopy(meta.extData ?? new Uint8Array(0))
    rc = exp.dave_decrypt_frame_ext(
      sessionPtr,
      meta.ssrc >>> 0,
      meta.seq & 0xffff,
      meta.timestamp >>> 0,
      meta.payloadType,
      meta.marker ? 1 : 0,
      meta.turnId >>> 0,
      meta.vad,
      meta.addressee >>> 0,
      (meta.extProfile ?? 0) >>> 0,
      ext.p,
      ext.len,
      nowMs,
      inp.p,
      inp.len,
      outPtr,
      outCap,
    )
    if (ext.p !== 0) exp.blood_free(ext.p, ext.len)
  } else {
    rc = exp.dave_decrypt_frame(
      sessionPtr,
      meta.ssrc >>> 0,
      meta.seq & 0xffff,
      meta.timestamp >>> 0,
      meta.payloadType,
      meta.marker ? 1 : 0,
      meta.turnId >>> 0,
      meta.vad,
      meta.addressee >>> 0,
      nowMs,
      inp.p,
      inp.len,
      outPtr,
      outCap,
    )
  }
  const plain = rc > 0 ? new Uint8Array(exp.memory.buffer, outPtr, rc).slice() : new Uint8Array(0)
  exp.blood_free(inp.p, inp.len)
  exp.blood_free(outPtr, outCap)
  return { rc, plain }
}

function wasmInspect(wire: Uint8Array) {
  const inp = allocCopy(wire)
  const metaSize = exp.dave_meta_size()
  const metaPtr = exp.blood_alloc(metaSize, 8) >>> 0
  const rc = exp.dave_inspect_frame(inp.p, inp.len, metaPtr)
  const view = new DataView(exp.memory.buffer, metaPtr, metaSize)
  const res = {
    rc,
    epoch: view.getUint32(0, true),
    encryptedBodyLen: view.getUint32(4, true),
    magic: view.getUint16(8, true),
    opusToc: view.getUint8(10),
    isDtx: view.getUint8(11) !== 0,
    unencryptedLen: view.getUint8(12),
    protocolVersion: view.getUint8(13),
  }
  exp.blood_free(inp.p, inp.len)
  exp.blood_free(metaPtr, metaSize)
  return res
}

const OPUS_APPLICATION_VOIP = 2048
const encHandle = nativeLib.symbols.bwf_opus_encoder_create(SAMPLE_RATE, 1, OPUS_APPLICATION_VOIP)
const decHandle = nativeLib.symbols.bwf_opus_decoder_create(SAMPLE_RATE, 1)
assert(encHandle !== 0n && decHandle !== 0n, "libopus init failed")
nativeLib.symbols.bwf_opus_encoder_set_bitrate(encHandle, 48000)

function encodeRealOpus(tick: number, freqHz: number): Uint8Array {
  const pcm = generateTonePcm(tick * FRAME_SAMPLES, freqHz, 16000)
  const out = new Uint8Array(1275)
  const n = nativeLib.symbols.bwf_opus_encoder_encode(encHandle, ptr(pcm), FRAME_SAMPLES, ptr(out), out.length)
  assert(n > 2, `libopus encode failed: ${n}`)
  return out.slice(0, n)
}

function decodeRealOpus(opus: Uint8Array): Int16Array {
  const pcm = new Int16Array(FRAME_SAMPLES)
  const n = nativeLib.symbols.bwf_opus_decoder_decode(decHandle, ptr(opus), opus.length, ptr(pcm), FRAME_SAMPLES, 0)
  assert(n === FRAME_SAMPLES, `libopus decode failed: ${n}`)
  return pcm
}

const SSRC_A = 0xa1000001
const SSRC_B = 0xb2000002
const SSRC_UNKNOWN = 0xdeadbeef

const senderAEp1: SenderSlot = {
  epoch: 1,
  ssrc: SSRC_A,
  senderKey: new Uint8Array(32).map((_, i) => (0x11 + i * 7) & 0xff),
  baseNonce: new Uint8Array(12).map((_, i) => (0xa0 + i * 3) & 0xff),
}

const senderBEp1: SenderSlot = {
  epoch: 1,
  ssrc: SSRC_B,
  senderKey: new Uint8Array(32).map((_, i) => (0x29 + i * 11) & 0xff),
  baseNonce: new Uint8Array(12).map((_, i) => (0x15 + i * 9) & 0xff),
}

const senderAEp2: SenderSlot = {
  epoch: 2,
  ssrc: SSRC_A,
  senderKey: new Uint8Array(32).map((_, i) => (0x73 + i * 13) & 0xff),
  baseNonce: new Uint8Array(12).map((_, i) => (0x44 + i * 5) & 0xff),
}

const senderBEp2: SenderSlot = {
  epoch: 2,
  ssrc: SSRC_B,
  senderKey: new Uint8Array(32).map((_, i) => (0x91 + i * 17) & 0xff),
  baseNonce: new Uint8Array(12).map((_, i) => (0x67 + i * 7) & 0xff),
}

const sessionSize = exp.dave_session_size()
const sessionPtr = exp.blood_alloc(sessionSize, 16) >>> 0
exp.dave_session_init(sessionPtr)

console.log(
  "=== DAVE WebAssembly <-> Native libsodium/libopus Interop Verification (v2 AAD + Per-Sender Keys + RFC 5285 Ext) ===",
)
console.log(`wasm.path: ${wasmPath} (raw=${wasmBytes.length} bytes, imports=${wasmImports.length})`)
console.log(
  `wasm.abi: session_size=${sessionSize}, meta_size=${exp.dave_meta_size()}, frame_overhead=${exp.dave_frame_overhead()}`,
)

// 1. Native -> Wasm across epoch 1 -> 2 with per-SSRC sender keys, dual-epoch grace window & RFC 5285 TURN_META ext
wasmInstallSender(sessionPtr, senderAEp1, 0n, GRACE_WINDOW_MS)
wasmInstallSender(sessionPtr, senderBEp1, 0n, GRACE_WINDOW_MS)
assert(exp.dave_current_epoch(sessionPtr) === 1, "expected current epoch 1")

let nativeToWasmOk = 0
let delayedEpoch1Ok = 0
let extNativeToWasmOk = 0
const delayedFrames: Array<{ meta: RtpMeta; frame: Uint8Array; plain: Uint8Array }> = []

for (let i = 0; i < 20; i++) {
  const opus = encodeRealOpus(i, 440)
  const useSenderB = i % 2 === 1
  const useTurnExt = i % 2 === 0
  const turnId = 1000 + i
  const vad = i % 3 === 0 ? 1 : 0
  const addressee = useSenderB ? SSRC_A : 0x9001
  const meta: RtpMeta = {
    ssrc: useSenderB ? SSRC_B : SSRC_A,
    seq: 100 + i,
    timestamp: i * FRAME_SAMPLES,
    payloadType: OPUS_PAYLOAD_TYPE,
    marker: i === 0,
    turnId,
    vad,
    addressee,
    ...(useTurnExt
      ? {
          extProfile: RTP_EXT_ONE_BYTE_PROFILE,
          extData: buildTurnMetaExtData(turnId, vad, addressee),
        }
      : null),
  }
  const slot = i < 10 ? (useSenderB ? senderBEp1 : senderAEp1) : useSenderB ? senderBEp2 : senderAEp2
  const nativeFrame = nativeEncryptFrame(slot, meta, opus)

  if (i === 10) {
    wasmInstallSender(sessionPtr, senderAEp2, 1000n, GRACE_WINDOW_MS)
    wasmInstallSender(sessionPtr, senderBEp2, 1000n, GRACE_WINDOW_MS)
    assert(exp.dave_current_epoch(sessionPtr) === 2, "expected current epoch 2")
  }

  // Delay last two epoch-1 frames until after Wasm rotates to epoch 2
  if (i === 8 || i === 9) {
    delayedFrames.push({ meta, frame: nativeFrame, plain: opus })
    continue
  }

  const wire = nativeFrame.subarray(0, nativeFrame.length - 16)
  const inspected = wasmInspect(wire)
  assert(inspected.rc === 0, "inspect_frame failed")
  assert(inspected.magic === DAVE_MAGIC_MARKER, "0xFAFA magic mismatch")
  assert(inspected.epoch === slot.epoch, "inspected epoch mismatch")
  assert(inspected.opusToc === opus[0], "inspected Opus TOC mismatch")

  const nowMs = i < 10 ? BigInt(i * 20) : BigInt(1000 + (i - 10) * 20)
  const dec = wasmDecryptRaw(sessionPtr, meta, nowMs, nativeFrame)
  assert(dec.rc === opus.length, `native->wasm decrypt len mismatch: ${dec.rc} vs ${opus.length}`)
  assert(bytesEqual(dec.plain, opus), `native->wasm byte mismatch at tick ${i}`)
  nativeToWasmOk++
  if (useTurnExt) extNativeToWasmOk++
}

// Deliver delayed epoch-1 frames inside grace window (nowMs = 1500 <= 3000)
for (const item of delayedFrames) {
  const dec = wasmDecryptRaw(sessionPtr, item.meta, 1500n, item.frame)
  assert(dec.rc === item.plain.length, `grace-window decrypt failed: ${dec.rc}`)
  assert(bytesEqual(dec.plain, item.plain), "grace-window byte mismatch")
  delayedEpoch1Ok++
  nativeToWasmOk++
  if (item.meta.extData) extNativeToWasmOk++
}
console.log(
  `interop.native_to_wasm: ${nativeToWasmOk}/20 frames bit-for-bit identical (rfc5285_turn_ext=${extNativeToWasmOk}/10, grace_window_delayed_ep1=${delayedEpoch1Ok}/2)`,
)

// 2. Wasm -> Native across epoch 1 and epoch 2 (both extensionless & RFC 5285 TURN_META extension)
let wasmToNativeOk = 0
let extWasmToNativeOk = 0
let pcmDecodedOk = 0
const wasmSession2 = exp.blood_alloc(sessionSize, 16) >>> 0
exp.dave_session_init(wasmSession2)
wasmInstallSender(wasmSession2, senderAEp1, 0n, GRACE_WINDOW_MS)
wasmInstallSender(wasmSession2, senderBEp1, 0n, GRACE_WINDOW_MS)

for (let i = 0; i < 20; i++) {
  if (i === 10) {
    wasmInstallSender(wasmSession2, senderAEp2, 1000n, GRACE_WINDOW_MS)
    wasmInstallSender(wasmSession2, senderBEp2, 1000n, GRACE_WINDOW_MS)
  }
  const useSenderB = i % 2 === 1
  const useTurnExt = i % 2 === 0
  const slot = i < 10 ? (useSenderB ? senderBEp1 : senderAEp1) : useSenderB ? senderBEp2 : senderAEp2
  const opus = encodeRealOpus(20 + i, 880)
  const turnId = 2000 + i
  const vad = 1
  const addressee = useSenderB ? 0 : 0x9001
  const meta: RtpMeta = {
    ssrc: useSenderB ? SSRC_B : SSRC_A,
    seq: 500 + i,
    timestamp: (20 + i) * FRAME_SAMPLES,
    payloadType: OPUS_PAYLOAD_TYPE,
    marker: i === 0,
    turnId,
    vad,
    addressee,
    ...(useTurnExt
      ? {
          extProfile: RTP_EXT_ONE_BYTE_PROFILE,
          extData: buildTurnMetaExtData(turnId, vad, addressee),
        }
      : null),
  }
  const wasmFrame = wasmEncrypt(wasmSession2, meta, opus)
  const wire = wasmFrame.subarray(0, wasmFrame.length - 16)

  assert(wasmFrame[0] === opus[0], "wasm encrypt did not preserve Opus TOC")
  assert(wire.at(-2) === 0xfa && wire.at(-1) === 0xfa, "wasm encrypt missing 0xFAFA footer")

  // Cross-check exact ciphertext + tag identity against libsodium native encrypt
  const expectedNative = nativeEncryptFrame(slot, meta, opus)
  assert(bytesEqual(wasmFrame, expectedNative), `wasm vs libsodium ciphertext/tag mismatch at tick ${i}`)

  // Decrypt on native libsodium and decode with libopus
  const nativePlain = nativeDecryptFrame(slot, meta, wasmFrame)
  assert(bytesEqual(nativePlain, opus), `wasm->native byte mismatch at tick ${i}`)
  const decodedPcm = decodeRealOpus(nativePlain)
  assert(decodedPcm.length === FRAME_SAMPLES, "decoded PCM length mismatch")
  wasmToNativeOk++
  if (useTurnExt) extWasmToNativeOk++
  pcmDecodedOk++
}
console.log(
  `interop.wasm_to_native: ${wasmToNativeOk}/20 frames bit-for-bit identical (rfc5285_turn_ext=${extWasmToNativeOk}/10, ciphertext_tag_exact_match=20/20, libopus_pcm_decoded=${pcmDecodedOk}/20)`,
)

// 3. Tamper (ciphertext, TOC, RFC 5285 ext, every AAD v2 context field), local_ssrc enforcement, vad > 255, unknown sender & expired epoch
const sampleOpus = encodeRealOpus(40, 440)
const sampleExt = buildTurnMetaExtData(777, 1, SSRC_B)
const sampleMeta: RtpMeta = {
  ssrc: SSRC_A,
  seq: 900,
  timestamp: 40 * FRAME_SAMPLES,
  payloadType: OPUS_PAYLOAD_TYPE,
  marker: false,
  turnId: 777,
  vad: 1,
  addressee: SSRC_B,
  extProfile: RTP_EXT_ONE_BYTE_PROFILE,
  extData: sampleExt,
}
const validEp2 = nativeEncryptFrame(senderAEp2, sampleMeta, sampleOpus)

// 3a. 1-byte ciphertext tamper
const ctTampered = validEp2.slice()
ctTampered[2] = (ctTampered[2] ?? 0) ^ 0x40
const ctRes = wasmDecryptRaw(sessionPtr, sampleMeta, 1600n, ctTampered)
assert(ctRes.rc === ERR_DECRYPT_FAILED, `expected ERR_DECRYPT_FAILED (-6) on ciphertext tamper, got ${ctRes.rc}`)

// 3b. 1-byte Opus TOC tamper
const tocTampered = validEp2.slice()
tocTampered[0] = (tocTampered[0] ?? 0) ^ 0x01
const tocRes = wasmDecryptRaw(sessionPtr, sampleMeta, 1600n, tocTampered)
assert(tocRes.rc === ERR_DECRYPT_FAILED, `expected ERR_DECRYPT_FAILED (-6) on TOC tamper, got ${tocRes.rc}`)

// 3c. RFC 5285 extension mismatch / 1-byte tamper
const noExtMeta: RtpMeta = { ...sampleMeta, extProfile: undefined, extData: undefined }
const noExtRes = wasmDecryptRaw(sessionPtr, noExtMeta, 1600n, validEp2)
assert(
  noExtRes.rc === ERR_DECRYPT_FAILED,
  `expected ERR_DECRYPT_FAILED (-6) when dropping RTP extension, got ${noExtRes.rc}`,
)

const badExtBytes = sampleExt.slice()
badExtBytes[4] = (badExtBytes[4] ?? 0) ^ 0x01
const badExtMeta: RtpMeta = { ...sampleMeta, extData: badExtBytes }
const badExtRes = wasmDecryptRaw(sessionPtr, badExtMeta, 1600n, validEp2)
assert(
  badExtRes.rc === ERR_DECRYPT_FAILED,
  `expected ERR_DECRYPT_FAILED (-6) on RTP extension tamper, got ${badExtRes.rc}`,
)

// 3d. Invalid ext_len (not multiple of 4)
const unalignedExtMeta: RtpMeta = { ...sampleMeta, extData: new Uint8Array([1, 2, 3]) }
const unalignedExtEnc = wasmEncryptRaw(sessionPtr, unalignedExtMeta, sampleOpus)
assert(
  unalignedExtEnc.rc === ERR_INVALID_ARG,
  `expected ERR_INVALID_ARG (-1) for unaligned ext_len, got ${unalignedExtEnc.rc}`,
)

// 3e. 1-bit tamper on each AAD v2 context field: ssrc, turn_id, vad, addressee
const ssrcTamperMeta: RtpMeta = { ...sampleMeta, ssrc: SSRC_B }
const ssrcTamperRes = wasmDecryptRaw(sessionPtr, ssrcTamperMeta, 1600n, validEp2)
assert(
  ssrcTamperRes.rc === ERR_DECRYPT_FAILED,
  `expected ERR_DECRYPT_FAILED (-6) on ssrc tamper, got ${ssrcTamperRes.rc}`,
)

const turnTamperMeta: RtpMeta = { ...sampleMeta, turnId: sampleMeta.turnId ^ 1 }
const turnTamperRes = wasmDecryptRaw(sessionPtr, turnTamperMeta, 1600n, validEp2)
assert(
  turnTamperRes.rc === ERR_DECRYPT_FAILED,
  `expected ERR_DECRYPT_FAILED (-6) on turn_id tamper, got ${turnTamperRes.rc}`,
)

const vadTamperMeta: RtpMeta = { ...sampleMeta, vad: sampleMeta.vad ^ 1 }
const vadTamperRes = wasmDecryptRaw(sessionPtr, vadTamperMeta, 1600n, validEp2)
assert(vadTamperRes.rc === ERR_DECRYPT_FAILED, `expected ERR_DECRYPT_FAILED (-6) on vad tamper, got ${vadTamperRes.rc}`)

const addrTamperMeta: RtpMeta = { ...sampleMeta, addressee: sampleMeta.addressee ^ 1 }
const addrTamperRes = wasmDecryptRaw(sessionPtr, addrTamperMeta, 1600n, validEp2)
assert(
  addrTamperRes.rc === ERR_DECRYPT_FAILED,
  `expected ERR_DECRYPT_FAILED (-6) on addressee tamper, got ${addrTamperRes.rc}`,
)

// 3f. dave_set_local_ssrc rejects peer SSRC encrypt while allowing local SSRC encrypt & peer SSRC decrypt
exp.dave_set_local_ssrc(wasmSession2, SSRC_A)
const peerEncryptMeta: RtpMeta = { ...sampleMeta, ssrc: SSRC_B }
const peerEncryptRes = wasmEncryptRaw(wasmSession2, peerEncryptMeta, sampleOpus)
assert(
  peerEncryptRes.rc === ERR_CONTEXT_MISMATCH,
  `expected ERR_CONTEXT_MISMATCH (-9) when encrypting with peer SSRC, got ${peerEncryptRes.rc}`,
)
const localEncryptRes = wasmEncryptRaw(wasmSession2, sampleMeta, sampleOpus)
assert(localEncryptRes.rc > 0, `expected local SSRC encrypt to succeed, got ${localEncryptRes.rc}`)
const peerFrameFromNative = nativeEncryptFrame(senderBEp2, peerEncryptMeta, sampleOpus)
const peerDecryptRes = wasmDecryptRaw(wasmSession2, peerEncryptMeta, 1600n, peerFrameFromNative)
assert(peerDecryptRes.rc === sampleOpus.length, `expected peer SSRC decrypt to succeed, got ${peerDecryptRes.rc}`)

// 3g. vad > 255 rejected on encrypt & decrypt
const badVadEnc = wasmEncryptRaw(wasmSession2, { ...sampleMeta, vad: 256 }, sampleOpus)
assert(badVadEnc.rc === ERR_INVALID_ARG, `expected ERR_INVALID_ARG (-1) for vad=256 on encrypt, got ${badVadEnc.rc}`)
const badVadDec = wasmDecryptRaw(sessionPtr, { ...sampleMeta, vad: 256 }, 1600n, validEp2)
assert(badVadDec.rc === ERR_INVALID_ARG, `expected ERR_INVALID_ARG (-1) for vad=256 on decrypt, got ${badVadDec.rc}`)

// 3h. Unknown / removed SSRC rejected
const unknownMeta: RtpMeta = { ...sampleMeta, ssrc: SSRC_UNKNOWN }
const unknownRes = wasmDecryptRaw(sessionPtr, unknownMeta, 1600n, validEp2)
assert(
  unknownRes.rc === ERR_SENDER_UNAVAILABLE,
  `expected ERR_SENDER_UNAVAILABLE (-8) for unknown SSRC, got ${unknownRes.rc}`,
)

// 3i. Post-rotation expired grace window epoch-1 frame rejection (nowMs = 3500 > 3000)
const expiredItem = delayedFrames[0]
assert(expiredItem !== undefined, "expected delayed epoch-1 frame")
const expiredRes = wasmDecryptRaw(sessionPtr, expiredItem.meta, 3500n, expiredItem.frame)
assert(
  expiredRes.rc === ERR_EPOCH_UNAVAILABLE,
  `expected ERR_EPOCH_UNAVAILABLE (-4) on expired epoch, got ${expiredRes.rc}`,
)

// 3j. Immediate grace window clear rejection
exp.dave_clear_grace_window(wasmSession2)
const ep1Frame = nativeEncryptFrame(
  senderAEp1,
  { ...sampleMeta, extProfile: undefined, extData: undefined },
  sampleOpus,
)
const clearedRes = wasmDecryptRaw(
  wasmSession2,
  { ...sampleMeta, extProfile: undefined, extData: undefined },
  1200n,
  ep1Frame,
)
assert(
  clearedRes.rc === ERR_EPOCH_UNAVAILABLE,
  `expected ERR_EPOCH_UNAVAILABLE (-4) after clear_grace_window, got ${clearedRes.rc}`,
)

console.log(
  `security.tamper_rejected: ciphertext=true (rc=${ctRes.rc}), toc=true (rc=${tocRes.rc}), drop_ext=true (rc=${noExtRes.rc}), rtp_ext=true (rc=${badExtRes.rc}), ssrc=true (rc=${ssrcTamperRes.rc}), turn_id=true (rc=${turnTamperRes.rc}), vad=true (rc=${vadTamperRes.rc}), addressee=true (rc=${addrTamperRes.rc})`,
)
console.log(
  `security.validation_and_epoch_rejected: local_ssrc_spoof=true (rc=${peerEncryptRes.rc}), vad_gt_255=true (enc=${badVadEnc.rc}, dec=${badVadDec.rc}), bad_ext_len=true (rc=${unalignedExtEnc.rc}), unknown_ssrc=true (rc=${unknownRes.rc}), expired_grace_ep1=true (rc=${expiredRes.rc}), cleared_grace_ep1=true (rc=${clearedRes.rc})`,
)

exp.blood_free(sessionPtr, sessionSize)
exp.blood_free(wasmSession2, sessionSize)
nativeLib.symbols.bwf_opus_encoder_destroy(encHandle)
nativeLib.symbols.bwf_opus_decoder_destroy(decHandle)

console.log("RESULT: PASS — Wasm <-> native libsodium/libopus DAVE E2EE interop verified bit-for-bit")
