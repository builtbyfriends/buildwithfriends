#!/bin/sh
# Super-fast (<1s) environment & repo readiness check for agents and developers.
# Works on macOS and Linux even before `bwf` is installed. Exit 0 = ready, 1 = fix needed.
set -eu

ROOT="$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd -P)"
OS="$(uname -s)"
export PATH="$HOME/.local/bin:$HOME/.blood/bin:$HOME/.bun/bin:$PATH"

FAIL=0
WARN=0

ok()   { printf '  [ok]   %s\n' "$1"; }
warn() { printf '  [warn] %s\n' "$1"; WARN=$((WARN + 1)); }
fail() { printf '  [FAIL] %s\n' "$1"; FAIL=$((FAIL + 1)); }

echo "BWF fast validate ($OS)"

# 1. Blood toolchain pin
PIN_BLOOD="$(awk -F'"' '/toolchain:/{print $2; exit}' "$ROOT/workspace.blood")"
if command -v blood >/dev/null 2>&1; then
  CUR_BLOOD="$(blood --version 2>/dev/null || true)"
  case "$CUR_BLOOD" in
    *"$PIN_BLOOD"*) ok "blood $PIN_BLOOD ($(command -v blood))" ;;
    *) fail "blood mismatch: got '$CUR_BLOOD', expected '$PIN_BLOOD' (run: blood toolchain default $PIN_BLOOD)" ;;
  esac
else
  fail "blood not on PATH (run: sh script/setup.sh)"
fi

# 2. Bun & node_modules
if command -v bun >/dev/null 2>&1; then
  BUN_VER="$(bun --version 2>/dev/null || true)"
  if [ -d "$ROOT/node_modules" ]; then
    ok "bun $BUN_VER + node_modules"
  else
    fail "node_modules missing (run: bun install --frozen-lockfile)"
  fi
else
  fail "bun not on PATH (run: sh script/setup.sh)"
fi

# 3. bwf CLI
if command -v bwf >/dev/null 2>&1; then
  ok "$(bwf --version 2>/dev/null || echo bwf) ($(command -v bwf))"
else
  fail "bwf not on PATH (run: sh packages/cli/tools/install.sh)"
fi

# 4. Blood CLI tool suite (advisory)
FOUND_BTOOLS=""
MISSING_BTOOLS=""
for t in bgrep bfd bjq btoml blood-sd bdiff; do
  if command -v "$t" >/dev/null 2>&1; then
    FOUND_BTOOLS="${FOUND_BTOOLS} ${t}"
  else
    MISSING_BTOOLS="${MISSING_BTOOLS} ${t}"
  fi
done
if [ -z "$MISSING_BTOOLS" ]; then
  ok "blood-tools:${FOUND_BTOOLS}"
else
  warn "blood-tools missing:${MISSING_BTOOLS} (optional: install via blood-tools)"
fi

# 5. Repo skills & hygiene invariants
if [ -d "$ROOT/.agents/skills/blood" ] && [ -L "$ROOT/.opencode/skills" ]; then
  ok "skills (.agents/skills canonical, .opencode/skills symlinked)"
else
  fail "skills layout invalid (.agents/skills/blood or .opencode/skills symlink missing)"
fi

if [ -f "$ROOT/blood-lint.json" ]; then
  ok "blood-lint.json present"
else
  fail "blood-lint.json missing"
fi

AGENTS_BYTES="$(wc -c < "$ROOT/AGENTS.md" | tr -d ' ')"
if [ "$AGENTS_BYTES" -le 8192 ]; then
  ok "AGENTS.md ${AGENTS_BYTES}B / 8192B"
else
  fail "AGENTS.md is ${AGENTS_BYTES}B (max 8192B)"
fi

# 6. Platform native toolchain
if [ "$OS" = "Darwin" ]; then
  if command -v xcrun >/dev/null 2>&1; then
    ok "macOS Xcode/Metal toolchain (xcrun)"
  else
    fail "xcrun missing (install Xcode Command Line Tools)"
  fi
elif [ "$OS" = "Linux" ]; then
  if [ -f /usr/local/lib/libwgpu_native.so ] && [ -x /usr/local/bin/blood-ui-cc ]; then
    ok "Linux UI toolchain (wgpu-native + blood-ui-cc)"
  else
    fail "Linux UI deps missing (run: sh script/setup.sh)"
  fi
fi

if [ "$FAIL" -gt 0 ]; then
  echo "validate: FAILED ($FAIL failed, $WARN warnings) — fix with: sh script/setup.sh"
  exit 1
fi
echo "validate: OK ($WARN warnings)"
