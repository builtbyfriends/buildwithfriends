#!/bin/bash
# Fetches prebuilt static sherpa-onnx C API + ONNX Runtime libraries into target/sherpa-onnx.
# Does nothing when the pinned version is already present.
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="2.0.4"
OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
    Darwin)
        ARCHIVE="sherpa-onnx-v${VERSION}-osx-universal2-static-no-tts-lib.tar.bz2"
        ;;
    Linux)
        if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
            ARCHIVE="sherpa-onnx-v${VERSION}-linux-aarch64-static-no-tts-lib.tar.bz2"
        else
            ARCHIVE="sherpa-onnx-v${VERSION}-linux-x64-static-no-tts-lib.tar.bz2"
        fi
        ;;
    *)
        echo "Unsupported OS: $OS" >&2
        exit 1
        ;;
esac

OUT="$PWD/target/sherpa-onnx"
STAMP="$OUT/sherpa-onnx-${VERSION}-${OS}-${ARCH}.done"
if [ -f "$STAMP" ]; then
    exit 0
fi

mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/v${VERSION}/${ARCHIVE}"
echo "Downloading ${URL}..." >&2
curl -fsSL "$URL" -o "$TMP/$ARCHIVE"
tar xjf "$TMP/$ARCHIVE" -C "$TMP"

SRC_DIR="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
rm -rf "$OUT/include" "$OUT/lib"
mkdir -p "$OUT/include/sherpa-onnx/c-api"
cp -R "$SRC_DIR/lib" "$OUT/lib"
if [ -d "$SRC_DIR/include" ]; then
    cp -R "$SRC_DIR/include/." "$OUT/include/"
else
    curl -fsSL "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v${VERSION}/sherpa-onnx/c-api/c-api.h" \
        -o "$OUT/include/sherpa-onnx/c-api/c-api.h"
fi
curl -fsSL "https://raw.githubusercontent.com/microsoft/onnxruntime/v1.17.1/include/onnxruntime/core/session/onnxruntime_c_api.h" \
    -o "$OUT/include/onnxruntime_c_api.h"
touch "$STAMP"
