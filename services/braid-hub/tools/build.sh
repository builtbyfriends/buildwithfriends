#!/bin/bash
# Builds the pages into web/dist. It takes a folder to put them in instead.
set -euo pipefail
cd "$(dirname "$0")/../../.."
if [ -z "${BLOOD_WASM_LD:-}" ] && ! command -v wasm-ld >/dev/null 2>&1; then
  for candidate in \
    /opt/homebrew/opt/lld/bin/wasm-ld \
    /usr/local/opt/lld/bin/wasm-ld \
    /opt/homebrew/opt/llvm/bin/wasm-ld \
    /usr/local/opt/llvm/bin/wasm-ld \
    /usr/bin/wasm-ld-*; do
    if [ -x "$candidate" ]; then
      export BLOOD_WASM_LD="$candidate"
      break
    fi
  done
fi
hub=services/braid-hub
out=${1:-$hub/web/dist}
mkdir -p "$out"
blood build braid_hub.app.bw_call -o "$out/hub.wasm" --emit cdylib --target wasm32-unknown-unknown --opt z
cp "$hub/web/hub.css" "$hub/web/chevron.svg" "$hub/web/link.svg" "$hub/web/blood-boot.min.js" "$hub/web/blood-net.min.js" "$hub/web/blood-tap.min.js" "$out/"
for font in Inter-Regular Inter-Medium Inter-SemiBold Inter-Figures JetBrainsMono-Plain; do cp "packages/seven/fonts/$font.ttf" "$out/"; done
