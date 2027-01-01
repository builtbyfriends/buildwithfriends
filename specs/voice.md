# Voice Stack — Living Architecture Outline

> **Living outline:** This document describes the active engineering outline for Build with Friends' voice stack (`packages/voice`, `packages/voice/client`, `packages/voice/wasm`, `services/voice`, `services/chat`, and the voice surfaces in `packages/desktop`). Update it freely whenever implementation, benchmarks, or live verification reveal a better design.

## Goals & Target Properties

Build with Friends runs multiplayer voice rooms alongside collaborative agent sessions and live hosted apps with a self-contained, multiplayer-first voice plane:

| Dimension               | Target                                                                                                                                          | Approach                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Reliability**         | 100% session recovery on gateway restart; <250 ms UDP rebind on SFU failure; 0 dual-state drift                                                 | `TenantSocialDO` SQLite sole epoch-fenced authority (`409` reconciliation) + per-tenant lazy hydration; structured concurrency scopes per session; automatic `SFU_MIGRATE`; stall-triggered `DirectUdp -> TurnUdp443 -> TurnTls443` fallback |
| **Low latency**         | <2 ms p99 SFU forward latency; <50 ms LAN glass-to-glass; <20 ms speculative barge-in pause/duck (`150–400 ms` confirm/resume); <400 ms AI TTFA | Edge-ready `<=1200 B` PMTU-clamped UDP + 48 kHz / 20 ms Opus (`DRED` + in-band FEC); `hostNetwork: true` SFU workers; lock-free SHM SPSC/SPMC drop-oldest ring (`sfu` -> `ai_bridge`)                                                        |
| **Turn-Taking & Audio** | Zero uninvited AI hijacking; A2DP stereo headset fidelity; clear human vs AI separation                                                         | 3-rate turn controller (`ten-vad` + `smart-turn` v3.2 INT8 ONNX + `MuVAP`); Silent Inner Thoughts, Raised Hand, Push-to-Address; CoreAudio HAL Tuple split + `sonora_ffi` 10 ms AEC3/NS/AGC2 + per-SSRC binaural panning                     |
| **Scalability**         | 1,000+ active streams per SFU node; 2,000+ concurrent signaling sessions per gateway                                                            | Sharded gateways with Manifold-style per-node batch fan-out, partial mesh discovery, priority load shedding, origin -> edge relay SFU cascading                                                                                              |
| **Privacy & AI**        | End-to-end encrypted audio with per-sender keys and visible AI trust boundaries                                                                 | Hardened `dave.blood` MLS (TreeKEM binary ratchet tree, per-leaf `SenderKeySlot`s, timeout-bounded transitions, strict Welcome roster validation, SFrame AAD v2 `{ssrc, turn_id, vad, addressee}`); native + zero-import Wasm interop        |

## System Topology & Ownership Boundaries

```text
  Desktop UI (packages/desktop)              Web Client (Browser WebRTC)
        │              │                                 │
        │ daemon IPC   │ WSS (/t/:tenantID/social/ws)    │ WSS + WebRTC
        ▼              ▼                                 │ (Encoded Transform +
  Voice Client Engine (packages/voice/client)            │  dave.blood Wasm)
  • CoreAudio HAL Tuple + sonora_ffi (10ms AEC3/NS/AGC2) │
  • Opus 1.6 DRED/FARGAN + Per-SSRC Binaural Panning     │
  • <=1200 B PMTU + DirectUdp -> TurnUdp443 -> TurnTls443│
        │                                                │
        │ HTTPS (/api/voice/token)   UDP / TURN (:443)   │
        ▼                                  │             │
  services/api                    │             │
  • OpenAuth + Tenant RBAC                 │             │
  • Mints HS256 room JWT                   ▼             │
        │                       Edge SNI Mux (:443)      │
        │                       • HAProxy TCP SNI (:443) │
        │                       • eturnal/coturn TURN    │
        ▼                                  │             │
  services/chat (TenantSocialDO)  │             │
  • Sole epoch-fenced SQLite authority     │             │
  • social_voice_{room,member,counters}    │             │
  • /internal/voice/* + WS broadcasts      │             │
        ▲                                  │             │
        │ HTTP (/internal/voice/*)         │             │
        ▼                                  ▼             │
  services/voice (Signaling Gateway) ◄─────┴─────────────┘
  • Verifies edge-gateway HS256 JWT (tenantID:channelID)
  • Per-tenant lazy hydration + 409 epoch reconciliation
  • Manifold batch fan-out & 3-tier priority shedding
        │ control / signaling
        ▼
  services/voice (Edge UDP SFU + Colocated 3-Rate AI Bridge)
  • hostNetwork: true zero-transcode SSRC router (<=1200 B PMTU, DTX, Top-N, NACK, TWCC)
  • Lock-free SHM drop-oldest ring (c/shm_ring.c, 1024 x 1280 B slots) -> ai_bridge
  • 3-rate turn controller (ten-vad + smart-turn v3.2 ONNX + MuVAP) + turn_epoch ToolCallLedger
```

