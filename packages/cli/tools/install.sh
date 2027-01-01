#!/bin/sh
# Install the `bwf` CLI on macOS or Linux (sandboxes, containers, CI, or developer machines).
#
# Usage:
#   sh packages/cli/tools/install.sh                  # local checkout -> builds with Blood; otherwise downloads release
#   curl -fsSL https://raw.githubusercontent.com/builtbyfriends/buildwithfriends/main/packages/cli/tools/install.sh | sh
#
# Environment overrides:
#   BWF_INSTALL_DIR       Target directory (default: ~/.local/bin)
#   BWF_CLI_VERSION       Release version tag without leading "cli-v" (default: latest)
#   BWF_CLI_REPO          GitHub repo (default: builtbyfriends/buildwithfriends)
#   BWF_CLI_DOWNLOAD_BASE Optional base URL override (e.g. R2 mirror)
#   BWF_FROM_SOURCE=1     Force building from local checkout with Blood
set -eu

REPO="${BWF_CLI_REPO:-builtbyfriends/buildwithfriends}"
VERSION="${BWF_CLI_VERSION:-latest}"
FROM_SOURCE="${BWF_FROM_SOURCE:-0}"

for arg in "$@"; do
  case "$arg" in
    --from-source) FROM_SOURCE=1 ;;
    -h|--help)
      echo "Usage: install.sh [--from-source]"
      exit 0
      ;;
  esac
done

detect_os() {
  case "$(uname -s)" in
    Darwin) echo "darwin" ;;
    Linux) echo "linux" ;;
    *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    x86_64|amd64) echo "x86_64" ;;
    *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac
}

resolve_install_dir() {
  if [ -n "${BWF_INSTALL_DIR:-}" ]; then
    echo "$BWF_INSTALL_DIR"
    return
  fi
  echo "${HOME}/.local/bin"
}

find_blood() {
  if [ -n "${BLOOD:-}" ] && [ -x "$BLOOD" ]; then
    echo "$BLOOD"
    return 0
  fi
  if [ -x "${HOME}/.blood/bin/blood" ]; then
    echo "${HOME}/.blood/bin/blood"
    return 0
  fi
  if command -v blood >/dev/null 2>&1; then
    command -v blood
    return 0
  fi
  return 1
}

INSTALL_DIR="$(resolve_install_dir)"
mkdir -p "$INSTALL_DIR"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# Prefer local source build when invoked from a BWF checkout with Blood installed.
SCRIPT_DIR=""
if [ -f "${0:-}" ]; then
  SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname "$0")" && pwd)"
fi
REPO_ROOT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../../../workspace.blood" ] && [ -f "$SCRIPT_DIR/../package.blood" ]; then
  REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../../.." && pwd)"
elif [ -f "./workspace.blood" ] && [ -f "./packages/cli/package.blood" ]; then
  REPO_ROOT="$(pwd)"
fi

if [ -n "$REPO_ROOT" ] && BLOOD_BIN="$(find_blood)"; then
  echo "==> Building bwf from source ($REPO_ROOT) using $BLOOD_BIN"
  (cd "$REPO_ROOT" && "$BLOOD_BIN" build cli.main -o "$TMP_DIR/bwf")
elif [ "$FROM_SOURCE" = "1" ]; then
  echo "error: --from-source requested, but either no BWF checkout or no Blood toolchain was found." >&2
  exit 1
else
  OS="$(detect_os)"
  ARCH="$(detect_arch)"
  ARCHIVE="bwf-${OS}-${ARCH}.tar.gz"
  if [ -n "${BWF_CLI_DOWNLOAD_BASE:-}" ]; then
    URL="${BWF_CLI_DOWNLOAD_BASE}/${ARCHIVE}"
  elif [ "$VERSION" = "latest" ]; then
    URL="https://github.com/${REPO}/releases/latest/download/${ARCHIVE}"
  else
    URL="https://github.com/${REPO}/releases/download/cli-v${VERSION}/${ARCHIVE}"
  fi
  echo "==> Downloading ${URL}"
  curl -fsSL "$URL" -o "$TMP_DIR/$ARCHIVE"
  tar -xzf "$TMP_DIR/$ARCHIVE" -C "$TMP_DIR"
fi

chmod +x "$TMP_DIR/bwf"
mv "$TMP_DIR/bwf" "$INSTALL_DIR/bwf"
cat > "$TMP_DIR/braid" <<'EOF'
#!/bin/sh
exec "$(CDPATH='' cd -- "$(dirname "$0")" && pwd)/bwf" braid "$@"
EOF
chmod +x "$TMP_DIR/braid"
mv "$TMP_DIR/braid" "$INSTALL_DIR/braid"

echo "==> Installed $("${INSTALL_DIR}/bwf" --version) to ${INSTALL_DIR}/bwf"
echo "==> Installed $("${INSTALL_DIR}/braid" --version) to ${INSTALL_DIR}/braid"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *) echo "Note: add ${INSTALL_DIR} to your PATH to run \`bwf\` directly." ;;
esac
