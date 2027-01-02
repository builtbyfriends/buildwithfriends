# Testing & Verification

Choose the lightest layer that directly exercises the behavior at risk. Unit tests, Tear models, and cassettes prove invariants and catch regressions; **real verification** for user-facing features still requires running the real app or service with evidence (see [`docs/agent-process.md`](agent-process.md)).

## Choosing a layer

| What is at risk                                                                                                   | Use                                                                                    | Runs as                                                          |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Single function, validation, sequential CRUD, pinned regression                                                   | **Unit test** (`bun:test`, opt-in)                                                     | `bun test --only-failures` from package/service dir              |
| Pure function, parser, codec, ordering, scoring, RBAC rules                                                       | **Property test** (`@anomaly/tear/pbt/bun`)                                            | `bun test` inside existing suite                                 |
| Stateful service, sync engine, client socket, Effect fiber race, restart recovery                                 | **Model test** (`*.tear.ts`, `@anomaly/tear/mbt` + `@anomaly/tear/host/effect`)        | `bunx --bun tear test <file>`                                    |
| Cloudflare Worker + Durable Objects (gates, SQLite, alarms, hibernating WebSockets, eviction) + external HTTP/SSE | **Deterministic system** (`*.system.ts`, `@anomaly/tear-cloudflare`)                   | `bunx --bun tear test <file>`                                    |
| Real third-party wire formats (Linear, GitHub, email/browser brokers)                                             | **HTTP cassette** (`RECORD=true` locally, replay-only in CI)                           | `bun test`                                                       |
| Blood libraries, state machines (`daemon`, `braid`), voice network sim                                            | **`blood test` / `pkg/verify` / voice sim**                                            | `blood test` / `packages/voice/tools/check.sh`                   |
| Desktop UI (`packages/desktop`)                                                                                   | **No automated UI tests** — offscreen real-app run + dark-mode `.mp4` / PNG proof      | `bun script/film.ts` / `bwf-local` / `--motion-trace`            |
| Staging, perf, marketing & live multiplayer UX                                                                    | **Seeded `open-games` space + agent-driven personas** ([guide](open-games-staging.md)) | `bwf staging setup` / `bwf staging simulate` / `bwf staging act` |

## Operating cadence

| Layer                                                             | When to **run**                                                                                                                                                                        | When to **update**                                                                                                                                                      | When/how it is **checked**                                                                                                                                 |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Unit tests & Tear PBTs (`bun test`)**                           | Locally while editing a touched package (`cd <pkg> && bun test`) and before `bwf land`.                                                                                                | When a public contract, schema, or algorithm changes — or to pin a shrunk regression (`tear export --pins --runner bun`). Never blindly rewrite a broken test.          | Automatically in `.github/workflows/check-test.yml` (`bun turbo test --affected --concurrency=3`).                                                         |
| **Tear DO / Model tests (`test:tear`)**                           | Locally after touching a DO, sync engine, alarm, or state machine (`cd <svc> && bun run test:tear`). Run `test:tear:long` (10m fuzz) before risky refactors or periodically on demand. | Whenever you add a DO action/endpoint, change an invariant, or hit a production race (add the invariant/action and watch it fail **before** fixing the bug).            | Automatically in `.github/workflows/check-test.yml` (`bun turbo test:tear --affected --concurrency=2`, fixed seed `--runs 25 --seed 1 --schedule random`). |
| **HTTP cassettes (`openCassette`)**                               | Automatically on every `bun test` run (replay-only, zero network, zero API keys).                                                                                                      | Only when an external API client changes (Linear, GitHub) or a 3P wire format drifts — re-record **only that single scenario** locally with `RECORD=true` (`CI` unset). | CI runs replay-only (`CI=true` disables recording) and fails on unexpected or unused requests; verify `git diff` has no leaked tokens.                     |
| **Testing docs & skills (`docs/testing.md`, `.agents/skills/*`)** | Read by agents before writing TS, unit tests, or Tear models.                                                                                                                          | In the **same change** whenever you add a test helper, change a Tear/CI pattern, or hit a snag future agents shouldn't repeat.                                          | `bwf check hygiene` enforces `AGENTS.md` ≤ 8 KiB, zero `file:line` refs, and no expired `compat:` shims.                                                   |