### Cross-Module Ownership Contract

1. **`services/api` + `packages/core`:** Owns authentication, tenant RBAC, and short-lived HS256 JWT minting at `/api/voice/token` (`VOICE_URL` + `VOICE_SIGNING_SECRET`, claims: `iss: "bwf-edge-gateway"`, `aud: "bwf-voice"`, `room: "${tenantID}:${channelID}"`, `tenantID`, `channelID`, `sub`, `role`, `iat`, `nbf`, `exp`). Blocks external `/t/:tenantID/social/internal/*` traffic.
2. **`services/chat` (`TenantSocialDO`) + `packages/core/src/social/engine.ts`:** Sole epoch-fenced SQLite authority for voice room membership, SSRCs, resume tokens, floor state, DAVE epoch, SFU assignment, raised-hand state, and `pushToAddress` flags (`social_voice_room`, `social_voice_member`, `social_voice_counters`). Exposes `/internal/voice/*` authenticated via `x-bwf-voice-secret` + `x-bwf-tenant-id` and broadcasts `Channel.SocialEvent` updates (`voice.roster`, `voice.floor`, `voice.ai_thought`, `voice.ai_hand`, `voice.push_to_address`) over tenant WebSockets.
3. **`packages/voice` (`caps: []`):** Owns wire codecs (`src/proto.blood`), typed effect interfaces (`src/effects.blood`), hardened pure-Blood DAVE MLS/TreeKEM + SFrame AAD v2 (`src/dave.blood`), and the deterministic virtual-clock network & turn-taking simulator (`src/sim.blood`). Contains zero host I/O, C FFI, or UI code.
4. **`packages/voice/client` (`caps: [.Net, .Clock, .Stdio]`):** Owns the headless client audio engine (`src/client.blood`), CoreAudio HAL Tuple wrapper (`c/audio_macos.c`, `src/audio_hal.blood`), pure-Rust 10 ms AEC3/NS/AGC2 (`rust/sonora_ffi/`), `libopus` 1.6 DRED/FARGAN + `libsodium` FFI (`c/voice_ffi_shim.c`, `src/ffi.blood`), `NativeDaveCrypto` (`src/dave_native.blood`), and stall-triggered TURN fallback (`src/turn_client.blood`).
5. **`packages/voice/wasm` (`caps: []`):** Compiles `voice.dave` + pure RFC 8439 ChaCha20-Poly1305 (`src/chacha20_poly1305.blood`) to a zero-import `wasm32-unknown-unknown` `cdylib` (`src/dave_wasm.blood`) with a fixed-capacity `@repr(C)` 32-sender inline table and SFrame AAD v2 exports.
6. **`packages/desktop` (Two-Process UI Boundary):** Remains the UI half of the two-process desktop architecture (`packages/desktop/AGENTS.md`). Renders voice channel rosters, floor state pills, Silent Inner Thoughts, Raised Hand + Invite/Dismiss actions, and Push-to-Address (`Opt+Space` / `Cmd+Shift+A`), sending control commands over `TenantSocialDO` WS (`src/sync.blood`) and local client IPC (`src/daemon_ipc.blood`) without linking `packages/voice/client`'s C/Rust audio FFI.
7. **`services/voice`:** Owns the native Blood signaling gateway (`src/gateway.blood`, `src/token.blood`, `src/fanout.blood`, `src/transport.blood`, `src/social_client.blood`, `src/main.blood`), edge UDP SFU (`src/sfu.blood`, `src/sfu_main.blood`), TURN codecs/fallback (`src/turn.blood`), lock-free SHM ring (`c/shm_ring.c`, `src/shm_ring.blood`), and colocated 3-rate AI voice bridge (`c/ai_bridge_ffi.c`, `src/ai_bridge.blood`, `src/ai_bridge_main.blood`).

