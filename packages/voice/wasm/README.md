# DAVE WebAssembly Module (`packages/voice/wasm`)

Thin `wasm32-unknown-unknown` `cdylib` wrapper over [`voice.dave`](../src/dave.blood) (`caps: []`) for browser WebRTC Encoded Transform (`RTCEncodedAudioFrame`) integration.

## Design

- **Zero capabilities & zero Wasm imports:** `caps: []` with pure RFC 8439 IETF ChaCha20-Poly1305 AEAD in [`src/chacha20_poly1305.blood`](src/chacha20_poly1305.blood), so the compiled `.wasm` instantiates directly in Chromium, Firefox, Safari, Bun, and Node.js with `WebAssembly.instantiate(bytes, {})`.
- **Linear-memory C-ABI exports** in [`src/dave_wasm.blood`](src/dave_wasm.blood):
  - `dave_session_size() -> u32`, `dave_meta_size() -> u32`, `dave_frame_overhead() -> u32`
  - `dave_session_init(mut s: DaveSession)`
  - `dave_install_epoch_key(mut s: DaveSession, epoch, media_key, base_nonce, now_ms, grace_window_ms) -> i32` (dual-epoch receive grace window)
  - `dave_clear_grace_window(mut s: DaveSession)` and `dave_current_epoch(s: DaveSession) -> u32`
  - `dave_encrypt_frame(...) -> i32` — codec-aware Opus encryption (`1B Opus TOC || ciphertext || 10B 0xFAFA DAVE footer || 16B AEAD tag`)
  - `dave_decrypt_frame(...) -> i32` — dual-epoch grace-window key resolution + AEAD verification + plaintext Opus reconstruction
  - `dave_inspect_frame(wire_in, mut out_meta: DaveFrameMeta) -> i32` — zero-key SFU metadata inspection

## Build & Verify

```sh
packages/voice/wasm/tools/build.sh /tmp/dave.wasm
```

Verify live bidirectional Wasm <-> native `libsodium`/`libopus` interoperability:

```sh
cc -O2 -shared -fPIC packages/voice/client/c/voice_ffi_shim.c -lopus -lsodium -o /tmp/libvoice_native_shim.so
bun packages/voice/wasm/tools/verify_interop.ts /tmp/dave.wasm /tmp/libvoice_native_shim.so
```
