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

echo "==> blood test --guard"
"$BLOOD" test . --guard

echo "ALL packages/braid CHECKS PASSED"