## Protocol & Typed Effects Contract (`packages/voice`)

### Signaling & Media Wire Planes (`packages/voice/src/proto.blood`)

- **PMTU Hard Limit:** `MAX_UDP_DATAGRAM_BYTES = 1200u64`. `encode_srtp_envelope` fails with `ProtoError.BufferTooLarge` if any encoded UDP datagram exceeds `1200` bytes.
- **Control plane (`SIGNAL_PROTOCOL_VERSION = 1`):** Schema-derived (`@derive(std.Json)`) `SignalFrame` messages over RFC 6455 WebSocket or line-delimited JSON TCP across 17 `SignalOpcode`s:
  - Session & routing: `Identify`, `Ready` (includes `roster_epoch` and optional `turn_url`), `Heartbeat`, `HeartbeatAck`, `Speaking`, `SfuMigrate`.
  - AI & turn-taking: `AiJoin`, `AiInterrupt`, `AiSpeculativeBargeIn` (`BargeInPhase`: `PauseDuck | Confirm | Resume`), `AiInnerThought`, `AiRaiseHand`, `PushToAddress`, `FloorStateUpdate` (`FloorState`: `Idle | HumanSpeaking | AiListening | AiThinking | AiSpeaking | SpeculativeDuck`).
  - DAVE MLS: `DaveKeyPackage`, `DaveWelcome` (includes `transition_timeout_ms`, `roster_epoch`), `DaveCommit` (includes `transition_timeout_ms`, `roster_epoch`), `DaveEpochReady`.
- **Media plane & RTP header extensions:** Binary zero-copy codecs for RFC 5389 STUN, RFC 3550 RTP, RFC 4585 RTCP NACK, TWCC feedback, SRTP/AEAD envelopes, `DaveFrameContext { ssrc, turn_id, vad, addressee }`, and RFC 5285 1-byte RTP header extensions (`RTP_EXT_ONE_BYTE_PROFILE = 0xBEDE`):
  - `RTP_EXT_ID_AUDIO_LEVEL = 1` (RFC 6464 dBov)
  - `RTP_EXT_ID_TURN_META = 2` (9-byte `{turn_id_u32_be, vad_u8, addressee_u32_be}` padded to 12 bytes, readable by SFU/AI bridge without decryption keys and bound into DAVE SFrame AAD v2).

### Typed Effects (`packages/voice/src/effects.blood`)

All nondeterministic I/O is abstracted behind Blood `shareable service` interfaces:

- `Clock` — monotonic timestamps, timers, and timeout races.
- `UdpNet` — datagram send/receive with `MAX_UDP_DATAGRAM_BYTES` (`1200 B`) enforcement (`VoiceNetError.PacketTooLarge`) and NAT rebinding.
- `AudioSource` / `AudioSink` — 48 kHz / 20 ms PCM capture and playout.
- `Crypto` — SRTP/AEAD frame protection, token verification, and MLS epochs.
- `AiProvider` — streaming bidirectional audio/event session producing `AiEvent`s (`AudioChunk`, `SpeakingChanged`, `Transcript`, `Cancelled`, `SpeculativeBargeIn`, `InnerThought`, `RaiseHand`, `ToolCall { turn_epoch, call_id, status: ToolCallStatus }`).

## Single-Authority Control Plane (`services/chat` + `services/voice`)

### `TenantSocialDO` SQLite Authority (`packages/core/src/social/engine.ts`, `services/chat`)

- **Authoritative SQLite tables (`snake_case`):**
  - `social_voice_room`: `channel_id`, monotonic `epoch`, `floor_state`, `floor_holder_user_id`, `floor_holder_ssrc`, `ai_raised_hand`, `ai_raised_topic`, `dave_epoch`, `sfu_id`, `sfu_endpoint`, `migration_id`, `updated_at`.
  - `social_voice_member`: `(channel_id, user_id)`, `name`, `avatar_url`, `role`, `ssrc`, `is_ai`, `model`, `resume_token`, `home_node_id`, `joined_epoch`, `push_to_address`, `muted`, `deafened`, `connected`, `last_seen_at`.
  - `social_voice_counters`: monotonic `next_ssrc` (`>= 10000`) and `next_migration_id` surviving restarts without SSRC/migration collisions.
