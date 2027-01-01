#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VOICE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODELS_DIR="${1:-${BWF_AI_MODELS_DIR:-${VOICE_DIR}/.models}}"

SMART_TURN_URL="https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx"
SMART_TURN_SHA256="2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f"
SMART_TURN_MIN_BYTES=8000000

TEN_VAD_HDR_URL="https://raw.githubusercontent.com/TEN-framework/ten-vad/main/include/ten_vad.h"
TEN_VAD_HDR_SHA256="21409e22b80a104d1eeeb11527812baeaf96f9a59819e2e2fb3b3d462c609f7f"

TEN_VAD_MAC_URL="https://raw.githubusercontent.com/TEN-framework/ten-vad/main/lib/macOS/ten_vad.framework/Versions/A/ten_vad"
TEN_VAD_MAC_SHA256="81b2de13710670bb94fef315ab50fedc903a21c04c4290c6c2ac28d8b42e715a"

TEN_VAD_LINUX_X64_URL="https://raw.githubusercontent.com/TEN-framework/ten-vad/main/lib/Linux/x64/libten_vad.so"
TEN_VAD_LINUX_X64_SHA256="5abfe6bf6e9a4fcea6b440240f0a9a0f431ab5006e48a4e16465ebe681ffd90f"

mkdir -p "${MODELS_DIR}"
MODELS_ABS="$(cd "${MODELS_DIR}" && pwd)"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

file_size_bytes() {
  wc -c < "$1" | tr -d '[:space:]'
}

download_and_verify() {
  local url="$1"
  local dest="$2"
  local expected_sha="$3"
  local min_bytes="$4"

  if [ -f "${dest}" ]; then
    local existing_sha
    existing_sha="$(sha256_file "${dest}")"
    if [ "${existing_sha}" = "${expected_sha}" ]; then
      echo "[fetch-models] verified existing ${dest}"
      return 0
    fi
  fi

  local tmp="${dest}.tmp.$$"
  rm -f "${tmp}"
  echo "[fetch-models] downloading ${url} -> ${dest}"
  curl -fsSL --retry 3 --retry-delay 2 "${url}" -o "${tmp}"

  local actual_size
  actual_size="$(file_size_bytes "${tmp}")"
  if [ "${actual_size}" -lt "${min_bytes}" ]; then
    rm -f "${tmp}"
    echo "[fetch-models] ERROR: ${dest} too small (${actual_size} < ${min_bytes})" >&2
    exit 1
  fi

  local actual_sha
  actual_sha="$(sha256_file "${tmp}")"
  if [ "${actual_sha}" != "${expected_sha}" ]; then
    rm -f "${tmp}"
    echo "[fetch-models] ERROR: SHA-256 mismatch for ${dest}: expected ${expected_sha}, got ${actual_sha}" >&2
    exit 1
  fi

  mv "${tmp}" "${dest}"
  echo "[fetch-models] ok ${dest} (${actual_size} bytes, sha256=${actual_sha})"
}

# 1. smart-turn v3.2 INT8 ONNX
SMART_TURN_PATH="${MODELS_ABS}/smart-turn-v3.2-cpu.onnx"
download_and_verify "${SMART_TURN_URL}" "${SMART_TURN_PATH}" "${SMART_TURN_SHA256}" "${SMART_TURN_MIN_BYTES}"

# Verify ONNX protobuf magic/model marker (starts with IR version field 0x08 and contains onnxruntime/pytorch/input_features)
if ! grep -q "input_features" "${SMART_TURN_PATH}"; then
  echo "[fetch-models] ERROR: ${SMART_TURN_PATH} missing expected input_features tensor metadata" >&2
  exit 1
fi

# 2. ten-vad C header
TEN_VAD_HDR_PATH="${MODELS_ABS}/ten_vad.h"
download_and_verify "${TEN_VAD_HDR_URL}" "${TEN_VAD_HDR_PATH}" "${TEN_VAD_HDR_SHA256}" 1000

# 3. ten-vad shared library for host OS/arch
UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"

if [ "${UNAME_S}" = "Darwin" ]; then
  TEN_VAD_RAW="${MODELS_ABS}/libten_vad.raw.dylib"
  TEN_VAD_LIB="${MODELS_ABS}/libten_vad.dylib"
  download_and_verify "${TEN_VAD_MAC_URL}" "${TEN_VAD_RAW}" "${TEN_VAD_MAC_SHA256}" 200000

  # Verify Mach-O universal/arm64/x86_64 magic (0xCAFEBABE or 0xFEEDFACF)
  MAGIC_HEX="$(od -An -tx1 -N4 "${TEN_VAD_RAW}" | tr -d '[:space:]')"
  if [ "${MAGIC_HEX}" != "cafebabe" ] && [ "${MAGIC_HEX}" != "cffaedfe" ] && [ "${MAGIC_HEX}" != "cefaedfe" ]; then
    echo "[fetch-models] ERROR: invalid Mach-O magic for ${TEN_VAD_RAW}: ${MAGIC_HEX}" >&2
    exit 1
  fi

  cp "${TEN_VAD_RAW}" "${TEN_VAD_LIB}"
  install_name_tool -id "${TEN_VAD_LIB}" "${TEN_VAD_LIB}"
  chmod 0755 "${TEN_VAD_LIB}"
  echo "[fetch-models] configured macOS dylib install_name -> ${TEN_VAD_LIB}"

elif [ "${UNAME_S}" = "Linux" ]; then
  TEN_VAD_LIB="${MODELS_ABS}/libten_vad.so"
  if [ "${UNAME_M}" = "x86_64" ] || [ "${UNAME_M}" = "amd64" ]; then
    download_and_verify "${TEN_VAD_LINUX_X64_URL}" "${TEN_VAD_LIB}" "${TEN_VAD_LINUX_X64_SHA256}" 200000
    MAGIC_HEX="$(od -An -tx1 -N4 "${TEN_VAD_LIB}" | tr -d '[:space:]')"
    if [ "${MAGIC_HEX}" != "7f454c46" ]; then
      echo "[fetch-models] ERROR: invalid ELF magic for ${TEN_VAD_LIB}: ${MAGIC_HEX}" >&2
      exit 1
    fi
    chmod 0755 "${TEN_VAD_LIB}"
  else
    # Build libten_vad.so from TEN-framework/ten-vad source for non-x64 Linux (e.g. aarch64)
    if [ ! -f "${TEN_VAD_LIB}" ]; then
      TMP_SRC="$(mktemp -d)"
      trap 'rm -rf "${TMP_SRC}"' EXIT
      git clone --depth 1 https://github.com/TEN-framework/ten-vad.git "${TMP_SRC}/ten-vad"
      g++ -O2 -shared -fPIC \
        -I"${TMP_SRC}/ten-vad/include" -I"${TMP_SRC}/ten-vad/src" \
        "${TMP_SRC}/ten-vad/src/"*.cc \
        -lm -o "${TEN_VAD_LIB}"
      chmod 0755 "${TEN_VAD_LIB}"
    fi
    echo "[fetch-models] built Linux ${UNAME_M} shared library -> ${TEN_VAD_LIB}"
  fi
else
  echo "[fetch-models] ERROR: unsupported OS ${UNAME_S}" >&2
  exit 1
fi

echo "[fetch-models] all models ready in ${MODELS_ABS}"
