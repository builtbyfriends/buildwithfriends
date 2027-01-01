#!/usr/bin/env bash
# Runs the real auth, gateway, user hub, social, bot and voice services on this machine, against a throwaway Postgres,
# so the desktop app can be signed in to and used with no inbox, Cloudflare login or production data.
#   script/dev-backend.sh        start everything; Ctrl+C stops it
#   script/dev-backend.sh app    open the built desktop app on it, apart from your own app's sign-in
#   script/dev-backend.sh code   print the newest sign-in code
# Isolated copies can override BWF_STATE_DIR, BWF_*_PORT, BWF_OFFLINE=1, BWF_ENABLE_VOICE=0|1, BWF_BYPASS_LOCK=1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
STATE="${BWF_STATE_DIR:-$ROOT/.cloudflare/dev-backend}"
AUTH_PORT="${BWF_AUTH_PORT:-5173}"
GATEWAY_PORT="${BWF_GATEWAY_PORT:-8787}"
PG_PORT="${BWF_PG_PORT:-54329}"
USERS_PORT="${BWF_USERS_PORT:-5181}"
CHAT_PORT="${BWF_CHAT_PORT:-5182}"
AI_PORT="${BWF_AI_PORT:-5183}"
RUNNER_PORT="${BWF_RUNNER_PORT:-5184}"
VOICE_SIGNAL_PORT="${BWF_VOICE_SIGNAL_PORT:-7880}"
VOICE_AUDIO_PORT="${BWF_VOICE_AUDIO_PORT:-50000}"
VOICE_ADMIN_PORT="${BWF_VOICE_ADMIN_PORT:-50080}"
ENABLE_VOICE="${BWF_ENABLE_VOICE:-1}"
OFFLINE="${BWF_OFFLINE:-0}"
BYPASS_LOCK="${BWF_BYPASS_LOCK:-0}"
PG_VERSION="17.12.0-beta.19"

if [ "${1:-}" = "code" ]; then
  mail="$(grep -oE '/[^ ]+\.txt' "$STATE/auth.log" | tail -1 || true)"
  [ -n "$mail" ] || { echo "No sign-in email yet. Ask for a code in the app first." >&2; exit 1; }
  grep -oE '[0-9]{6}' "$mail" | head -1
  exit
fi

export BWF_AUTH_URL="http://localhost:$AUTH_PORT"
if [ "${1:-}" = "app" ]; then
  shift
  cd "$ROOT/packages/desktop"
  [ -x ./app ] || { echo "Build the app first: cd packages/desktop && blood build desktop.main -o app" >&2; exit 1; }
  export BWF_DEV=1
  export BWF_INSPECT_SOCKET="${BWF_INSPECT_SOCKET:-/tmp/bwf-desktop.sock}"
  export BWF_GATEWAY_URL="https://localhost:$GATEWAY_PORT" XDG_STATE_HOME="$STATE/app"
  export SSL_CERT_FILE="$STATE/tls.crt" CURL_CA_BUNDLE="$STATE/tls.crt"
  exec ./app "$@"
fi

check_ports=("$AUTH_PORT" "$GATEWAY_PORT" "$PG_PORT" "$USERS_PORT" "$CHAT_PORT" "$AI_PORT" "$RUNNER_PORT")
if [ "$ENABLE_VOICE" = "1" ]; then check_ports+=("$VOICE_SIGNAL_PORT"); fi
for port in "${check_ports[@]}"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "Port $port is in use. Is dev-backend.sh already running?" >&2
    exit 1
  fi
done

rm -rf "$STATE/app" "$STATE/services" "$STATE/registry" "$STATE/desktop" "$STATE/voice-signaling.json" "$STATE/trace.jsonl"
mkdir -p "$STATE"
: >"$STATE/auth.log"
: >"$STATE/api.log"
: >"$STATE/users.log"
: >"$STATE/chat.log"
: >"$STATE/ai.log"
: >"$STATE/agent-cli-runner.log"

openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost -addext basicConstraints=critical,CA:FALSE \
  -keyout "$STATE/tls.key" -out "$STATE/tls.crt" 2>"$STATE/tls.log" || { cat "$STATE/tls.log" >&2; exit 1; }

export BWF_STATE_DIR="$STATE"
export CLOUDFLARE_DEV_REGISTRY_PATH="$STATE/registry"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-00000000000000000000000000000000}"
export CLOUDFLARE_HYPERDRIVE_ID="${CLOUDFLARE_HYPERDRIVE_ID:-00000000000000000000000000000000}"
export CLOUDFLARE_AUTH_KV_ID="${CLOUDFLARE_AUTH_KV_ID:-00000000000000000000000000000000}"
export GITHUB_APP_ID="${GITHUB_APP_ID:-0}"
export SECRET_MASTER_KEY="${SECRET_MASTER_KEY:-agent-local-dev-master-key-000000000000}"
export DATABASE_URL="postgres://bwf:local@127.0.0.1:$PG_PORT/postgres"
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="$DATABASE_URL"

pids=()
kill_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null || true); do kill_tree "$child"; done
  kill "$1" 2>/dev/null || true
}
stop() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill_tree "$pid"; done
  wait 2>/dev/null || true
  rm -rf "${data:-}"
}
trap stop EXIT
trap 'exit 0' INT TERM

package="@embedded-postgres/$(bun -p 'process.platform + "-" + process.arch')"
pg="/tmp/bwf-postgres-$PG_VERSION-$(id -u)"
if [ ! -x "$pg/node_modules/$package/native/bin/postgres" ]; then
  mkdir -p "$pg"
  echo "{\"private\":true,\"trustedDependencies\":[\"$package\"]}" >"$pg/package.json"
  (cd "$pg" && bun add --exact "$package@$PG_VERSION") >"$STATE/postgres.log" 2>&1 || { cat "$STATE/postgres.log" >&2; exit 1; }
fi
bin="$pg/node_modules/$package/native/bin"
data="$(mktemp -d /tmp/bwf-pg.XXXXXX)"
echo "$data" >"$STATE/pg.data"
as=()
if [ "$(id -u)" = 0 ]; then
  chown nobody "$data"
  as=(setpriv --reuid=nobody --clear-groups)
fi
(cd /tmp && ${as[@]+"${as[@]}"} "$bin/initdb" -D "$data" -A trust -U bwf >"$STATE/postgres.log" 2>&1) || { cat "$STATE/postgres.log" >&2; exit 1; }
(cd /tmp && ${as[@]+"${as[@]}"} "$bin/postgres" -D "$data" -p "$PG_PORT" -h 127.0.0.1 -k "$data" >>"$STATE/postgres.log" 2>&1) &
pids+=($!)
for _ in $(seq 60); do (cd "$ROOT/packages/db" && bun run db:migrate) >"$STATE/migrate.log" 2>&1 && migrated=1 && break; sleep 0.5; done
[ -n "${migrated:-}" ] || { cat "$STATE/migrate.log" >&2; exit 1; }

waiting=()
start() {
  local service="$1" port="$2" url="${3:-http}://localhost:$2/"
  local extra=()
  if [ "$BYPASS_LOCK" = "1" ]; then extra=(--bypass-lock); fi
  (cd "$ROOT/services/$service" && exec bun run dev --port "$port" --strictPort ${extra[@]+"${extra[@]}"} --config "$ROOT/script/dev-backend.vite.ts") >"$STATE/$service.log" 2>&1 &
  pids+=("$!")
  waiting+=("$service $! $url")
}
ready() {
  local entry service pid url up
  for entry in "${waiting[@]}"; do
    read -r service pid url <<<"$entry"
    up=
    for _ in $(seq 240); do
      kill -0 "$pid" 2>/dev/null || break
      curl -sk -o /dev/null --max-time 5 "$url" && up=1 && break
      sleep 0.25
    done
    [ -n "$up" ] && continue
    echo "$service did not start. $STATE/$service.log says:" >&2
    tail -20 "$STATE/$service.log" >&2
    exit 1
  done
}