- **Epoch-fenced mutations & `409 Conflict`:** Every membership or floor mutation atomically increments `social_voice_room.epoch`. Requests passing `expectedEpoch` fail with HTTP `409 Conflict` and `{ conflict: true, currentEpoch, room }` when `expectedEpoch !== currentEpoch`.
- **Internal Worker & DO Endpoints (`/internal/voice/*`):** Authenticated at `services/chat/src/index.ts` via constant-time `x-bwf-voice-secret` verification and `x-bwf-tenant-id` routing (external clients remain blocked by `services/api`):
  - `GET /internal/voice/rooms` — active `VoiceRoomSnapshot`s for that tenant.
  - `GET /internal/voice/rooms/:channelID` — authoritative room snapshot for per-tenant lazy hydration.
  - `POST /internal/voice/rooms/:channelID/{join,resume,leave,floor,ai-event}` — epoch-fenced join/resume/leave, floor/DAVE/SFU/PTA/invite transitions, and AI `thought` / `raise_hand` / `speculative_barge_in` / `interrupt` ingestion broadcasting `Channel.SocialEvent`s to all connected tenant WebSockets.

### Signaling Gateway (`services/voice/src/gateway.blood`, `social_client.blood`, `fanout.blood`)

- **No dual-state `--state-file`:** Local checkpoint files (`--state-file`, `/admin/snapshot`) are removed. `gateway.blood` connects to `TenantSocialDO` via `social_client.blood` (`--social-url`, `--social-secret`).
- **Per-tenant lazy hydration:** On the first `Identify` (join or resume) for an unhydrated `(tenant_id, channel_id)`, the gateway lazily fetches `GET /internal/voice/rooms/:channelID` (scoped by `x-bwf-tenant-id`) instead of dumping cross-tenant state at boot. Join/resume/leave/floor/DAVE/SFU transitions reconcile `409 Conflict` responses against the authoritative snapshot (`social_conflicts_reconciled`).
- **Manifold batch fan-out & 3-tier priority shedding (`src/fanout.blood`):**
  - `Critical`: `SfuMigrate`, `Heartbeat`, `HeartbeatAck`, `AiInterrupt`, `AiSpeculativeBargeIn`, `PushToAddress`, `FloorStateUpdate`, `Ready`, `DaveCommit`, `DaveWelcome`, `DaveEpochReady`.
  - `Normal`: `Identify`, `AiJoin`, `AiRaiseHand`, `AiInnerThought`, `DaveKeyPackage`.
  - `Low`: `Speaking`.

## Edge UDP SFU, PMTU Clamping & `:443` TURN Fallback (`services/voice`)

- **Zero-transcode `hostNetwork: true` SFU (`src/sfu.blood`, `deploy/sfu-daemonset.yaml`):** Pre-allocated 1,024-slot packet pool (`PACKET_POOL_SLOTS = 1024`), RFC 5389 STUN + NAT rebinding, Opus DTX silence skipping, Top-N speaker cap (`--top-n`), 32-slot per-SSRC RTCP NACK ring, RTCP TWCC feedback, and Origin -> Edge relay cascading (`--relay-target`).
- **PMTU `<= 1200 B` enforcement:** Incoming UDP packets exceeding `MAX_UDP_DATAGRAM_BYTES` (`1200 B`) are dropped (`pmtu_oversize_dropped`) and outbound datagrams are clamped across client (`MAX_CLIENT_MEDIA_DATAGRAM_BYTES = 1192`, reserving 8 bytes of `1200 - 8` headroom for TURN `ChannelData` + STUN/UDP framing), SFU, AI bridge, and TURN.
- **Self-hosted `:443` SNI-muxed TURN & stall-triggered fallback (`src/turn.blood`, `deploy/`):**
  - Production manifests in `services/voice/deploy/` configure HAProxy TCP SNI multiplexing on `:443` (`sni-mux-haproxy.cfg`: `turn.bwf.chat` -> `eturnal`/`coturn` TLS backend `:3479`, other SNIs -> voice signaling gateway `:7880`) alongside direct TURN/UDP on `:443` (`eturnal.yml`, `coturn.conf`) and a `hostNetwork: true` Kubernetes `DaemonSet` (`sfu-daemonset.yaml`).
  - `TurnFallbackController` (`services/voice/src/turn.blood`) and `TurnFallbackState` (`packages/voice/client/src/turn_client.blood`) attempt `DirectUdp` first, transitioning on STUN timeout (`stun_timeout_ms = 1000`) or inbound media stall (`stall_fallback_ms = 1500`) to `TurnUdp` (`TurnUdp443`) and then `TurnTls` (`TurnTls443`) using RFC 5766/8656 `Allocate` / `CreatePermission` / `ChannelBind` / `Send` & `Data` indications.

