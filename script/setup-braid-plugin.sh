#!/usr/bin/env bash
# Build and install the BWF Braid MCP App plugin into ~/.gemini/config/plugins/bwf-braid.
# Idempotent: skips rebuild/reinstall when source files match the installed stamp (pass --force to rebuild).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SRC="$ROOT/packages/braid-mcp"
DEST="${BWF_BRAID_PLUGIN_DIR:-$HOME/.gemini/config/plugins/bwf-braid}"
FORCE=0
QUIET=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --quiet) QUIET=1 ;;
    -h|--help)
      echo "Usage: script/setup-braid-plugin.sh [--force] [--quiet]"
      exit 0
      ;;
  esac
done

log() {
  if [ "$QUIET" -eq 0 ]; then
    echo "$@"
  fi
}

if [ ! -d "$SRC" ]; then
  echo "error: plugin source not found at $SRC" >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  if [ -x "$HOME/.bun/bin/bun" ]; then
    export PATH="$HOME/.bun/bin:$PATH"
  else
    log "bwf-braid plugin: bun not found, skipping install."
    exit 0
  fi
fi

# Compute a deterministic content stamp over the plugin source files.
STAMP="$(
  cd "$SRC" &&
    find plugin.json mcp_config.json package.json bin src script -type f -print0 2>/dev/null |
    LC_ALL=C sort -z |
    xargs -0 shasum -a 256 |
    shasum -a 256 |
    awk '{print $1}'
)"

if [ "$FORCE" -eq 0 ] && [ -f "$DEST/.install-stamp" ] && [ -f "$DEST/dist/land-card.html" ] && [ -f "$DEST/dist/server.js" ] && [ "$(cat "$DEST/.install-stamp")" = "$STAMP" ]; then
  log "bwf-braid MCP plugin already up to date ($DEST)"
  exit 0
fi

log "==> Installing bwf-braid MCP App plugin to $DEST"
if [ ! -e "$SRC/node_modules/@modelcontextprotocol/sdk" ] && [ ! -e "$ROOT/node_modules/@modelcontextprotocol/sdk" ]; then
  (
    cd "$ROOT"
    bun install --frozen-lockfile --ignore-scripts --silent
  )
fi

(
  cd "$SRC"
  bun run build >/dev/null
)

rm -rf "$DEST/src" "$DEST/dist" "$DEST/script" "$DEST/node_modules" "$DEST/bun.lock"
mkdir -p "$DEST/bin" "$DEST/dist"
cp "$SRC/plugin.json" "$SRC/mcp_config.json" "$SRC/package.json" "$DEST/"
cp "$SRC/bin/bwf-braid-mcp" "$DEST/bin/bwf-braid-mcp"
chmod +x "$DEST/bin/bwf-braid-mcp"
cp "$SRC/dist/land-card.html" "$SRC/dist/server.js" "$DEST/dist/"

printf '%s\n' "$STAMP" > "$DEST/.install-stamp"
log "==> Installed bwf-braid MCP App plugin ($DEST)"
