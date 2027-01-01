# Build with Friends Voice (`packages/voice`)

Shared [Blood](https://github.com/anomalyco/blood) (`v0.0.28`) voice stack library backing the custom SFU media plane (see [`specs/voice.md`](../../specs/voice.md) and [`docs/topology.html`](../../docs/topology.html)).

## Capabilities & Design

`packages/voice` enforces a strict least-privilege capability boundary (`caps: []`, `test_caps: []` in [`package.blood`](package.blood)) — pure wire codecs, typed effect interfaces, a hardened TreeKEM DAVE/MLS state machine, and a deterministic virtual-clock network & turn-taking simulator with zero host I/O or C FFI.

## Modules

Query live symbols and docs with `blood map src --docs` or `blood show --docs <symbol>`:

- [`src/proto.blood`](src/proto.blood) — signaling, STUN/ICE, RTP/RTCP (NACK/TWCC), and SRTP/DAVE wire codecs:
  - Enforces `MAX_UDP_DATAGRAM_BYTES = 1200` PMTU clamping in `encode_srtp_envelope`.
  - Covers 17 `SignalOpcode`s including `AiSpeculativeBargeIn` (`BargeInPhase`: `PauseDuck | Confirm | Resume`), `AiInnerThought`, `AiRaiseHand`, `PushToAddress`, and `FloorStateUpdate` (`FloorState`).
  - Carries `DaveFrameContext { ssrc, turn_id, vad, addressee }` and RFC 5285 1-byte RTP header extensions (`RTP_EXT_ONE_BYTE_PROFILE = 0xBEDE`, `RTP_EXT_ID_AUDIO_LEVEL = 1`, `RTP_EXT_ID_TURN_META = 2`) via `encode_rtp_turn_ext`, `decode_rtp_turn_ext`, and `rtp_header_dave_context`.
- [`src/effects.blood`](src/effects.blood) — typed network, audio, clock, crypto, and AI provider effect interfaces (`UdpNet` enforcing `<= 1200 B` datagrams, `AiEvent` variants for `SpeculativeBargeIn`, `InnerThought`, `RaiseHand`, and `ToolCall { turn_epoch, call_id, status: ToolCallStatus }`).
- [`src/dave.blood`](src/dave.blood) — hardened pure `caps: []` Wasm-compatible DAVE/MLS state machine:
  - Left-balanced binary ratchet tree (`TreeNode`, `PathSecretBox`) with direct-path X25519 key rotation, `parent_hash` / `tree_hash` verification, and `DaveWelcome.tree` propagation.
  - Per-leaf `SenderKeySlot` derivation (`HKDF-Expand` over `epoch_secret` + leaf/SSRC/identity) with dual-epoch receive grace window (`resolve_rx_sender_key`).
  - Timeout-bounded MLS transitions (`PendingTransition`, `MAX_TRANSITION_WINDOW_MS = 5000`, `begin_transition`, `ack_transition`, `expire_transitions`).
  - Strict `DaveGroup.from_welcome(..., expected_group_id, expected_roster_ids)` roster, key-package, tree-hash, and signature validation (`DaveError.UnauthorizedWelcomeRoster`).
  - SFrame AAD v2 (`build_dave_frame_aad`) binding `{ssrc, turn_id, vad, addressee}` alongside the RTP header, unencrypted Opus TOC, and `0xFAFA` DAVE footer.
- [`src/sim.blood`](src/sim.blood) — deterministic virtual-clock simulator (`SplitMix64` PRNG, 50-bot network simulation under loss/jitter/reordering/NAT rebind/SFU migration/DAVE rotation, plus `run_turn_dst` turn-controller scenarios: `MultiHumanOverlap`, `BackchannelResume`, and `MidToolCancel`).
- [`src/proto_tests.blood`](src/proto_tests.blood), [`src/dave_tests.blood`](src/dave_tests.blood), & [`src/sim_tests.blood`](src/sim_tests.blood) — wire round-trip, TreeKEM FS/PCS/AAD v2 tamper rejection, Welcome roster rejection, transition timeout, 50-bot sim, and DST turn-controller tests.

## Native Desktop Audio Client (`packages/voice/client`)

To preserve `packages/voice`'s `caps: []` pure protocol/simulator boundary, the UI-agnostic headless voice client engine and its sandboxed local FFI live in [`client/`](client/package.blood) (`voice.client`, `caps: [.Net, .Clock, .Stdio]`):

- [`client/c/audio_macos.c`](client/c/audio_macos.c) & [`client/src/audio_hal.blood`](client/src/audio_hal.blood) — CoreAudio HAL Tuple pattern over lock-free 10 ms SPSC rings: keeps AirPods/Bluetooth on 48 kHz A2DP stereo output while selecting built-in or USB microphones when default input is Bluetooth/BluetoothLE (plus `open_virtual` for headless CI/loopback verification).
- [`client/rust/sonora_ffi/`](client/rust/sonora_ffi/Cargo.toml) — pure-Rust static library (`dignifiedquire/sonora`) providing 10 ms (`480`-sample @ 48 kHz) AEC3 echo cancellation, High-level noise suppression, and adaptive digital AGC2 (`bwf_sonora_{create,process_render,process_capture,destroy}`).
- [`client/c/voice_ffi_shim.c`](client/c/voice_ffi_shim.c) & [`client/src/ffi.blood`](client/src/ffi.blood) — sandboxed local FFI (`VoiceNativeFfi`) wrapping `libopus` 1.6 (`OPUS_SET_DRED_DURATION`, `opus_dred_{decoder_create,alloc,parse,process}`, `opus_decoder_dred_decode`, DTX, in-band FEC, PLC) and `libsodium` (ChaCha20-Poly1305 AEAD, SHA-256, HKDF-SHA256, X25519, Ed25519, CSPRNG).
- [`client/src/turn_client.blood`](client/src/turn_client.blood) — PMTU clamping (`MAX_UDP_DATAGRAM_BYTES = 1200`, `MAX_CLIENT_MEDIA_DATAGRAM_BYTES = 1192`, reserving `1200 - 8` bytes for TURN `ChannelData` wrapping) and RFC 5766/8656 stall-triggered TURN fallback (`DirectUdp -> TurnUdp443 -> TurnTls443`).
- [`client/src/dave_native.blood`](client/src/dave_native.blood) — `libsodium` implementation of `voice.dave.DaveCrypto` (`NativeDaveCrypto`) plus compiled UDP + TreeKEM + `libopus` + `libsodium` DAVE loopback verifier (`voice.client.dave_native.main`).
- [`client/src/client.blood`](client/src/client.blood) — headless `VoiceClient`: 10 ms `sonora_ffi` capture/render AEC3 -> Opus DTX/FEC/DRED (capped to `MAX_CLIENT_MEDIA_DATAGRAM_BYTES = 1192`, `1200 - 8` TURN `ChannelData` headroom) -> DAVE AAD v2 + `RTP_EXT_ID_TURN_META` -> UDP, and receive jitter buffer -> DRED/FEC/PLC recovery -> per-SSRC client-side binaural ILD/ITD panning (`playout_tick_stereo`, centered humans at `0.0°` vs peripheral AI at `+45.0°`).
- [`client/src/verify.blood`](client/src/verify.blood) — real compiled loopback verifier (`voice.client.verify.main`) exercising CoreAudio virtual HAL, `sonora_ffi` AEC3/NS/AGC2, Opus 1.6 DRED burst-loss recovery, per-SSRC binaural stereo separation, `<= 1200 B` PMTU clamping, and `TurnFallbackState`.

## WebAssembly DAVE Module (`packages/voice/wasm`)

For browser WebRTC Encoded Transform workers, [`wasm/`](wasm/package.blood) (`voice.wasm`, `caps: []`) compiles `voice.dave` with pure RFC 8439 ChaCha20-Poly1305 AEAD in [`wasm/src/chacha20_poly1305.blood`](wasm/src/chacha20_poly1305.blood) to a zero-import `wasm32-unknown-unknown` `cdylib`:

- Fixed-capacity `@repr(C)` `DaveSession` (`WASM_MAX_SENDERS = 32` `WasmSenderSlot`s per active/grace epoch, `dave_session_size() == 3112`) with zero heap allocation in the frame hot path.
- Exports `dave_set_local_ssrc`, `dave_install_sender_key`, `dave_clear_grace_window`, `dave_current_epoch`, `dave_encrypt_frame` / `dave_decrypt_frame` and RFC 5285 RTP header extension variants `dave_encrypt_frame_ext` / `dave_decrypt_frame_ext` (binding SFrame AAD v2 `{ssrc, turn_id, vad, addressee}`), and `dave_inspect_frame`. See [`wasm/README.md`](wasm/README.md).

## Checks

Run the pure protocol, TreeKEM/AAD v2, 50-bot simulation, and DST turn-controller checks:

```sh
packages/voice/tools/check.sh
```

Build `sonora_ffi`, `libopus` 1.6.1 (`OPUS_DRED=ON`) and `libsodium` 1.0.23 with [`client/tools/build-libs.sh`](client/tools/build-libs.sh), check, lint, and run the native client audio + DAVE loopback verifiers:

```sh
packages/voice/client/tools/check.sh
```

Build the zero-import Wasm module and verify bit-for-bit bidirectional Wasm <-> native `libsodium`/`libopus` interop (including SFrame AAD v2 tamper rejection and per-SSRC sender keys):

```sh
packages/voice/wasm/tools/build.sh /tmp/dave.wasm
cc -O2 -shared -fPIC packages/voice/client/c/voice_ffi_shim.c -Ipackages/voice/client/rust/sonora_ffi/target/release/include -Lpackages/voice/client/rust/sonora_ffi/target/release -lopus -lsodium -o /tmp/libvoice_native_shim.so
bun packages/voice/wasm/tools/verify_interop.ts /tmp/dave.wasm /tmp/libvoice_native_shim.so
```
