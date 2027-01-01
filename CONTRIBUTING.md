# Contributing to Build with Friends

The changes most likely to be accepted are:

- Bug fixes
- Multiplayer, voice, and agent-workflow improvements
- Environment-specific fixes
- Performance and reliability improvements
- Documentation improvements

Major UI and core product features require design review before implementation. If you are unsure whether a change fits, ask a maintainer before starting.

## Development

Build with Friends requires the Bun version in the `packageManager` field of [`package.json`](./package.json) (or newer) and [Blood](https://github.com/anomalyco/blood) `v0.0.28` (`blood toolchain default 0.0.28`).

```bash
bun install
```

### Desktop App (Blood)

For the Blood desktop app in [`packages/desktop`](./packages/desktop), always run Blood commands with `packages/desktop` as the working directory because the binary loads `assets/` from there:

```bash
cd packages/desktop
blood toolchain default 0.0.28
blood build desktop.main -o app
./app
```

Or run the root wrapper:

```bash
bun run dev:desktop
```

To use the desktop app on local backend services instead of `auth.bwf.chat` and `app.bwf.chat`, with no inbox needed to sign in:

```bash
script/dev-backend.sh        # start auth, gateway, user hub, social and bots; Ctrl+C stops them
script/dev-backend.sh app    # in another terminal: open the built app on them
script/dev-backend.sh code   # print the sign-in code the app asks for
```

### Backend Services (Cloudflare Workers)

Each Cloudflare Worker service under `services/` runs locally with `cf dev`:

```bash
cd services/api && bun run dev
```

### Packages & Services

- `packages/desktop`: native Blood (`v0.0.28`) desktop client using Blood's `ui` package and Seven Years
- `packages/voice`: shared Blood voice library (wire codecs, typed effect interfaces, deterministic virtual-clock simulator)
- `packages/schema`: shared domain models, branded identifiers, validation schemas, and typed errors (`@bwf/schema`)
- `packages/protocol`: public HTTP API definitions and wire schemas (`@bwf/protocol`)
- `packages/core`: domain services, Drizzle/Postgres Control Plane persistence, and gateway policy logic (`@bwf/core`)
- `packages/client`: typed TypeScript client (`@bwf/client`)
- `services/api`: public Cloudflare Worker ingress, auth verification, RBAC, and preview proxy (`@bwf/api`)
- `services/auth`: OpenAuth Cloudflare Worker issuing 6-digit email sign-in codes and tokens (`@bwf/auth`)
- `services/ai`: per-space OpenCode Durable Object host (`@bwf/ai`)
- `services/chat`: per-space social Durable Object for chat, presence, and voice rosters (`@bwf/chat`)
- `services/users`: per-user Durable Object hub (`@bwf/users`)
- `services/app-sandbox`: per-build-channel sandbox Durable Object and Cloudflare Container (`@bwf/app-sandbox`)
- `services/agent-cli-runner`: on-demand CLI runner Durable Object/container and desktop tunnel (`@bwf/agent-cli-runner`)

### Checks and Verification

Compile hygiene (linting, typechecking, and unit tests) is a prerequisite, not end-to-end verification.

For TypeScript packages and services, run typechecks and tests from the affected package directory rather than the repository root (or run `bun run check` / `bun run typecheck:tsc` from the root before merging):

```bash
cd packages/core
bun run test
bun typecheck
```

For `packages/desktop` (Blood), there are **no automated UI tests by policy** (_"Application code is truth"_). Do not add new checks to `packages/desktop/src/checks.blood`. Verify desktop changes by driving the built `./app` end-to-end against the real backend and inspecting screenshots (PNG) and recordings (`.mp4`) — see [`packages/desktop/AGENTS.md`](./packages/desktop/AGENTS.md) and [`docs/agent-process.md`](./docs/agent-process.md).

For `packages/voice` (Blood), run:

```bash
packages/voice/tools/check.sh
```

Follow the repository style guide in [`AGENTS.md`](./AGENTS.md) and package-specific instructions in nearby `AGENTS.md` files.

## Merging

There are no pull requests and no staging or test environments. Changes merge straight to `main`, and service changes deploy to production from there.

- Keep each change small and focused.
- Check whether the functionality already exists.
- Use the feature before merging and keep the evidence: screenshots or video for UI, live logs for logic and backend changes.
- Show the evidence and get sign-off before merging.

### Use Conventional Commit Messages

Use `type(scope): summary`. Supported types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. The scope is optional and must be a single `[a-zA-Z0-9-]+` package or area name.

Examples:

- `docs: update contributing guide`
- `fix(desktop): simplify channel switcher styling`
- `feat(app-sandbox): support repo cloning`

## Issues

Bug reports and feature requests must use their issue templates (blank issues are disabled). Keep reports concise with concrete reproduction steps and screenshots or logs where relevant.
