# Services

Independently deployed backend services for Build with Friends live here. Shared TypeScript libraries and native Blood clients live in `packages/`.

## Cloudflare Workers (TypeScript)

Deployed via `bwf deploy` / `bun run deploy:services` (which runs `packages/db` Drizzle Postgres migrations first for DB-backed Workers):

| Service                                  | Worker                 | DB-Backed | Purpose                                                                  |
| :--------------------------------------- | :--------------------- | :-------: | :----------------------------------------------------------------------- |
| [`api`](./api)                           | `bwf-edge-gateway`     |    Yes    | Edge gateway, REST/WebSocket API, and request routing (`app.bwf.chat`)   |
| [`auth`](./auth)                         | `bwf-auth`             |    Yes    | 6-digit email sign-in, session tokens, and OAuth flows (`auth.bwf.chat`) |
| [`chat`](./chat)                         | `bwf-tenant-social`    |    Yes    | Tenant social state, spaces, channels, and messages                      |
| [`ai`](./ai)                             | `bwf-tenant-opencode`  |    No     | Server-backed tenant AI/OpenCode runtime and sessions                    |
| [`users`](./users)                       | `bwf-user-hub`         |    No     | User profile and cross-space hub Durable Objects                         |
| [`app-sandbox`](./app-sandbox)           | `bwf-app-sandbox`      |    No     | Container-backed sandbox Worker for hosted live apps (`Dockerfile`)      |
| [`agent-cli-runner`](./agent-cli-runner) | `bwf-agent-cli-runner` |    No     | Container-backed proxy Worker for agent CLI runners (`Dockerfile`)       |
| [`braid-gate`](./braid-gate)             | `bwf-braid-gate`       |    No     | Scheduled merge-gate Worker for Braid CI receipts and landings           |
| [`qa-mailbox`](./qa-mailbox)             | `bwf-qa-mailbox`       |    No     | QA email verification mailbox Durable Object (`qa-mailbox.bwf.chat`)     |

These directories are Bun workspaces. Run package commands (`bun test`, `bun typecheck`) from each service's directory. Repository-wide Turbo commands discover them through `services/*`.

## Native Services (Blood)

Members of the root [`workspace.blood`](../workspace.blood):

| Service                    | Runtime             | Purpose                                                                           |
| :------------------------- | :------------------ | :-------------------------------------------------------------------------------- |
| [`voice`](./voice)         | Fly.io (`fly.toml`) | Signaling gateway, edge UDP SFU, `:443` TURN fallback, and 3-rate AI voice bridge |
| [`braid-hub`](./braid-hub) | Local / Braid host  | Read-only Braid dashboard and agent API for observing runs and locks              |
