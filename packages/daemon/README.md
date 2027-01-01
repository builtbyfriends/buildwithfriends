# `@bwf/daemon` (`packages/daemon`)

Native **Blood `v0.0.28`** local daemon process for Build with Friends (see [`docs/topology.html`](../../docs/topology.html) and [`docs/agent-cli-runner-proxy.md`](../../docs/agent-cli-runner-proxy.md)).

## Responsibilities

1. **Local SQLite Multiplayer Sync Store (`src/store.blood`, `src/sync.blood`):**
   - Persists confirmed chat messages, channels, spaces, invites, and recovery cursors (`hub_epoch`, `hub_seq`, per-channel `last_message_id` / `last_created_at`) atomically inside `bsqlite` transactions (`BEGIN IMMEDIATE`), scoped by `(server_url, account_id, tenant_id, channel_id)`.
   - Keeps **presence**, **voice rosters**, **pending sends**, **project revisions**, and **socket health** strictly in memory (never persisting ephemeral state or unconfirmed sends as committed SQLite rows).
   - **Access-check & removal safety:** Cached history is never surfaced after restart until verified against the authoritative server (`/u/state`). Losing access or signing out atomically increments a monotonic `access_epoch` and wipes all local private SQLite rows for that scope; delayed in-flight responses carrying an older `access_epoch` are rejected (`409`) and cannot restore cleared data.
   - Deduplicates missed messages by stable server `id` and `(author_user_id, client_message_id)` across 0, 1, and 100+ missed sends and concurrent sends during recovery.
2. **Persistent Background WebSocket Sync (`src/ws_client.blood`, `src/ws_sync.blood`):**
   - Both sockets use the `Authorization: Bearer` header. HTTPS and WSS check the server's certificate and name against the system's authorities, or against those in `SSL_CERT_FILE` when it is set, and need a server that speaks TLS 1.3. Plain TCP is limited to loopback.
   - Maintains a persistent RFC 6455 WebSocket connection to `<server_url>/u/ws`: fetches `GET /u/state` on every open/reconnect, commits the snapshot atomically, sends `resume`, applies incoming Hub `events` idempotently (`tenant.joined`, `tenant.left` -> atomic SQLite wipe + epoch bump + social WS close, `tenant.updated`, `tenant.role_changed`, `invite.received`, `invite.accepted`, `invite.cancelled`), exchanges `ping`/`pong` heartbeats, and reconnects automatically on drop.
   - Maintains one persistent RFC 6455 Social WebSocket (`/t/:tenantID/social/ws`) per active space and keeps the active voice-call space socket open across space switches. Ingests live `chat.message`, `channel.created`, `channel.deleted`, `channel.session_bound`, `presence.updated`, `voice.roster`, and `project.changed` / `project_updated` frames into SQLite and in-memory state.
3. **Local IPC JSON-over-HTTP Server (`src/main.blood`):**
   - Binds strictly to loopback (`127.0.0.1:$BWF_DAEMON_PORT`) for `packages/desktop` UI IPC.

## Build & Run

```bash
blood check daemon
blood lint daemon
blood build daemon.main -o /tmp/bwf-daemon

BWF_DAEMON_PORT=4210 \
BWF_DAEMON_DB=/tmp/alice.sqlite \
BWF_SERVER_URL=http://127.0.0.1:4300 \
BWF_ACCOUNT_ID=usr_alice \
BWF_ACCESS_TOKEN=tok_alice \
/tmp/bwf-daemon
```

## Local IPC Endpoints (`127.0.0.1:<port>`)

| Method & Path                               | Purpose                                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                               | Liveness and daemon configuration summary                                                                            |
| `GET /sync/status`                          | Hub cursor, space access epochs, cached counts, in-memory ephemeral state, project revisions, and live socket health |
| `GET /sync/messages?tenant_id=&channel_id=` | Verified cached message history (verifies access first on restart)                                                   |
| `POST /sync/catchup`                        | Authoritative `/u/state` access check + missed-message pagination catchup                                            |
| `POST /sync/send`                           | In-memory pending send -> server POST -> epoch-checked SQLite commit                                                 |
| `POST /sync/apply`                          | Epoch-checked message batch commit (rejects stale/revoked epochs with `409`)                                         |
| `POST /sync/revoke`                         | Atomic space revocation or account sign-out (bumps `access_epoch`, wipes SQLite, closes social sockets)              |
| `POST /sync/ephemeral`                      | Updates in-memory presence or voice roster (never touches SQLite)                                                    |
| `POST /sync/sockets/connect`                | Connects/switches the active space Social WebSocket (preserves active voice-call space socket)                       |
| `POST /sync/sockets/voice`                  | Joins or leaves voice (`action`: `join`/`leave`), pinning the voice space socket open across space switches          |
| `GET /cli-proxy/status`                     | Memory-pressure gate metrics                                                                                         |
