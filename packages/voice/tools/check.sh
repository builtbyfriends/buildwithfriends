#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."

BLOOD="${BLOOD:-$HOME/.blood/bin/blood}"
if [ ! -x "$BLOOD" ]; then
    BLOOD="blood"
fi

echo "==> blood --version"
"$BLOOD" --version

echo "==> blood check"
"$BLOOD" check .

echo "==> blood lint"
"$BLOOD" lint .

echo "==> blood test --guard (all round-trip, crypto, and 50-bot sim tests)"
"$BLOOD" test . --guard

echo "==> blood test --guard --seed 42"
"$BLOOD" test . --guard --seed 42

echo "==> blood test --guard --seeds 0:16 (16-seed fuzz + 50-bot sim sweep)"
"$BLOOD" test . --guard --seeds 0:16

echo "ALL packages/voice CHECKS PASSED"