## Lock-Free SHM Ring & 3-Rate AI Turn Controller (`services/voice`)

### Lock-Free SHM SPSC/SPMC Drop-Oldest Ring (`c/shm_ring.c`, `src/shm_ring.blood`)

- **Shared-memory layout (`--shm-path`, `--shm-mode file|posix`):** 320-byte cache-aligned `ShmRingHeader` (`magic = 0x42574652`, `version = 1`, `capacity = 1024`, `slot_size = 1280`, separated `write_idx`, `read_idx`, `dropped_oldest`, `total_pushed`) followed by `1024` 1,280-byte `ShmSlot`s (`seq_stamp` seqlock + RTP metadata + `<=1200 B` payload).
- **Non-blocking drop-oldest isolation:** `sfu.blood` advances `read_idx` and increments `dropped_oldest` when full without ever blocking or waiting on `ai_bridge`. `ai_bridge.blood` reads via seqlock (`seq_stamp` odd=writing, even=ready) and skips torn/overwritten slots cleanly. Under complete AI consumer stalls, human-to-human SFU UDP forward latency p99 stays `< 2.0 ms`.

### 3-Rate Turn Controller (`c/ai_bridge_ffi.c`, `src/ai_bridge.blood`)

1. **Per-SSRC Audio Decode & Resampling:** `bwf_turn_opus_decode_16k` decodes per-SSRC Opus to 48 kHz PCM and applies a 23-tap anti-aliased 3:1 decimator to 16 kHz PCM, maintaining a rolling 8-second (`128,000`-sample) 16 kHz ring per SSRC.
2. **Rate 1 (`TEN-framework/ten-vad`):** `bwf_ten_vad_step` calls `ten_vad.h` (`libten_vad`) on 16 kHz 10 ms/16 ms frames for fast speech onset/offset probabilities (`last_vad_prob_permille`).
3. **Rate 2 (`pipecat-ai/smart-turn` v3.2 INT8 ONNX):** `bwf_smart_turn_eval` computes Whisper's exact 80-bin Slaney log-mel spectrogram (`[1, 80, 800]` float32 `input_features`, 400-sample periodic Hann window, 160-sample hop, `(max(log10, max - 8) + 4) / 4` normalization) and executes `smart-turn-v3.2-cpu.onnx` via ONNX Runtime C API (`OrtRun`).
4. **Rate 3 (`MuVAP` `arXiv:2606.16731` Role-Relative Prosody Scorer):** `bwf_muvap_score` combines `smart-turn` boundary probability with speaker role, autocorrelation F0 slope (`bwf_turn_get_f0_slope`), overlap ratio, and pause duration to score turn takeover vs backchannel.
5. **Two-Phase Speculative Barge-In:**
   - **Phase 1 (`<20 ms` `PauseDuck`):** When `ten-vad` detects human speech onset over `Speaking`/`Thinking`, `AiBridgeCore` enters `TurnState.SpeculativeDuck`, pauses outbound RTP playout without flushing `outbound_queue` or cancelling the backend, and emits `AiSpeculativeBargeIn(PauseDuck)`.
   - **Phase 2 (`150–400 ms` `Confirm` or `Resume`, default `220 ms`):** If sustained speech or `smart-turn` + `MuVAP` confirms floor takeover, increments `turn_epoch`, flushes `outbound_queue`, aborts pending tool calls, emits `AiSpeculativeBargeIn(Confirm)` + `AiInterrupt` + `Speaking(false)`, and cancels the upstream backend. If speech ends as a brief backchannel, resumes `outbound_queue` from the paused cursor and emits `AiSpeculativeBargeIn(Resume)` with `0` cancelled tool calls.
6. **`turn_epoch`-Fenced `ToolCallLedger`:** Tool calls bind to `(turn_epoch, turn_id)`. Barge-in `Confirm` aborts all `Pending` calls from older epochs and rejects late `tool_result` arrivals (`stale_tool_commits_rejected`).
7. **Silent Inner Thoughts, Raised Hand & Push-to-Address:** Unaddressed multi-human chatter runs through Rates 1–3 locally while forwarding `0` audio frames and emitting `0` AI speech turns, publishing only silent `AiInnerThought` and `AiRaiseHand` events to `gateway_fd` and `TenantSocialDO` (`/internal/voice/rooms/:channelID/ai-event`). `PushToAddress`, `InviteAI`, and `DismissAI` flow bidirectionally between `packages/desktop`, `TenantSocialDO`, `gateway.blood`, and `ai_bridge.blood`.

