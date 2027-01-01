# CLI Runner Wire Contract

This document specifies the exact wire contract for `services/agent-cli-runner` (`AgentCliRunnerDO` + `container/daemon.ts`), and explains how the Blood desktop client proxies CLI execution through a user's machine.

## Architecture Overview

```
Blood Desktop UI (packages/desktop)
  │  local IPC
  ▼
Local Daemon (owns auth tokens, gateway streams)
  │  HTTPS / SSE / WebSocket (user auth token)
  ▼
Edge Gateway (Cloudflare Worker)
  │  checks sign-in, space membership & RBAC
  ▼
Tenant OpenCode DO (services/ai)
  │  internal DO fetch: https://agent-cli-runner.internal/__bwf_internal__/*
  │  header: x-bwf-agent-cli-runner-internal: 1
  ▼
AgentCliRunnerDO (services/agent-cli-runner/src/index.ts)
  ├── [1] Desktop outbound WebSocket tunnel (services/agent-cli-runner/src/tunnel.ts)
  │       from packages/desktop/src/cli_tunnel.blood
  ├── [2] Optional BYO runner pool (user's machine via HTTPS)
  │       headers: x-bwf-daemon-secret + Authorization: Bearer <token>
  └── [3] Fallback: on-demand Cloudflare Container (:4100)
          header: x-bwf-daemon-secret: <per-DO secret>
          running services/agent-cli-runner/container/daemon.ts
```

Supported CLI profiles (`services/agent-cli-runner/src/profiles.ts`):

| Profile ID | Label             | Binary   | Provider ID      | Auth Paths (relative to `$HOME`) |
| ---------- | ----------------- | -------- | ---------------- | -------------------------------- |
| `claude`   | Claude Code (Sub) | `claude` | `bwf-cli-claude` | `.claude`, `.claude.json`        |
| `codex`    | Codex (Sub)       | `codex`  | `bwf-cli-codex`  | `.codex`                         |
| `agy`      | Antigravity (Sub) | `agy`    | `bwf-cli-agy`    | `.gemini`, `.config/antigravity` |

---

## 1. Daemon Wire Contract (`services/agent-cli-runner/container/daemon.ts`)

The daemon runs inside the Cloudflare Container.

### Environment Variables

| Variable                              | Default                | Purpose                                                                                      |
| ------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| `BWF_AGENT_CLI_RUNNER_PORT`           | `4100`                 | HTTP/WebSocket listen port                                                                   |
| `BWF_AGENT_CLI_RUNNER_HOME`           | `$HOME` or `/home/bwf` | Base home directory for CLI credentials                                                      |
| `BWF_AGENT_CLI_RUNNER_USE_LOCAL_HOME` | unset (`"1"` locally)  | When `"1"`, always uses `BWF_AGENT_CLI_RUNNER_HOME` instead of `<HOME>/accounts/<accountID>` |
| `BWF_AGENT_CLI_RUNNER_WORKDIR`        | `process.cwd()`        | Working directory for spawned CLIs                                                           |
| `BWF_DAEMON_SECRET`                   | required               | Shared secret required at startup and on all endpoints except `/health`                      |

BWF internal environment variables (`BWF_DAEMON_SECRET`, `BWF_AGENT_CLI_RUNNER_PORT`, `BWF_AGENT_CLI_RUNNER_HOME`, `BWF_AGENT_CLI_RUNNER_WORKDIR`) are stripped before spawning any child CLI process (`cleanCliEnv`).

### Auth Headers

- `GET /health` is unauthenticated.
- All other endpoints require `x-bwf-daemon-secret: <BWF_DAEMON_SECRET>` (startup throws if `BWF_DAEMON_SECRET` is empty), returning `401 {"error":"Unauthorized"}` on mismatch.
- When `AgentCliRunnerDO` calls a BYO runner with a configured token, it sends both:
  - `x-bwf-daemon-secret: <token>`
  - `Authorization: Bearer <token>`

### HTTP & WebSocket Endpoints

All `:profile` values must be `claude`, `codex`, or `agy` (otherwise `400 {"error":"Unknown profile"}`). Optional `?account=<id>` (`^[a-zA-Z0-9_-]{1,64}$`, defaults to `"default"`) scopes multi-account home directories when `BWF_AGENT_CLI_RUNNER_USE_LOCAL_HOME` is not `"1"`.

