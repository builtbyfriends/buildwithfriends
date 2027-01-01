#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO_ROOT"

BLOOD="${BLOOD:-$HOME/.blood/bin/blood}"
if [ ! -x "$BLOOD" ]; then
    BLOOD="blood"
fi

echo "==> blood --version"
"$BLOOD" --version

echo "==> blood check services/voice"
"$BLOOD" check services/voice

echo "==> blood lint services/voice"
"$BLOOD" lint services/voice

echo "==> blood build voice_gateway.main -o /tmp/voice-signaling"
"$BLOOD" build voice_gateway.main -o /tmp/voice-signaling

echo "==> live 2,050-bot verification (ulimit -n 4096)"
ulimit -n 4096 || true
bun script/verify-voice/bot-storm.ts /tmp/voice-signaling

echo "ALL services/voice CHECKS & LIVE VERIFICATION PASSED"
