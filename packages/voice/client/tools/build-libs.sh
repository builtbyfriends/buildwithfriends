#!/bin/bash
# Builds the static libraries the voice client links, with their headers, into rust/sonora_ffi/target/release.
# Does nothing when they are already there. Needs cargo, cmake and a C compiler.
set -euo pipefail

cd "$(dirname "$0")/.."

OPUS=1.6.1
OPUS_SHA256=6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1
SODIUM=1.0.23
SODIUM_SHA256=7a43b97568d3a6b6dbfe1ccef8f13a7a0a04d8ec06499c0353014d5bfe47adf4
# The oldest macOS that programs built by Blood run on.
export MACOSX_DEPLOYMENT_TARGET=15.0

CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
[ -x "$CARGO" ] || CARGO="cargo"
"$CARGO" build --release --locked --manifest-path rust/sonora_ffi/Cargo.toml

OUT="$PWD/rust/sonora_ffi/target/release"
JOBS="$(getconf _NPROCESSORS_ONLN)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fetch() {
    curl -fsSL "$1" -o "$TMP/$2.tar.gz"
    echo "$3  $TMP/$2.tar.gz" | shasum -a 256 -c -
    tar xzf "$TMP/$2.tar.gz" -C "$TMP"
}

# The stamp comes last, so that a build that broke off starts over.
if [ ! -f "$OUT/opus-$OPUS.done" ]; then
    fetch "https://downloads.xiph.org/releases/opus/opus-$OPUS.tar.gz" "opus-$OPUS" "$OPUS_SHA256"
    cmake -S "$TMP/opus-$OPUS" -B "$TMP/opus" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="$TMP/out" \
        -DCMAKE_INSTALL_LIBDIR=lib \
        -DOPUS_DRED=ON \
        -DOPUS_BUILD_TESTING=OFF \
        -DOPUS_BUILD_PROGRAMS=OFF \
        -DBUILD_SHARED_LIBS=OFF
    cmake --build "$TMP/opus" -j"$JOBS" --target install
    mkdir -p "$OUT/include"
    cp -R "$TMP/out/include/opus" "$OUT/include/"
    cp "$TMP/out/lib/libopus.a" "$OUT/"
    touch "$OUT/opus-$OPUS.done"
fi

if [ ! -f "$OUT/libsodium-$SODIUM.done" ]; then
    fetch "https://download.libsodium.org/libsodium/releases/libsodium-$SODIUM.tar.gz" "libsodium-$SODIUM" "$SODIUM_SHA256"
    (cd "$TMP/libsodium-$SODIUM" && ./configure --prefix="$TMP/out" --disable-shared --enable-static --with-pic >/dev/null && make -j"$JOBS" install >/dev/null)
    mkdir -p "$OUT/include"
    cp -R "$TMP/out/include/sodium" "$TMP/out/include/sodium.h" "$OUT/include/"
    cp "$TMP/out/lib/libsodium.a" "$OUT/"
    touch "$OUT/libsodium-$SODIUM.done"
fi