## TypeScript & Cloudflare services

Workspace TS packages (`packages/{schema,protocol,core,db,client,i18n,terces}`) and Workers (`services/{api,auth,chat,users,ai,app-sandbox,agent-cli-runner,braid-gate,qa-mailbox}`) run under Bun.

- **Opt-in unit tests:** Skip permanent unit tests for routine changes unless asked or clearly warranted (security/auth boundary, durable state, public contract). Verify day-to-day edits by running the code or throwaway `bun -e` scripts.
- **Never run from repo root:** Root `bun test` exits non-zero by design. Run from the package or service directory (for example, `cd services/api && bun test`).
- **Prove it fails first:** Confirm every new unit test, property, or Tear check fails against the bug before keeping it. Avoid mocks (`globalThis.*` only as a last resort); never use `mock.module`.
- **Read the matching skill first:**
  - `.agents/skills/unit-tests/SKILL.md` — `bun test` timeouts, `TestClock` / fake timers, isolation, Turbo `transit` hashing, and CI triage.
  - `.agents/skills/tear/SKILL.md` — writing Tear models, deterministic Cloudflare systems, and property tests.
  - `.agents/skills/effect/SKILL.md` — Effect v4 layers and test helpers.

### Tear models & deterministic Cloudflare systems

Prefer `@anomaly/tear` over large unit tests for stateful concurrency, restart recovery, and Durable Object ordering bugs.

- **Start small (Pass 1):** One target, 2–4 actions, 1–2 named invariants, `maxSteps` ~10. Plant a bug, confirm the failure shrinks and replays with its `tpbt1_` token, revert, then expand only if needed.
- **Composable models:** For complex domains, follow `opencode`'s pattern: keep a shared `harness.ts` (persistent migrated SQLite surviving simulated restarts, deterministic clock, isolated tmpdir) and layer `<domain>.simple.tear.ts` → `<domain>.detailed.tear.ts`.
- **Cloudflare Workers & DOs (`@anomaly/tear-cloudflare`):** BWF uses `cloudflare.config.ts` instead of `wrangler.toml`, so configure `cloudflare({ main: new URL(...), bindings: [{ name, className }] })` directly (see `services/{auth,users,braid-gate,chat}/test/*.system.ts`). `@anomaly/tear-cloudflare` emulates Workers, Durable Objects (SQLite & KV storage, `blockConcurrencyWhile` input gates, output gates, alarms, hibernating WebSockets, eviction/`ctx.abort`), D1, KV, Queues, and `waitUntil`. Bindings not yet emulated (**R2**, **Hyperdrive/Postgres**, **Cloudflare Containers**, **Workers AI**, **Artifacts**) stay behind thin injected interfaces or fake HTTP services.
- **Concurrency:** Use `concurrency: 2` on local `*.tear.ts` hosts. Multi-node `*.system.ts` tests run one action per step and explore gate/message interleavings with `--schedule random`.
- **Scripts & replay:** Wire model suites as `test:tear` (fixed seed, fast CI budget, e.g. `--runs 25 --seed 1 --schedule random`) and `test:tear:long` (extended fuzzing, e.g. `--time 10m --runs 1000000 --schedule random --progress`). Pin and export shrunk failures into permanent `bun test` regressions with `tear pin` and `tear export --pins --runner bun`.

```sh
bunx --bun tear test <file.tear.ts|file.system.ts> --runs 25 --seed 1 --schedule random
bunx --bun tear test <file> --replay <tpbt1_token> --twice
bunx --bun tear pin <file> <tpbt1_token>
bunx --bun tear export --pins --runner bun
```

