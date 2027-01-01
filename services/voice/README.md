# `services/voice` — Voice Signaling Gateway, SFU & 3-Rate AI Bridge

Signaling gateway, `hostNetwork` edge UDP SFU, `:443` TURN fallback codecs, lock-free SHM ring IPC, and 3-rate colocated AI voice bridge for Build with Friends' multiplayer voice stack (see [`specs/voice.md`](../../specs/voice.md)).

## Signaling Gateway (`src/gateway.blood`, `src/social_client.blood`, `src/fanout.blood`, `src/token.blood`, `src/transport.blood`, `src/main.blood`)

- **`src/token.blood`**: Verifies HS256 JWT tokens minted by `services/api` (`/api/voice/token`, signed with `VOICE_SIGNING_SECRET`) — validating HMAC-SHA256 signature, `alg == "HS256"`, `iss == "bwf-edge-gateway"`, `aud == "bwf-voice"`, `room == "${tenantID}:${channelID}"`, tenant/channel match, and `nbf`/`exp` bounds.
- **`src/social_client.blood` & `TenantSocialDO` Single Authority**: `TenantSocialDO` (`services/chat`) is the sole epoch-fenced SQLite authority (`social_voice_room`, `social_voice_member`, `social_voice_counters`) for membership, SSRCs, resume tokens, floor state, DAVE epoch, raised-hand state, and `pushToAddress`. Local `--state-file` checkpoints are eliminated. `gateway.blood` performs per-tenant lazy hydration (`GET /internal/voice/rooms/:channelID` via `x-bwf-tenant-id` + `x-bwf-voice-secret`) and reconciles `409 Conflict` epoch mismatches (`social_conflicts_reconciled`).
- **`src/fanout.blood`**: Manifold-style per-node batch fan-out (`plan_batch_fanout`), bounded-degree partial mesh (`PartialMesh`), and three-tier priority load shedding (`PriorityQueue`: `Critical` > `Normal` > `Low`) across all 17 `SignalOpcode`s (`Critical`: `SfuMigrate`, `Heartbeat`, `HeartbeatAck`, `AiInterrupt`, `AiSpeculativeBargeIn`, `PushToAddress`, `FloorStateUpdate`, `Ready`, `DaveCommit`, `DaveWelcome`, `DaveEpochReady`; `Normal`: `Identify`, `AiJoin`, `AiRaiseHand`, `AiInnerThought`, `DaveKeyPackage`; `Low`: `Speaking`).
- **`src/gateway.blood` & `src/transport.blood`**: Structured concurrency scopes (`run_member_session_scope` with `race` heartbeat timeouts, `run_channel_scope`, sharded `std.sys.Poll` reactor `run_gateway_server`), dual-protocol TCP framing (RFC 6455 WebSocket + NDJSON TCP), HTTP observability/control endpoints, and `SFU_MIGRATE` failover orchestration.

### Build & Run Gateway

```bash
cd services/voice
blood check .
blood lint .
blood build voice_gateway.main -o /tmp/voice-signaling

/tmp/voice-signaling \
  --host 127.0.0.1 \
  --port 7880 \
  --secret dev-voice-secret \
  --social-url http://127.0.0.1:8787 \
  --social-secret dev-social-secret \
  --turn-url turn:turn.bwf.chat:443 \
  --heartbeat-ms 5000 \
  --timeout-ms 15000
```

### On a public address

With a `--host` outside `127.*`, the gateway serves only signaling and `/health`, and won't start without:

- `BWF_VOICE_TOKEN_SECRET`: the same value as `VOICE_SIGNING_SECRET` on `services/api`
- `BWF_VOICE_SFUS` (or `--sfus`): the SFUs clients can reach, best first, such as `sfu-1=203.0.113.7:50000,sfu-2=203.0.113.8:50000`

The SFU needs the same `BWF_VOICE_TOKEN_SECRET` and won't start publicly without it. With a secret it admits only the signed name the gateway sends as `ice_ufrag`, which clients repeat as the STUN `USERNAME` every few seconds. A peer that stays silent for 30 seconds is dropped. Its admin port is always on `127.0.0.1`.

### On Fly.io

[`Dockerfile`](Dockerfile) holds the voice servers, and [`start.sh`](start.sh) runs them together: if one ends, the machine restarts and running calls join again by themselves. [`fly.toml`](fly.toml) describes one shared 256 MB machine, about $2.20 a month, and the IPv4 address that UDP needs is $2 a month. Traffic out is $0.02 per GB.