| Method & Path                    | Auth   | Request Body / Upgrade                                                  | Response                                                                              |
| -------------------------------- | ------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /health`                    | None   | —                                                                       | `200 {"ok":true}`                                                                     |
| `GET /status`                    | Secret | —                                                                       | `200 {"profiles":[{"id","label","installed","authenticated"}]}`                       |
| `GET /cli/:profile/models`       | Secret | Query `?account=`                                                       | `200 {"models":[{"id","name"}]}`                                                      |
| `POST /cli/:profile/stream`      | Secret | JSON `{content, model?, accountID?, systemPrompt?, tools?}`             | `200 text/event-stream` (or `503` if binary not installed)                            |
| `POST /cli/:profile/login/start` | Secret | Query `?account=`                                                       | `200 {"status":"pending"\|"authenticated"\|"failed","url?","accountLabel?","output"}` |
| `POST /cli/:profile/login/input` | Secret | JSON `{"text":"..."}` (supports OAuth loopback URL replay or PTY stdin) | `200 {"status","url?","accountLabel?","output"}`                                      |
| `GET /cli/:profile/login/poll`   | Secret | Query `?account=`                                                       | `200 {"status","url?","accountLabel?","output"}`                                      |
| `GET /cli/:profile/login`        | Secret | `Upgrade: websocket`                                                    | Multiplayer PTY (`tmux` if available) running `profile.loginArgv`                     |
| `GET /cli/:profile/interactive`  | Secret | `Upgrade: websocket`                                                    | Multiplayer PTY (`tmux` if available) running `profile.interactiveArgv`               |
| `GET /auth/export`               | Secret | Query `?account=`                                                       | `200 {"archiveBase64":"..."}` (gzipped tar of existing auth paths)                    |
| `POST /auth/import`              | Secret | JSON `{"archiveBase64":"..."}`                                          | `200 {"ok":true}`                                                                     |
| `POST /auth/clear/:profile`      | Secret | Query `?account=`                                                       | `200 {"ok":true}`                                                                     |
| `GET /egress/bridge`             | Secret | `Upgrade: websocket`                                                    | Container outbound internet egress bridge via desktop tunnel                          |

#### WebSocket PTY Protocol (`/cli/:profile/login` and `/cli/:profile/interactive`)

- On connect, the daemon replays up to 256 KiB of buffered PTY output so late-joining clients see the live terminal state.
- Client -> server frames: raw terminal input bytes/text, or JSON control frame `{"type":"resize","cols":120,"rows":36}`.
- Server -> client frames: raw PTY output bytes; on process exit, sends `{"type":"exit","code":<number>}` and closes with code `1000`.

---

## 2. SSE Stream Event Contract (`POST /cli/:profile/stream`)

To prevent Cloudflare Containers or upstream proxies from timing out while a CLI boots, `daemon.ts` immediately returns:

- Status: `200 OK`
- Headers: `content-type: text/event-stream`, `cache-control: no-cache`
- Initial comment frame: `: connected\n\n`
- Heartbeat comment frame: `: keepalive\n\n` every `10_000 ms`

### Event Types

| Event       | `data` JSON Payload                                             | Meaning                                                                            |
| ----------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `delta`     | `{"text":"..."}`                                                | Incremental assistant text chunk                                                   |
| `tool_call` | `{"toolCallId":"...","toolName":"...","input":"<json-string>"}` | Tool invocation bridged from Claude Agent SDK (`mcp__opencode__*` prefix stripped) |
| `error`     | `{"message":"..."}`                                             | CLI or runtime error                                                               |
| `done`      | `{}`                                                            | Stream completed cleanly                                                           |

### Execution Modes

- **Claude with tools**: When `profile === "claude"` and `tools.length > 0`, `daemon.ts` attempts to load `@anthropic-ai/claude-agent-sdk` and `@modelcontextprotocol/sdk` from `/opt/bwf/node_modules/...`, bridging OpenCode tools over an in-process MCP server (`mcpServers.opencode`, built-in Claude tools disabled). On tool call it emits `event: tool_call` and closes the turn so OpenCode executes the tool natively.
- **Direct CLI fallback**: On local machines without `/opt/bwf/node_modules`, or when `tools` is empty, or for `codex`/`agy`:
  - `claude`: `claude -p --output-format stream-json --verbose --include-partial-messages --tools "" [--model <m>] [--append-system-prompt-file <tmp>]` (prompt via stdin)
  - `codex`: `codex exec --json --skip-git-repo-check [-m <m>] -` (prompt via stdin)
  - `agy`: `agy [--model <m>] <prompt>`
- Client disconnect (`request.signal` abort) sends `SIGTERM` to the child CLI process and cleans up temporary system-prompt files.

---

## 3. `AgentCliRunnerDO` Internal Contract (`services/agent-cli-runner/src/handler.ts`)

`AgentCliRunnerDO` only accepts requests matching all three guards (otherwise `404 {"_tag":"Bwf.NotFoundError"}`):

- Hostname: `agent-cli-runner.internal`
- Path prefix: `/__bwf_internal__/`
- Header: `x-bwf-agent-cli-runner-internal: 1`

### Internal Endpoints

| Method & Action                 | Request / Notes                                                                                     | Response                                                          |
| ------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `GET status`                    | —                                                                                                   | `200 {"profiles":[...]}`                                          |
| `GET byo`                       | —                                                                                                   | `200 {"enabled":bool,"url":string\|null,"runners":[...]}`         |
| `POST byo`                      | JSON `{"url":string\|null,"token?":string}`                                                         | `200 {"enabled":bool,"url":string\|null,"runners":[...]}`         |
| `GET cli/:profile/models`       | Query `?account=`                                                                                   | `200 {"models":[...]}`                                            |
| `POST cli/:profile/stream`      | JSON `{content, model?, accountID?, userID?, target?, cwd?, artifactsRepo?, systemPrompt?, tools?}` | `200 text/event-stream`                                           |
| `POST cli/:profile/login/start` | Query `?account=`                                                                                   | `200 CliLoginResult`                                              |
| `POST cli/:profile/login/input` | JSON `{"text":"..."}`, query `?account=`                                                            | `200 CliLoginResult`                                              |
| `GET cli/:profile/login/poll`   | Query `?account=`                                                                                   | `200 CliLoginResult`                                              |
| `GET cli/:profile/login`        | `Upgrade: websocket`                                                                                | Container PTY WebSocket (`mode="login"`), snapshots auth on close |
| `GET cli/:profile/pty`          | `Upgrade: websocket`                                                                                | Container PTY WebSocket (`mode="interactive"`)                    |
| `GET tunnel`                    | `Upgrade: websocket`                                                                                | Desktop app outbound reverse-tunnel (`CliTunnel`)                 |
| `POST auth/snapshot`            | Query `?account=`                                                                                   | `200 {"ok":true}`                                                 |
| `POST auth/logout`              | JSON `{"profile?","accountID?"}`                                                                    | `200 {"ok":true}`                                                 |
| `POST suspend`                  | Snapshots auth, stops/destroys container                                                            | `200 {"ok":true}`                                                 |
| `POST destroy`                  | Destroys container                                                                                  | `200 {"ok":true}`                                                 |

Errors thrown by runtime operations return `502 {"_tag":"Bwf.AgentCliRunnerError","message":"..."}`.

---

## 4. Runner Pool & Failover

Nothing in the app or in chat registers a runner any more: the `/cli-byo` command and its launcher script are gone. `AgentCliRunnerDO` still has the pool and its `byo` endpoint.

### Pool & Automatic Failover (`AgentCliRunnerDO`)

- `POST /__bwf_internal__/byo` prepends `{ url, tokenEnc }` to `agent_cli_runner_meta.byo_pool` (deduplicated by URL, capped at 8 runners). Tokens are encrypted at rest with AES-256-GCM (`encryptAuthBlob` / `decryptAuthBlob` using `CLI_AUTH_ENCRYPTION_KEY`, never reusing `daemon_secret`). Passing `url: null` clears the pool.
- On every `status`, `listModels`, `streamPrompt`, and slash-login call, `AgentCliRunnerDO.resolveLiveByo()` probes each runner in order via `GET <url>/health` (`1500 ms` timeout):
  - The first runner returning HTTP 2xx handles the request and is promoted to index `0` in `byo_pool`.
  - If **no** BYO runner is reachable (e.g., laptop asleep or tunnel closed), `AgentCliRunnerDO` automatically falls back to `ensureRunning()` on its on-demand Cloudflare Container (`5 min` inactivity timeout), restores encrypted `cli_auth_blob` archives from DO SQLite, and snapshots updated auth archives back to SQLite after each stream completes.
- Per-account `accountLocks` serialize concurrent `streamPrompt` and `snapshotAuth` calls for the same `accountID` so OAuth refresh-token rotations never race.

---

## 5. Connecting from the Blood Desktop App & Local Daemon

Per `docs/topology.html`, the Blood desktop client is split into the **Blood UI** (`packages/desktop`) and the **local daemon**:

1. **Gateway HTTP / WebSocket routes** (exposed via `services/ai` under `/api/experimental/agent-cli-runner/*`, gated by `packages/db/src/gateway/routing.ts`):
   - `GET /api/experimental/agent-cli-runner/status` (`agent.read`)
   - `POST /api/experimental/agent-cli-runner/auth/snapshot` (`tenant.manage`)
   - `POST /api/experimental/agent-cli-runner/auth/logout` (`tenant.manage`)
   - `WS /api/experimental/agent-cli-runner/:profile/login` (`tenant.manage`)
   - `WS /api/experimental/agent-cli-runner/:profile/pty` (`agent.prompt`)
   - `WS /api/experimental/agent-cli-runner/tunnel` (`tenant.manage`)
2. **Proxying CLI execution through the user's computer**:
   - The desktop app opens the outbound tunnel (`packages/desktop/src/cli_tunnel.blood`) and answers the requests of `AgentCliRunnerDO` with the CLIs and logins on that computer. Without a tunnel, `AgentCliRunnerDO` uses the space's Cloudflare Container.
