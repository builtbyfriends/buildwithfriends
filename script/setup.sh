#!/usr/bin/env bash
# Cross-platform (macOS + Linux) idempotent machine & sandbox setup for Build with Friends.
# Brings a fresh machine or checkout up to date with pinned Blood, Bun, Blood CLI tools,
# native deps (Linux), `bwf` CLI, and a warm Blood workspace store, then runs `script/validate.sh`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
OS="$(uname -s)"
ARCH="$(uname -m)"

# Read pinned versions directly from workspace.blood and package.json (zero hardcoded drift).
BLOOD_VERSION="$(awk -F'"' '/toolchain:/{print $2; exit}' "$ROOT/workspace.blood")"
BUN_VERSION="$(awk -F'@' '/"packageManager"/{gsub(/[^0-9.]/, "", $2); print $2; exit}' "$ROOT/package.json")"
BLOOD_VERSION="${BLOOD_VERSION:-0.0.28}"
BUN_VERSION="${BUN_VERSION:-1.5.0}"

export PATH="$HOME/.local/bin:$HOME/.blood/bin:$HOME/.bun/bin:$PATH"

echo "==> BWF setup ($OS/$ARCH) — Blood v${BLOOD_VERSION}, Bun v${BUN_VERSION}"

# 1. Blood toolchain (pinned to workspace.blood)
find_blood() {
  if [ -n "${BLOOD:-}" ] && [ -x "$BLOOD" ]; then echo "$BLOOD"; return 0; fi
  if [ -x "$HOME/.blood/bin/blood" ]; then echo "$HOME/.blood/bin/blood"; return 0; fi
  if command -v blood >/dev/null 2>&1; then command -v blood; return 0; fi
  return 1
}

BLOOD_BIN="$(find_blood || true)"
if [ -z "$BLOOD_BIN" ]; then
  echo "==> Installing Blood v${BLOOD_VERSION}"
  if [ "$OS" = "Darwin" ]; then
    BLOOD_OS="macos"
  elif [ "$OS" = "Linux" ]; then
    BLOOD_OS="linux"
  else
    echo "error: unsupported OS: $OS" >&2
    exit 1
  fi
  if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    BLOOD_ARCH="arm64"
  else
    BLOOD_ARCH="x86_64"
  fi
  BLOOD_TAR="blood-${BLOOD_VERSION}-${BLOOD_OS}-${BLOOD_ARCH}.tar.gz"
  BLOOD_DIR="$HOME/.blood/$BLOOD_VERSION"
  TMP_BLOOD="$(mktemp -d)"
  trap 'rm -rf "$TMP_BLOOD"' EXIT
  curl -fsSL "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/${BLOOD_TAR}" -o "$TMP_BLOOD/$BLOOD_TAR"
  mkdir -p "$BLOOD_DIR" "$HOME/.blood/bin"
  tar -xzf "$TMP_BLOOD/$BLOOD_TAR" -C "$BLOOD_DIR"
  ln -sfn "$BLOOD_DIR/blood" "$HOME/.blood/bin/blood"
  [ -x "$BLOOD_DIR/blood-dev" ] && ln -sfn "$BLOOD_DIR/blood-dev" "$HOME/.blood/bin/blood-dev"
  rm -rf "$TMP_BLOOD"
  trap - EXIT
  BLOOD_BIN="$HOME/.blood/bin/blood"
else
  if ! "$BLOOD_BIN" --version 2>/dev/null | grep -q "$BLOOD_VERSION"; then
    echo "==> Switching Blood toolchain to v${BLOOD_VERSION}"
    "$BLOOD_BIN" toolchain install "$BLOOD_VERSION" >/dev/null 2>&1 || true
    "$BLOOD_BIN" toolchain default "$BLOOD_VERSION"
  fi
fi

# 2. Blood CLI tool suite (optional best-effort if blood-tools is installed)
if command -v blood-tools >/dev/null 2>&1 && ! command -v bgrep >/dev/null 2>&1; then
  echo "==> Activating Blood CLI tool suite (blood-tools)"
  blood-tools install >/dev/null 2>&1 || true
fi