: >"$STATE/email.log"
if [ "$OFFLINE" = "1" ]; then
  mail="Offline mode: emails stay in local logs."
else
  cf="$ROOT/services/auth/node_modules/.bin/cf"
  account="${CLOUDFLARE_ACCOUNT_ID}"
  deliver() {
    local line from to subject text
    tail -n +1 -F "$1" 2>/dev/null | while IFS= read -r line; do
      case "$line" in
        "From: "*) from="${line#From: }" from="${from##*<}" from="${from%>}" ;;
        "To: "*) to="${line#To: }" ;;
        "Subject: "*) subject="${line#Subject: }" ;;
        "Text: "*) text="${line#Text: }" ;;
        "HTML: "*)
          [[ "$to" == *.example ]] && continue
          (cd "$ROOT/services/auth" && CLOUDFLARE_ACCOUNT_ID="$account" "$cf" email-sending send \
            --from-address "$from" --from-name "Build with Friends" --to-address "$to" --subject "$subject" \
            --text "$(cat "$text")" --html "$(cat "${line#HTML: }")") >>"$STATE/email.log" 2>&1 </dev/null \
            || echo "An email was not sent. $STATE/email.log says why." >&2
          ;;
      esac
    done
  }
  if (cd "$ROOT/services/auth" && "$cf" auth whoami) 2>/dev/null | grep -q '"authenticated": true'; then
    mail="Emails are sent for real, except to addresses that end in .example."
    for service in auth api; do deliver "$STATE/$service.log" & pids+=($!); done
  else
    mail="Emails are not sent, because this machine is not signed in to Cloudflare. Use \"code\"."
  fi
fi

if [ "$ENABLE_VOICE" != "1" ]; then
  voice="Voice disabled (BWF_ENABLE_VOICE=0)."
elif ! command -v blood >/dev/null; then
  voice="Voice rooms carry no sound, because Blood is not installed."
elif (cd "$ROOT/services/voice" \
  && blood build voice_gateway.main -o "$STATE/voice-signaling" \
  && blood build voice_gateway.sfu_main.main -o "$STATE/voice-audio") >"$STATE/voice-build.log" 2>&1; then
  export VOICE_URL="ws://127.0.0.1:$VOICE_SIGNAL_PORT" VOICE_SIGNING_SECRET="dev-voice-secret"
  BWF_VOICE_TOKEN_SECRET="$VOICE_SIGNING_SECRET" "$STATE/voice-audio" --host 127.0.0.1 --port "$VOICE_AUDIO_PORT" --admin-port "$VOICE_ADMIN_PORT" \
    >"$STATE/voice-audio.log" 2>&1 & pids+=($!)
  BWF_VOICE_TOKEN_SECRET="$VOICE_SIGNING_SECRET" "$STATE/voice-signaling" --port "$VOICE_SIGNAL_PORT" --sfus "local=127.0.0.1:$VOICE_AUDIO_PORT" \
    --state-file "$STATE/voice-signaling.json" \
    >"$STATE/voice-signaling.log" 2>&1 & pids+=($!)
  voice="Voice rooms carry sound."
else
  tail -5 "$STATE/voice-build.log" >&2
  voice="Voice rooms carry no sound, because the voice servers did not build. $STATE/voice-build.log says why."
fi

start auth "$AUTH_PORT"
start users "$USERS_PORT"
start chat "$CHAT_PORT"
start agent-cli-runner "$RUNNER_PORT"
start ai "$AI_PORT"
start api "$GATEWAY_PORT" https
echo "$$" >"$STATE/daemon.pid"
ready

cat <<EOF
Ready. In another terminal:
  script/dev-backend.sh app    open the desktop app, and sign in with any address, such as robin@bwf.example
  script/dev-backend.sh code   print the code it asks for
$mail
$voice
EOF
wait
