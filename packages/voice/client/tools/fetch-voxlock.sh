#!/usr/bin/env bash
# Optional on-demand fetcher for VoxLock v2 (Apache-2.0) Target Speaker Extraction ONNX models.
# Keeps large (~50 MB) TSE weights out of git while enabling competing-human-voice isolation.
set -euo pipefail

DEST="${1:-$(cd "$(dirname "$0")/.." && pwd)/.models/voxlock}"
mkdir -p "$DEST"

BASE="https://huggingface.co/arbazsiddiqui/voxlock/resolve/main/onnx/v2"
for f in enroll_fp16.onnx chunk_fp16.onnx; do
  if [ ! -s "$DEST/$f" ]; then
    echo "Downloading $f -> $DEST/$f ..."
    curl -fsSL -o "$DEST/$f" "$BASE/$f"
  else
    echo "Already present: $DEST/$f"
  fi
done
ls -lh "$DEST"