Run these from the repository root. The secret goes straight into both services and is never shown:

```sh
fly apps create bwf-voice
fly ips allocate-v4 --app bwf-voice
fly certs add voice.bwf.chat --app bwf-voice
secret="$(openssl rand -hex 32)"
printf 'BWF_VOICE_TOKEN_SECRET=%s\n' "$secret" | fly secrets import --stage --app bwf-voice
fly deploy . --config services/voice/fly.toml --dockerfile services/voice/Dockerfile --ha=false
```

`voice.bwf.chat` needs an `A` record with that IPv4 address, without Cloudflare's proxy, which doesn't carry UDP. Then set `VOICE_SIGNING_SECRET` on `services/api` to the same `$secret`. Its `VOICE_URL` is in `cloudflare.config.ts`.

### Gateway HTTP Control & Observability Endpoints

Except for `/health`, these have no sign-in and answer only when `--host` is a `127.*` address.

- `GET /health` — liveness check (`{"ok":true,"node_id":"..."}`)
- `GET /metrics` — live JSON metrics (`active_connections`, `active_rooms`, `tokens_verified`, `tokens_rejected`, `resumes_succeeded`, `sfu_migrate_frames_sent`, `batches_dispatched`, `serializations_saved`, `frames_shed_low`, `critical_frames_preserved`, `rooms_cleaned_up`, `sessions_cleaned_up`, `social_sync_requests`, `social_conflicts_reconciled`, `lazy_hydrations`)
- `POST /admin/sfu-fail?sfu=sfu-primary-1` — marks the SFU unhealthy, reassigns affected rooms to a healthy backup SFU, syncs epoch-fenced floor/SFU state with `TenantSocialDO`, and broadcasts `Critical` `SfuMigrate` frames
- `POST /admin/shutdown` — initiates clean shutdown

---

## Edge UDP SFU, PMTU Clamping, SHM Ring & `:443` TURN (`src/sfu.blood`, `src/sfu_main.blood`, `src/turn.blood`, `c/shm_ring.c`, `deploy/`)

- **PMTU `<= 1200 B` Clamping (`MAX_UDP_DATAGRAM_BYTES = 1200`):** Incoming RTP datagrams exceeding `1200 B` are dropped (`pmtu_oversize_dropped`) and outgoing datagrams are clamped across SFU, AI bridge, and TURN codecs.
- **Lock-Free SHM Drop-Oldest Ring (`c/shm_ring.c`, `src/shm_ring.blood`):** When `--shm-path` (`BWF_VOICE_SHM_PATH`) is configured (`--shm-mode file|posix`), `sfu.blood` writes incoming audio payloads (`<= 1200 B`) into a 1,024-slot (`1280 B`/slot) lock-free SPSC/SPMC ring buffer using seqlock stamps (`seq_stamp`) and drop-oldest advance when full so AI consumer stalls never block human UDP forwarding (`< 2 ms` p99).
- **Zero-Transcode SSRC Routing, DTX, Top-N, NACK/TWCC & Cascading:** RFC 5389 STUN Binding + NAT rebinding, 1,024-slot pre-allocated packet pool, Opus DTX silence skipping, `--top-n` active speaker capping, 32-slot per-SSRC RTCP NACK ring, RTCP TWCC feedback, and `--relay-target` Origin -> Edge relay cascading.
- **`:443` SNI-Muxed TURN & `hostNetwork: true` Deployments (`deploy/`):**
  - `deploy/eturnal.yml` & `deploy/coturn.conf`: self-hosted TURN listening on UDP `:443` directly and TLS `:3479` behind SNI multiplexing.
  - `deploy/sni-mux-haproxy.cfg`: HAProxy TCP `:443` SNI multiplexer routing `turn.bwf.chat` -> TURN/TLS (`:3479`) and fallback SNIs -> signaling gateway (`:7880`).
  - `deploy/sfu-daemonset.yaml`: Kubernetes `DaemonSet` with `hostNetwork: true`, `dnsPolicy: ClusterFirstWithHostNet`, UDP socket buffer sysctls (`4 MiB`), and `/dev/shm/bwf-voice-audio.shm` emptyDir mount.
  - `src/turn.blood`: RFC 5766/8656 TURN codecs + `TurnFallbackController` (`DirectUdp -> TurnUdp -> TurnTls` on STUN timeout or media stall).

### Build, Run & Verify SFU + TURN + Social Authority

