# Project Map

## Surfaces

| Surface             | Kind                                                          | Entry                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop app         | Native Blood UI                                               | `packages/desktop/app` (`--inspect-socket`, `--headless-render`)                                                                                                                               |
| BWF CLI             | Blood CLI                                                     | `bwf` (`packages/cli`)                                                                                                                                                                         |
| Agent harness       | Bun CLI                                                       | `bun run agent` (`script/agent/cli.ts`)                                                                                                                                                        |
| Auth API            | Worker (`services/auth`)                                      | `/authorize`, `/email/code`, `/email/verify`, `/token`, `/.well-known/*`                                                                                                                       |
| Gateway API         | Worker (`services/api`)                                       | `/api/tenants`, `/t/:id/social/*`, `/t/:id/opencode/*`, `/u/*`, `/api/mcp`, `/api/secrets`, `/api/account/emails`, `/api/telemetry`, `/api/voice/transcribe`, `/invite/:token`                 |
| Chat / Social DO    | Worker (`services/chat`)                                      | Spaces, channels, messages, projects, issues, attention, handoffs, outbound queue, Linear sync, media                                                                                          |
| User Hub DO         | Worker (`services/users`)                                     | Cross-space state, `/u/state`, `/u/ws`, personal attention, personal connectors                                                                                                                |
| AI / Coordinator DO | Worker (`services/ai`)                                        | Agent sessions, threads, decisions, memory                                                                                                                                                     |
| Voice               | Blood servers (`services/voice`)                              | Signaling WS (`:7880`), UDP SFU (`:50000`), admin (`:50080`)                                                                                                                                   |
| Sandboxes           | Workers (`services/app-sandbox`, `services/agent-cli-runner`) | Hosted app containers, CLI runner proxy                                                                                                                                                        |
| Scheduled jobs      | DO alarms & cron                                              | `TenantSocialDO.alarm` (10s outbound undo + decision expiry), `UserHubDO.alarm`, `TenantOpenCodeDO.alarm`, `EmailCodeDO.alarm` (code expiry), `BraidGateDO.alarm` + `services/braid-gate` cron |

## People

| Name         | Role / State                     | Space                 |
| ------------ | -------------------------------- | --------------------- |
| `owner`      | `owner`                          | Acme Labs             |
| `admin`      | `admin`                          | Acme Labs             |
| `member`     | `member`                         | Acme Labs             |
| `viewer`     | `viewer` (read-only)             | Acme Labs             |
| `invited`    | pending email invite             | Acme Labs             |
| `removed`    | former member, removed           | none                  |
| `link_guest` | holds private invite link only   | none until accepted   |
| `dual`       | `member` in 2 spaces             | Acme Labs + Beta Corp |
| `outsider`   | `owner` of another space         | Beta Corp only        |
| `signed_out` | unauthenticated                  | none                  |
| `agent_bot`  | scoped MCP token (`bwf_agent_*`) | Acme Labs             |

## Situations

- **Data states:** `empty`, `seeded`, `large`, `messy`
- **Network:** `online`, `offline`
- **Theme:** `dark`, `light`
- **Window sizes:** `compact` (`900x640`), `default` (`1280x800`), `wide` (`1600x960`)
- **Locales (18):** `en`, `zh`, `zht`, `ko`, `de`, `es`, `fr`, `it`, `da`, `ja`, `pl`, `ru`, `uk`, `ar` (RTL), `no`, `br`, `th`, `tr`
- **Billing / trial:** `n/a` (no billing or subscription tiers in product)
- **Invalid combos (refused):** `signed_out` + space role, `offline` + live sync expectation, unknown locale/theme/size

## Outside Services

| Service                           | Direction                           | Outcomes / Faults                                                                                                    |
| --------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Email (Cloudflare Email Sending)  | Outbound (codes, invites)           | `ok`, `fail`, `delay`; local readable mailbox                                                                        |
| Google OAuth                      | Outbound (`userinfo`)               | `ok`, `unverified`, `refuse`, `down`                                                                                 |
| GitHub App                        | Outbound API + inbound webhooks     | `ok`, `refuse`, `rate_limit`, `down`, `lost_response`; webhooks `ok`, `late`, `duplicate`, `out_of_order`, `bad_sig` |
| Linear                            | Outbound GraphQL + OAuth            | `ok`, `refuse`, `delay`, `down`, `lost_response`                                                                     |
| Triage LLM                        | Outbound `/v1/chat/completions`     | `ok`, `malformed_json`, `timeout`, `down`                                                                            |
| Voice STT                         | Outbound `/v1/audio/transcriptions` | `ok`, `bad_audio`, `timeout`, `down`                                                                                 |
| Braid Hub (`braid` mock provider) | Outbound REST                       | `ok`, `down`                                                                                                         |

## Invariants

1. **Tenant isolation:** `outsider` and `removed` never read or mutate Acme Labs data (always `403` or `404`).
2. **RBAC:** `viewer` reads Acme Labs data and gets `403` on all writes (messages, issues, projects, invites, settings, outbound confirm).
3. **Auth boundary:** `signed_out` gets `401` on all non-public routes.
4. **CAS monotonicity:** Issue and memory updates with stale `expectedVersion` return `409 Conflict`; concurrent writes never silently overwrite.
5. **Idempotency:** Retrying `dedup_key` attention items or duplicate webhooks produces one record, not duplicates.
6. **Sync consistency:** Server state and desktop SQLite/UI agree after writes and reconnects.
7. **PII hygiene:** Logs and recordings never contain raw auth tokens, 6-digit codes, passwords, or private invite secrets.
8. **Offline default:** Local runs never send real emails, webhooks, or API calls to production hosts.

## Journeys (ranked by harm)

1. **J1 — Auth & Space Isolation:** Sign in via 6-digit code, verify wrong/expired code fails, confirm `outsider` and `removed` are blocked.
2. **J2 — Multiplayer Space Collaboration (thin-slice primary):** `owner` creates channel/project/issue/message → `member` sees it and replies/updates → `viewer` sees it and is denied write → desktop app + API + inbox agree.
3. **J3 — Invite & Membership Lifecycle:** `owner` invites `invited` and creates link for `link_guest` → invite email lands in local inbox → acceptance grants access → removal revokes access immediately.
4. **J4 — Issue CAS & Concurrent Edits:** Two actors update the same issue at once → one succeeds, second gets `409` and recovers without losing edits.
5. **J5 — MCP & Attention Inbox Flow:** External agent (`agent_bot`) posts decision via `/api/mcp` → human resolves → outbound 10s undo window / alarm fires.
6. **J6 — Desktop Offline / Reconnect Recovery:** Desktop goes offline, returns online, resyncs without losing state or logging errors.
