---
name: unit-tests
description: Use when writing, reviewing, speeding up, or fixing a flaky `bun test` unit test in any BWF TypeScript package (`packages/{schema,protocol,core,client}`) or Cloudflare Worker service (`services/{api,auth,chat,users,ai,app-sandbox,agent-cli-runner,braid-gate}`). Also use when a test times out, flakes under load, adds HTTP cassettes for third-party APIs, or adds a new package's test task to `turbo.json`. For stateful concurrency, Durable Object ordering, restart recovery, or property-based tests, use the `tear` skill instead.
---

# Fast, Reliable Unit Tests

CI runs `bun turbo test --affected --concurrency=3` on 4-vCPU Linux runners (`.github/workflows/check-test.yml`), so each suite shares the CPU with two others. Most slow or flaky unit tests wait on real time, spawn too many processes, leak module state across files, or assert wall-clock speed.

Read these first; this skill does not repeat them:

- Root `AGENTS.md`: the Testing & Checks and Core Invariants sections.
- `docs/testing.md`: choosing between `bun test`, `@anomaly/tear` (MBT, `@anomaly/tear-cloudflare`, PBT), HTTP cassettes, Blood `pkg/verify`, and real-app verification.
- `.agents/skills/tear/SKILL.md`: stateful concurrency, Durable Objects, restart models, and property tests.
- `.agents/skills/effect/SKILL.md`: Effect v4 layers and test helpers.
- `packages/desktop/AGENTS.md`: Build with Friends Desktop in `packages/desktop` (Blood) has no automated UI tests by policy.

## Know the budget

- Bun's default per-test timeout is `5000ms`. Every BWF TS package and service runs `bun test --only-failures` with that 5s default.
- A per-test timeout loosens the budget only when it exceeds `5000ms`, and must carry a short comment naming the real work that requires it (`{ timeout: 10_000 }`).
- Never absorb a sleep, poll, or production retry interval with a larger timeout or `--retry`; remove or control the wait.
- Confirm every new test fails before the fix. Do not blindly rewrite a broken existing test to pass: fix regressions, flag unintentional behavioral changes, update only when the contract changed, or delete if obsolete.

## Control time; do not wait for it

- **Effect code:** Control time with Effect's `TestClock` and `Clock`, never real `Bun.sleep(...)` or `Date.now() + ...` in product code. Read time through `Clock`, wait with `Effect.sleep` or `Schedule`, and run nested effects with the caller's context (`Effect.runPromiseWith(context)` rather than bare `Effect.runPromise`, which escapes onto the real clock).
- **Fork, then adjust:** When testing Effect timeouts or retries under `TestClock`, fork with `Effect.forkChild({ startImmediately: true })` (or synchronize via a `Deferred` + `Effect.yieldNow`) before calling `TestClock.adjust`, so the sleep is registered before the clock moves.
- **Real I/O needs the live clock:** Under `TestClock`, time only moves when the test adjusts it, so timeouts waiting on real sockets, child processes, or file events never fire. Use the live clock for real I/O, or inject a dedicated `Clock` for the component whose deadline is under test.
- **Non-Effect code** (`packages/client`, plain Workers/DO helpers): Use `jest.useFakeTimers()` and `setSystemTime` from `bun:test`, restored in `afterEach`. Advance timers with `jest.advanceTimersToNextTimer()` or `jest.runOnlyPendingTimers()`, never small fixed-step loops.
- **Shorten production durations via options:** Prefer real product options (e.g. `reconnectDelayMs`, `heartbeatIntervalMs`, `pongTimeoutMs` in `packages/client/src/user-hub.ts` and `space-sockets.ts`) over waiting out multi-second production constants.

## Real-time waits: deadlines, not attempt counts

- When a test must wait on real async I/O, bound the poll in milliseconds with a generous deadline and return as soon as the condition holds.
- Never write attempt-count loops (`for (let i = 0; i < 100; i++) await Bun.sleep(10)`): they hide a tiny budget that shrinks under CI load.
- Poll for every piece of state you assert afterwards, and release child steps via explicit signals rather than fixed sleeps.