## Native Desktop Audio Pipeline (`packages/voice/client`)

- **CoreAudio HAL Tuple Pattern (`c/audio_macos.c`, `src/audio_hal.blood`):** Separates macOS capture and render `AudioUnit`s over lock-free 16,384-sample SPSC rings (`480`-sample / 10 ms cadence @ 48 kHz). Keeps AirPods/Bluetooth on **48 kHz A2DP** stereo output while selecting built-in or USB microphones when default input is Bluetooth/BluetoothLE to prevent HFP/SCO 16 kHz mono downgrades. Also exposes `open_virtual` for deterministic headless verification.
- **`sonora_ffi` 10 ms AEC3 / NS / AGC2 (`rust/sonora_ffi/src/lib.rs`):** Pure-Rust `dignifiedquire/sonora` static library (`libsonora_ffi.a`) processing 10 ms (`480`-sample) render reference (`bwf_sonora_process_render`) and capture (`bwf_sonora_process_capture`) frames with high-pass filter, AEC3 echo cancellation, High-level noise suppression, and adaptive digital AGC2.
- **Opus 1.6 DRED / FARGAN (`c/voice_ffi_shim.c`, `src/client.blood`):** Enables `OPUS_SET_DRED_DURATION` (`default 20` x 10 ms = 200 ms, dynamically capped so encrypted client media datagrams stay `<= MAX_CLIENT_MEDIA_DATAGRAM_BYTES = 1192`, leaving `8 B` headroom below `1200 B` for TURN `ChannelData` wrapping). On burst packet loss, `SpeakerStream` checks future buffered packets up to `DRED_MAX_RECOVERY_LOOKAHEAD = 10` frames using `opus_dred_parse` -> `opus_dred_process` -> `opus_decoder_dred_decode` before falling back to in-band FEC or `opus_decode` PLC.
- **Client-Side Per-SSRC Binaural Panning (`src/client.blood`):** `VoiceClient.playout_tick_stereo` renders interleaved 48 kHz stereo PCM using per-SSRC `is_ai` and `azimuth_deg` metadata (`0.0°` centered for humans, `+45.0°` peripheral azimuth for AI SSRCs) with ILD gain weighting and contralateral ITD delay lines (`BINAURAL_ITD_RING_LEN = 64`).

## Hardened `dave.blood` E2EE & WebRTC Interop (`packages/voice`, `packages/voice/wasm`)

- **TreeKEM Left-Balanced Binary Ratchet Tree (`packages/voice/src/dave.blood`):** `commit_add`, `commit_remove`, and `commit_update` compute direct-path X25519 keys, update `parent_hash` and `tree_hash`, blank removed leaves, and encrypt `PathSecretBox`es strictly to copath resolution nodes (`O(log N)`). `DaveWelcome` includes `tree` and `tree_hash` so joiners verify parent/tree hashes and participate in subsequent TreeKEM commits.
- **Per-Leaf Sender Keys:** Every active member derives a unique `SenderKeySlot { leaf_index, ssrc, epoch, sender_key, base_nonce, expires_at_ms }` via `HKDF-Expand(epoch_secret, "bwf-dave-sender-key" || ...)`. Senders encrypt solely with `local_sender_slot`; receivers resolve `(epoch, rtp_header.ssrc)` in the current or grace-window epoch.
- **Timeout-Bounded MLS Transitions & Strict Welcome Roster Validation:** `PendingTransition` enforces `MAX_TRANSITION_WINDOW_MS = 5000` (`begin_transition`, `ack_transition`, `expire_transitions` -> `DaveError.TransitionTimedOut`). `DaveGroup.from_welcome(..., expected_group_id, expected_roster_ids)` rejects mismatched group IDs, zero epochs, duplicate leaf/ID/SSRC/key entries, AI members missing `model`, invalid committer/recipient indices, tampered `roster_hash` or `tree_hash`, invalid Ed25519 signatures, or unauthorized members (`DaveError.UnauthorizedWelcomeRoster`).
- **SFrame AAD v2 `{ssrc, turn_id, vad, addressee}`:** `build_dave_frame_aad` verifies `ctx.ssrc == rtp_header.ssrc` and authenticates `"bwf-sframe-aad-v2" || rtp_header || ssrc || turn_id || vad || addressee || opus_toc || footer`. Any 1-bit tamper on payload, TOC, or context fails decryption.
- **Zero-Import Wasm Interop (`packages/voice/wasm/src/dave_wasm.blood`):** Exposes an `@repr(C)` zero-heap-allocation `DaveSession` (`WASM_MAX_SENDERS = 32` `WasmSenderSlot`s for current + grace-window epochs, `dave_session_size() == 3112`), `dave_set_local_ssrc`, `dave_install_sender_key`, and AAD v2 `dave_encrypt_frame` / `dave_decrypt_frame` plus RFC 5285 RTP header extension variants `dave_encrypt_frame_ext` / `dave_decrypt_frame_ext` with `WebAssembly.Module.imports(mod).length === 0`.

