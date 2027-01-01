#!/bin/bash
# Starts the hub from the folder with the program, web and hub.json. It takes that folder, or uses its own.
# Requires BRAID_API_TOKEN in the environment (for example via `terces run`).
set -u
cd "${1:-$(dirname "$0")}" || exit 1
if [ -z "${BRAID_API_TOKEN:-}" ]; then
  echo "start.sh: BRAID_API_TOKEN must be set" >&2
  exit 1
fi
exec ./braid-hub --config hub.json --web web serve