```bash
blood build voice_gateway.sfu_main.main -o /tmp/voice-audio

/tmp/voice-audio \
  --host 0.0.0.0 \
  --port 50000 \
  --admin-port 50080 \
  --workers 4 \
  --top-n 4 \
  --dtx-enabled true \
  --shm-path /tmp/bwf-voice-audio.shm \
  --shm-mode file

# Gateway 2,050-bot storm + SQLite TenantSocialDO restart recovery:
services/voice/tools/check.sh

# TenantSocialDO sole epoch-fenced authority, 409 reconciliation & lazy hydration:
bun script/verify-voice/social-authority.ts /tmp/voice-signaling

# Live SFU load (1,024 streams), DTX, NACK/TWCC, Top-N, relay cascade & SIGKILL failover:
bun services/voice/tools/verify-sfu.ts /tmp/voice-audio

# Local TURN + SFU stall-triggered DirectUdp -> TurnUdp -> TurnTls fallback & <=1200 B PMTU:
bun services/voice/tools/verify-turn-sfu.ts /tmp/voice-audio

# Edge container build (from repository root):
docker build -f services/voice/Dockerfile -t bwf-voice .
```

### SFU Admin Endpoints (`--admin-port`)

- `GET /health` — liveness probe (`{"ok":true,"node_id":"...","udp_port":50000}`)
- `GET /metrics` — live JSON metrics (`active_rooms`, `active_peers`, `stun_requests`, `nat_rebinds`, `rtp_packets_forwarded`, `dtx_frames_skipped`, `top_n_suppressed`, `nack_retransmits`, `twcc_feedbacks_sent`, `relay_packets_sent`, `relay_packets_fanned_out`, `pmtu_oversize_dropped`, `shm_enabled`, `shm_total_pushed`, `shm_dropped_oldest`, `hot_loop_heap_allocs`)
- `POST /admin/relay-target?addr=<ip:port>` — adds an edge relay target dynamically
- `POST /admin/shutdown` — initiates clean SFU shutdown

---

## Colocated 3-Rate AI Voice Bridge (`src/ai_bridge.blood`, `src/ai_bridge_main.blood`, `c/ai_bridge_ffi.c`)

SFU-colocated native Blood AI voice bridge participating as a first-class virtual member and running a 3-rate turn controller per SSRC:

- **Model Fetching (`tools/fetch-models.sh`):** Downloads and SHA-256 verifies `TEN-framework/ten-vad` (`ten_vad.h` + `libten_vad.{dylib,so}`) and `pipecat-ai/smart-turn` v3.2 INT8 ONNX (`smart-turn-v3.2-cpu.onnx`) into `services/voice/.models/` (override via `--models-dir` / `BWF_AI_MODELS_DIR`).
- **Lock-Free SHM Consumer + Opus Decode/Resample (`c/shm_ring.c`, `c/ai_bridge_ffi.c`):** Consumes colocated SFU frames via `--shm-path` (with UDP fallback), decodes per-SSRC Opus to 48 kHz, and applies a 23-tap anti-aliased 3:1 decimator into a rolling 8-second (`128,000`-sample) 16 kHz ring.
- **3-Rate Turn Controller (`TurnControllerFfi`):**
  - **Rate 1 (`ten-vad`):** Per-SSRC 16 kHz speech probability (`bwf_ten_vad_step`).
  - **Rate 2 (`smart-turn` v3.2 ONNX):** Computes Whisper's `[1, 80, 800]` float32 Slaney log-mel `input_features` in C and runs `smart-turn-v3.2-cpu.onnx` via ONNX Runtime (`bwf_smart_turn_eval`).
  - **Rate 3 (`MuVAP` `arXiv:2606.16731`):** Role-relative prosody scorer combining `smart-turn` probability, speaker role, autocorrelation F0 slope (`bwf_turn_get_f0_slope`), overlap ratio, and pause duration (`bwf_muvap_score`).
- **Two-Phase Speculative Barge-In & `turn_epoch`-Fenced `ToolCallLedger`:**
  - Speech onset while AI is `Speaking` or `Thinking` triggers `TurnState.SpeculativeDuck` in `< 20 ms`, emitting `AiSpeculativeBargeIn(PauseDuck)` and pausing outbound playout without flushing or cancelling tools.
  - Within `150–400 ms` (`--speculative-window-ms`, default `220 ms`): sustained takeover transitions to `Interrupted` (`Confirm`), increments `turn_epoch`, flushes `outbound_queue`, aborts pending tool calls from older epochs, and rejects late stale `tool_result` arrivals (`stale_tool_commits_rejected`); brief backchannels transition back to `Speaking` (`Resume`) with `0` cancelled tool calls.