## Pre-Alpha Blood Guardrails (`v0.0.28`)

1. **Edge TLS termination:** Public TLS/WSS termination is handled at the edge proxy / load balancer (and HAProxy SNI mux for `:443` TURN/TLS vs gateway), not by Blood's built-in pre-alpha TLS stack.
2. **Sandboxed FFI boundaries:** `packages/voice` and `packages/voice/wasm` stay `caps: []` / `test_caps: []`; native audio/crypto/ML FFI stays strictly isolated in `packages/voice/client` (`libopus`, `libsodium`, `sonora_ffi`, CoreAudio) and `services/voice` (`shm_ring.c`, `ai_bridge_ffi.c`, `libopus`, `onnxruntime`, `ten_vad`).
3. **Core token issuance:** `services/api` mints room-scoped HS256 JWTs at `/api/voice/token` using `VOICE_URL` and `VOICE_SIGNING_SECRET`.

## Headless Verification Commands

Consistent with [docs/agent-process.md](../docs/agent-process.md), every layer is verified against compiled binaries and deterministic multi-seed runs:

1. **Protocol, DAVE TreeKEM/AAD v2 & DST (`packages/voice`):**
   - `packages/voice/tools/check.sh` (`blood check .`, `blood lint .`, `blood test . --guard`, `--seed 42`, `--seeds 0:16`) covering 50-bot simulation + `run_turn_dst` (`MultiHumanOverlap`, `BackchannelResume`, `MidToolCancel`).
2. **Native client audio pipeline & DAVE loopback (`packages/voice/client`):**
   - `packages/voice/client/tools/check.sh` (builds `sonora_ffi` + static `libopus` 1.6.1 with `OPUS_DRED=ON`, checks/lints, runs `/tmp/voice-client-verify` and `/tmp/voice-dave-verify`).
3. **Wasm <-> Native DAVE interop (`packages/voice/wasm`):**
   - `packages/voice/wasm/tools/build.sh /tmp/dave.wasm`
   - `cc -O2 -shared -fPIC packages/voice/client/c/voice_ffi_shim.c -I/opt/homebrew/include -L/opt/homebrew/lib -lopus -lsodium -o /tmp/libvoice_native_shim.so`
   - `bun packages/voice/wasm/tools/verify_interop.ts /tmp/dave.wasm /tmp/libvoice_native_shim.so`
4. **Voice services (`services/voice` + `services/chat`):**
   - `services/voice/tools/fetch-models.sh`
   - `services/voice/tools/check.sh` (builds `voice_gateway.main` + runs `script/verify-voice/bot-storm.ts` backed by SQLite `TenantSocialDO`)
   - `cd services/chat && bun test`
   - `bun script/verify-voice/social-authority.ts /tmp/voice-gateway`
   - `bun services/voice/tools/verify-sfu.ts /tmp/voice-sfu`
   - `bun services/voice/tools/verify-turn-sfu.ts /tmp/voice-sfu`
   - `bun services/voice/tools/verify-ai-bridge.ts /tmp/voice-sfu /tmp/voice-ai-bridge`
5. **Desktop UI (`packages/desktop`):**
   - `cd packages/desktop && blood check desktop && blood lint desktop && blood build desktop.main -o app` + `./app --headless-render` visual inspection of voice rooms, Inner Thoughts, Raised Hand + Invite/Dismiss, and Push-to-Address.
6. **TypeScript lint & typecheck:**
   - `bun run check` and `bun run lint:effect-simplifications`.