# 3. Bun (installed to ~/.bun; never edits ~/.zshrc or ~/.profile)
if ! command -v bun >/dev/null 2>&1; then
  echo "==> Installing Bun v${BUN_VERSION} into ~/.bun"
  BUN_INSTALL="$HOME/.bun" bash -c "curl -fsSL https://bun.sh/install | bash -s 'bun-v${BUN_VERSION}'"
  export PATH="$HOME/.bun/bin:$PATH"
fi

# 4. Linux native dependencies (headless UI, Vulkan/wgpu-native, voice FFI, clang-19 wrapper)
if [ "$OS" = "Linux" ]; then
  if command -v apt-get >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
    MISSING_PKGS=()
    command -v ffmpeg >/dev/null 2>&1 || MISSING_PKGS+=(ffmpeg)
    command -v clang-19 >/dev/null 2>&1 || MISSING_PKGS+=(clang-19)
    for pkg in \
      ca-certificates curl openssl libsecret-tools libnotify-bin \
      libopus-dev libsodium-dev libpulse-dev mesa-vulkan-drivers \
      libwayland-dev libxcb1-dev libxcb-randr0-dev libxkbcommon-dev \
      libfreetype-dev libharfbuzz-dev libfontconfig-dev libdbus-1-dev; do
      dpkg -s "$pkg" >/dev/null 2>&1 || MISSING_PKGS+=("$pkg")
    done
    if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
      echo "==> Installing Linux native packages (${#MISSING_PKGS[@]})"
      DEBIAN_FRONTEND=noninteractive sudo apt-get update -qq
      DEBIAN_FRONTEND=noninteractive sudo apt-get install -y -qq "${MISSING_PKGS[@]}"
    fi
  fi

  WGPU_VERSION="v29.0.1.1"
  if [ ! -f /usr/local/lib/libwgpu_native.so ] && command -v sudo >/dev/null 2>&1; then
    echo "==> Installing wgpu-native ${WGPU_VERSION}"
    WGPU_ZIP="wgpu-linux-x86_64-release.zip"
    if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
      WGPU_ZIP="wgpu-linux-aarch64-release.zip"
    fi
    TMP_WGPU="$(mktemp -d)"
    curl -fsSL "https://github.com/gfx-rs/wgpu-native/releases/download/${WGPU_VERSION}/${WGPU_ZIP}" -o "$TMP_WGPU/$WGPU_ZIP"
    unzip -qo "$TMP_WGPU/$WGPU_ZIP" -d "$TMP_WGPU/out"
    sudo mkdir -p /usr/local/include/webgpu /usr/local/lib
    sudo cp -r "$TMP_WGPU/out/include/webgpu/"* /usr/local/include/webgpu/
    sudo cp "$TMP_WGPU/out/lib/libwgpu_native."* /usr/local/lib/
    sudo ldconfig
    rm -rf "$TMP_WGPU"
  fi

  if [ ! -x /usr/local/bin/blood-ui-cc ] && command -v clang-19 >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
    echo "==> Installing /usr/local/bin/blood-ui-cc"
    sudo tee /usr/local/bin/blood-ui-cc >/dev/null << 'EOF'
#!/usr/bin/env bash
args=()
for a in "$@"; do
  if [ "$a" = "-fno-gnu-inline-asm" ]; then
    args+=("-fgnu-inline-asm")
  else
    args+=("$a")
  fi
done
exec clang-19 "${args[@]}"
EOF
    sudo chmod +x /usr/local/bin/blood-ui-cc
  fi
fi

# 5. Workspace JS dependencies
cd "$ROOT"
if [ ! -d "$ROOT/node_modules" ] || [ "$ROOT/bun.lock" -nt "$ROOT/node_modules" ]; then
  echo "==> Installing workspace JS dependencies (bun install --frozen-lockfile)"
  bun install --frozen-lockfile
fi

# 6. Build & install `bwf` CLI from source
echo "==> Installing bwf CLI"
BLOOD="$BLOOD_BIN" sh "$ROOT/packages/cli/tools/install.sh" --from-source

# 7. Warm Blood workspace store
echo "==> Warming Blood workspace store (blood load .)"
"$BLOOD_BIN" load .

# 8. Fast validation pass
echo ""
exec sh "$ROOT/script/validate.sh"
