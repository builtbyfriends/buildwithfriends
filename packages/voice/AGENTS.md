# Build with Friends Voice (`packages/voice`)

Shared [Blood](https://github.com/anomalyco/blood) voice protocol, DAVE/MLS state machine, deterministic simulator, native desktop client, and WebAssembly DAVE module (see [`specs/voice.md`](../../specs/voice.md) and [`README.md`](README.md)).

## Capability boundaries

- **`packages/voice` (`caps: []`, `test_caps: []`):** Keep pure wire codecs, TreeKEM DAVE/MLS, and the deterministic virtual-clock simulator free of host I/O and C FFI.
- **`packages/voice/client` (`caps: [.Net, .Clock, .Stdio]`):** Houses CoreAudio HAL, `sonora_ffi` (AEC3/NS/AGC2), `libopus` 1.6 DRED, and `libsodium` FFI shims. Never leak FFI back into root `packages/voice`.
- **`packages/voice/wasm` (`caps: []`):** Zero-import `wasm32-unknown-unknown` `cdylib` with fixed-capacity `@repr(C)` `DaveSession` and zero heap allocations in the frame hot path.

## Wire & security invariants

- Enforce `MAX_UDP_DATAGRAM_BYTES = 1200` PMTU clamping (`MAX_CLIENT_MEDIA_DATAGRAM_BYTES = 1192` in `client` for 8-byte TURN `ChannelData` headroom).
- Keep SFrame AAD v2 (`{ssrc, turn_id, vad, addressee}`) bit-for-bit identical between native `libsodium` and `packages/voice/wasm`.

## Checks

Run the pure protocol, TreeKEM, and deterministic simulator suite:

```sh
packages/voice/tools/check.sh
```

When touching `client/` or `wasm/`, also run `packages/voice/client/tools/check.sh` and the Wasm ↔ native interop verifier documented in [`README.md`](README.md).
