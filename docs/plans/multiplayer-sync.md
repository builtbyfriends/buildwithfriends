# Multiplayer Sync Architecture

One sync design keeps chat, presence, voice rosters, notifications, channels, Build sessions, invitations, space changes, Coordinator, the task board, and shared memory consistent across clients. The desktop implementation lives in `packages/desktop/src`; TypeScript services own authorization and authoritative data.

## How Cloudflare handles a change

1. The Auth Worker (`services/auth`) exchanges a one-time email code and PKCE proof for access and refresh tokens. The desktop sends its access token to `services/api`, which verifies the issuer, looks up membership in Postgres via Hyperdrive (with query caching disabled), and replaces client-supplied actor headers with verified identity.
2. One `UserHubDO` per user pushes account changes over `/u/ws`. The desktop reads `/u/state` on every open/reconnect before resuming from its epoch and sequence.
3. Each space has a `TenantSocialDO` (`services/chat`). Writes check RBAC, commit to SQLite (an `AFTER INSERT` trigger assigns monotonic `sync_seq`), and broadcast over hibernatable WebSockets. Presence and voice rosters come from socket state; voice media travels separately.
4. Contiguous socket deliveries are batched, validated against scope/sequence, and committed with the checkpoint in desktop SQLite. Gaps, epoch changes, or reconnects trigger an authorized HTTP read. Retained send IDs make retries idempotent.
5. Each space has a `TenantOpenCodeDO` (`services/ai`) for Build, Coordinator, and thread sessions. SSE streams carry live text and trigger confirmed reads. Responses above 4 MiB stream without an ETag; conditional reads resume once a verified ETag is returned.
6. Before downgrading a member to viewer or removing them, Social restricts/pauses sockets, OpenCode closes event streams on removal, and both hold new admissions for up to 60s until the Postgres transaction commits or aborts. Reopening cached history from disk always requires fresh authorization.

**Operational cost.** The selected space gets priority within 8 Social sockets (`sync.check` every ~30s while idle). Beyond the live socket budget, `/social/heads` polls at most once per second across the account (≥ 15s between visits to a space).

## Design invariants

- **Local SQLite (`bsqlite`, `packages/desktop/src/replica.blood`):** Lives under `buildwithfriends/sync` in the OS state dir, scoped by gateway, issuer, and email. A single writer commits confirmed windows and cursors atomically (retaining up to 32 windows) plus a `pending_outbox` table for durable outbound retries. Sign-out deletes the file; membership removal purges affected rows and compacts with a crash-safe cleanup marker.
- **Bounds:** Chat windows hold up to 2,048 messages / ~4 MiB server cap (~8 MiB local). Unsequenced legacy channels return `firstID` so backward pagination still works.
- **Transport:** `live.blood` uses Blood's HTTP WebSocket codec over `secure.blood` (macOS CFStream system TLS; `openssl s_client` elsewhere or with `SSL_CERT_FILE`). HTTP uses `curl` with credentials over stdin.
- **Conflicts & streaming:** Board card moves and memory writes use optimistic locking (`expectedVersion`, HTTP 409 on conflict). Unfinished assistant messages stay in memory and do not overwrite confirmed SQLite pages. The [OpenCode patch](../../patches/@opencode%2Fcore@2.7.0.patch) batches SQLite queries within Cloudflare's 100-bind-parameter limit.
- **Auth KV:** `services/auth` pads short-lived grants to KV's minimum TTL while enforcing the original deadline on reads, and batches issuer key reads up to 100 keys per KV request.

## Optimistic UI & recovery

- Chat, Build, Coordinator, and thread sends clear the composer immediately with a unique client receipt; timeouts expose Retry (reusing the same ID) and Dismiss.
- Edits, deletes, and reactions apply optimistically and roll back on disconnect, rejection, or 12s timeout. Board moves and memory saves roll back or prompt reload on HTTP 409.
- Attention Inbox actions require a daemon matching the signed-in user and gateway, reapplying outstanding actions over confirmed snapshots and rolling back rejections.

## Local verification

From `packages/desktop` (after `bun install` at repo root; on Linux see [Linux builds](../../packages/desktop/README.md#linux-builds)):

```sh
bwf check desktop
blood build desktop.main --release -o app
blood build desktop.sync_checks.main --release -o sync-checks
captures=$(mktemp -d)
./app --headless-render "$captures/shared.png" --frames 600 --show dark shared-load
```

`sync-checks` drives Miniflare (gateway, Social, UserHub, OpenCode; `--postgres` enables disposable local Postgres + Hyperdrive), temporary TLS certs, reconnect/fault injection, revocation cleanup, and 12-client convergence bursts.

## Rollback

Drain desktop clients before reverting `services/api`, then roll back affected Durable Object owners after draining/expiring membership holds. Preserve additive Social columns, the sequence trigger, and existing history. Never restore cached grants as a fallback.
