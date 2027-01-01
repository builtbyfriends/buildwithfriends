#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WASM_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT="${1:-/tmp/dave.wasm}"

BLOOD="${BLOOD:-$HOME/.blood/bin/blood}"
if [ ! -x "$BLOOD" ]; then
    BLOOD="blood"
fi

if [ -z "${BLOOD_WASM_LD:-}" ]; then
    if command -v wasm-ld >/dev/null 2>&1; then
        export BLOOD_WASM_LD="$(command -v wasm-ld)"
    else
        RUST_WASM_LD="$(find /opt/rustup "$HOME/.rustup" -name wasm-ld 2>/dev/null | head -n 1 || true)"
        if [ -n "$RUST_WASM_LD" ]; then
            export BLOOD_WASM_LD="$RUST_WASM_LD"
        fi
    fi
fi

cd "$WASM_DIR"
"$BLOOD" check .
"$BLOOD" lint .
"$BLOOD" build voice.wasm --target wasm32-unknown-unknown --emit cdylib --opt s -o "$OUT"

RAW_BYTES="$(wc -c < "$OUT" | tr -d ' ')"
GZIP_BYTES="$(gzip -c "$OUT" | wc -c | tr -d ' ')"
echo "wasm.artifact: $OUT (raw=${RAW_BYTES} bytes, gzip=${GZIP_BYTES} bytes)"
