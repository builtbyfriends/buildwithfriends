#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."

BLOOD="${BLOOD:-$HOME/.blood/bin/blood}"
if [ ! -x "$BLOOD" ]; then
    BLOOD="blood"
fi

echo "==> voice libraries"
tools/build-libs.sh

echo "==> blood --version"
"$BLOOD" --version

echo "==> blood check ."
"$BLOOD" check .

echo "==> blood lint (packages/voice/client)"
"$BLOOD" lint src/ffi.blood src/audio_hal.blood src/turn_client.blood src/dave_native.blood src/client.blood src/verify.blood

echo "==> build & run verify.blood (/tmp/voice-client-verify)"
"$BLOOD" build voice.client.verify.main -o /tmp/voice-client-verify
/tmp/voice-client-verify

echo "==> build & run dave_native.blood (/tmp/voice-dave-verify)"
"$BLOOD" build voice.client.dave_native.main -o /tmp/voice-dave-verify
/tmp/voice-dave-verify

echo "ALL packages/voice/client CHECKS PASSED"
