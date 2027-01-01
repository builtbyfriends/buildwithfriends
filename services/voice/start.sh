#!/bin/bash
# Runs the signaling gateway and the audio server on one machine. If either ends, so does the machine, and the host
# starts both again.
set -euo pipefail

# On Fly.io, UDP reaches only a server that listens on this name's address.
if fly="$(getent ahostsv4 fly-global-services | awk 'NR == 1 { print $1 }')" && [ -n "$fly" ]; then
  export BWF_SFU_HOST="$fly"
fi

trap 'kill $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
voice-audio &
voice-signaling &
code=0
wait -n || code=$?
echo "A voice server ended with code $code, so the other one stops too." >&2
kill $(jobs -p) 2>/dev/null || true
wait || true
exit 1