### HTTP cassettes (third-party APIs)

Use `openCassette(...)` from `packages/core/test/lib/cassette.ts` with JSON fixtures in `packages/core/test/fixtures/cassettes/` (see `packages/core/test/cassettes.test.ts`) for external integrations whose real wire formats matter (Linear GraphQL, GitHub App/webhooks, email and browser brokers). Do not record LLM provider wire protocols we already consume through `@opencode/ai`.

- **Replay by default:** Cassettes replay deterministically in `bun test` with zero API keys and zero network access. `CI=true` forces replay-only mode.
- **Record locally only:** Unset `CI` and run with `RECORD=true` plus the required credentials. Re-record only the single scenario you are changing.
- **Scrub before committing:** `openCassette` strips auth/cookie headers and GitHub/Linear/Bearer token patterns automatically before writing JSON fixtures. Verify `git diff` touches only the intended cassette.
- **Pair with Tear:** Use cassettes for real wire-format fidelity; use Tear fake services for mid-stream cuts, reordering, and fault injection.

## Blood packages

Blood packages (`packages/{desktop,seven,voice,daemon,braid,cli,i18n/blood}`, `services/{braid-hub,voice}`) follow `.agents/skills/blood/SKILL.md`:

- **Inner loop:** Edit and run `blood test` in the package directory.
- **Exhaustive state-machine models (`pkg/verify`):** `packages/daemon/src/model_tests.blood` (sync, access-epoch revocation, restart, voice-socket pinning) and `packages/braid/src/model_tests.blood` (release train, `lkgr` monotonicity, quarantine/HIL).
- **Deterministic voice simulation:** `packages/voice/src/sim_tests.blood` (50-bot loss/jitter/reordering/NAT-rebind/SFU-migration sim); check via `packages/voice/tools/check.sh`.
- **Desktop (`packages/desktop`):** Matches `opencode`'s **No tests** rule — do not add automated UI tests or checks in `packages/desktop/src/checks.blood`. Verify by building `./app` (`CWD=packages/desktop`), driving it offscreen against `script/dev-backend.sh`, inspecting `./app --motion-trace`, and capturing dark-mode `.mp4` / PNG proof via `bun script/film.ts`, which fails on any error in the app’s log. `./app --check-storage` checks the app’s database; `bwf land` and the Mac release run it.

## Static checks & CI

Iterate fast; run the full gate once before landing via `bwf land`:

| Command                                                          | What it checks                                                                                  |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `bun run check`                                                  | `oxlint` + `ast-grep` + `bun turbo typecheck`                                                   |
| `bun run typecheck:tsc`                                          | Official TypeScript compiler (`@typescript/native`; source of truth if `bun check` disagrees)   |
| `bun run lint:effect-simplifications`                            | Effect `ast-grep` rules (`bun run test:effect-simplification-rules` tests the rules themselves) |
| `bun run lint:changed`                                           | Changed-file `oxlint` (`@cloudflare/oxlint-config`) diagnostics                                 |
| `bwf check hygiene`                                              | `AGENTS.md` ≤ 8 KiB, zero `file:line` refs, expired `compat:` shims, Blood file-size audit      |
| `blood check` / `blood lint` / `blood build desktop.main -o app` | Blood type/ownership, dead-code/lexicon lints, desktop binary build                             |
| `packages/voice/tools/check.sh`                                  | Pure Blood (`caps: []`) voice check and deterministic sim                                       |

CI (`.github/workflows/check.yml` and `.github/workflows/check-test.yml`) runs lint, `typecheck:tsc`, Effect simplification rule tests, `bun turbo test --affected --concurrency=3`, and `bun turbo test:tear --affected --concurrency=2` on 4-vCPU Linux runners. Every change lands through **Braid** (`bwf land`) with local Tier-1 CI receipts and `Proof:` evidence.