## Do not assert wall-clock speed

- Never assert `performance.now() - startedAt < N` in unit tests; loaded runners turn tight timings into flakes.
- Count operations, or construct an input whose complexity regression trips the test timeout if an optimization breaks.

## Keep files independent without `--isolate`

- Each package suite runs all its test files in one Bun process with one module registry, so state leaks between files.
- **Never use `mock.module`** — it leaks across files. Passing `--isolate` or bare `--parallel` (which implies `--isolate`) to work around leaks slows suites 3–4×.
- In Effect packages, provide test dependencies through explicit `Layer`s. In non-Effect packages and Workers/DOs, drive the real module and inject only through parameters or bindings the code already takes (`SqlStorageAdapter`, `fetch`, `createWebSocket`, env bindings).
- Clean up temp dirs, SQLite handles, servers, env vars, timers, and `setSystemTime()` in `afterEach` or `await using`.
- Always use `import type` for type-only imports so test files do not pull heavy runtime graphs into the shared registry.

## HTTP cassettes (third-party APIs)

For external integrations where real wire formats matter (Linear, GitHub App/webhooks, email/browser brokers), use `openCassette(...)` from `packages/core/test/lib/cassette.ts` with JSON fixtures in `packages/core/test/fixtures/cassettes/` (see `packages/core/test/cassettes.test.ts`):

- Replay recorded HTTP exchanges from JSON fixtures by default in `bun test` (zero API keys, zero network in CI; `CI=true` forces replay-only mode).
- Record locally by unsetting `CI` and running with `RECORD=true` plus credentials. Re-record only the single cassette you are changing.
- `openCassette` scrubs auth/cookie headers and GitHub/Linear/Bearer token patterns automatically before writing JSON to disk. Verify `git diff` touches only the intended cassette.
- Do not use cassettes for timing races or stream cuts — use Tear fake services (`.agents/skills/tear/SKILL.md`).

## Turbo test tasks

- `bun turbo test` runs every workspace package/service with a `test` script via the generic `test` task in `turbo.json` (`"dependsOn": ["transit"], "outputs": []`).
- A package with `*.test.ts` files but no `test` script never runs in CI. Add `"test": "bun test --only-failures"` and verify with `bun turbo test --dry=json`.
- `transit` folds a package's entire workspace dependency closure into the test hash. Never import test helpers from a package outside your workspace dependency closure, or Turbo can replay a stale pass.
- Workspace packages export TypeScript sources (`"./*": "./src/*.ts"`), so tests never depend on `dist/` builds.

## When to reach for Tear instead

Do not write large unit tests to simulate concurrency, retries, eviction, or multi-step state machines:

- **Stateful concurrency, Durable Objects, WebSocket/sync races, restarts:** Use `@anomaly/tear` (`*.tear.ts` or `@anomaly/tear-cloudflare` `*.system.ts`) — see `.agents/skills/tear/SKILL.md`.
- **Parsers, codecs, fractional indexing, scoring, RBAC laws:** Use `@anomaly/tear/pbt/bun` (`propTest`) inside `bun test`.

## Before you land

Run from the package or service directory (never repo root):

- [ ] `bun test <file> --rerun-each 10 --randomize` passes every time (reproduce any order-dependent failure with `--seed=<n>`).
- [ ] Grep your diff for `Bun.sleep(`, `setTimeout(`, `Date.now() +`, `performance.now()`, bare `Effect.runPromise(` inside Effect services, `mock.module`, and hardcoded ports.
- [ ] If you added a new package/service suite, confirm `bun turbo test --dry=json` includes `@bwf/<pkg>#test`.
- [ ] Run the full gate once before `bwf land`: `bun run check`, `bun run lint:effect-simplifications`, and `bwf check hygiene`.