- **Silent Inner Thoughts, Raised Hand & Push-to-Address:** Unaddressed human banter runs through Rates 1–3 with `0` uninvited AI speech turns (`ai_frames_forwarded=0`, `ai_rtp_packets_sent=0`), emitting silent `AiInnerThought` and `AiRaiseHand` events to `gateway_fd` (`--gateway-addr`) and `TenantSocialDO` (`--social-url` -> `/internal/voice/rooms/:channelID/ai-event`). `PushToAddress`, `InviteAI`, and `DismissAI` route bidirectionally from gateway signaling and HTTP control endpoints.

### Build, Run & Verify 3-Rate AI Voice Bridge

```bash
services/voice/tools/fetch-models.sh
blood build voice_gateway.sfu_main.main -o /tmp/voice-audio
blood build voice_gateway.ai_bridge_main.main -o /tmp/voice-ai-bridge

/tmp/voice-ai-bridge \
  --host 127.0.0.1 \
  --admin-port 50180 \
  --sfu-addr 127.0.0.1:50000 \
  --gateway-addr 127.0.0.1:7880 \
  --shm-path /tmp/bwf-voice-audio.shm \
  --models-dir services/voice/.models \
  --social-url http://127.0.0.1:8787 \
  --social-secret dev-social-secret \
  --tenant-id default \
  --room default-room \
  --ai-id bwf-ai-1 \
  --ai-ssrc 900001 \
  --model gemini-live-2.5-flash \
  --backend-url ws://127.0.0.1:50190/stream \
  --backend-mode s2s \
  --addressed true \
  --vad-hangover-frames 30 \
  --barge-in-frames 3

# Live end-to-end verification (SFU <-> SHM <-> 3-rate AI bridge <-> gateway <-> TenantSocialDO):
bun services/voice/tools/verify-ai-bridge.ts /tmp/voice-audio /tmp/voice-ai-bridge
```

### AI Bridge Control & Observability Endpoints (`--admin-port`)

- `GET /health` — liveness, STUN, backend, SHM, `vad_model_loaded`, and `smart_turn_model_loaded` readiness probe
- `GET /metrics` — live JSON metrics (`turn_state`, `turn_epoch`, `floor_epoch`, `ai_invited`, `ai_raised_hand`, `shm_packets_popped`, `shm_dropped_oldest`, `cost_gated_frames`, `ai_frames_forwarded`, `outbound_queue_len`, `speculative_barge_in_count`, `speculative_resume_count`, `speculative_confirm_count`, `last_pause_duck_ns`, `last_barge_in_flush_ns`, `last_ttfa_ns`, `inner_thoughts_emitted`, `raise_hand_emitted`, `tool_calls_pending`, `tool_calls_committed`, `tool_calls_aborted`, `stale_tool_commits_rejected`, `pmtu_oversize_dropped`, `last_vad_prob_permille`, `last_smart_turn_permille`, `last_muvap_yield_permille`)
- `GET /events` — emitted `voice.proto.SignalFrame` JSON array (`AiJoin`, `Speaking`, `AiInterrupt`, `AiSpeculativeBargeIn`, `AiInnerThought`, `AiRaiseHand`)
- `GET /speakers` — per-speaker demux & turn-controller telemetry (`SpeakerSnapshot[]`)
- `GET /tools` — `turn_epoch`-fenced `ToolCallEntry[]` ledger snapshot
- `POST /control/address?addressed=true&speaker_ssrc=<ssrc>` — wake/address gate control
- `POST /control/push-to-address?active=true&speaker_ssrc=<ssrc>` — toggle Push-to-Address for a speaker
- `POST /control/invite` / `POST /control/dismiss` — invite or dismiss AI voice participation
- `POST /control/tool-start?call_id=<id>&name=<tool>` / `POST /control/tool-result?call_id=<id>&turn_epoch=<epoch>` — register or commit epoch-fenced tool calls
- `POST /control/end-turn` — explicit end-of-turn trigger (`Listening` -> `Thinking`)
- `POST /control/mute?muted=true|false` — suppress/restore AI TX
- `POST /control/deafen?deafened=true|false` — suppress/restore AI RX
- `POST /admin/shutdown` — cleanly closes backend session and exits
