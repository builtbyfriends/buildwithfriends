# Verification & Landing Process

Process rules for agents working in `buildwithfriends`. See [`AGENTS.md`](../AGENTS.md) for repo rules, [`docs/testing.md`](testing.md) for test layers, and [`docs/braid.md`](braid.md) for landing via Braid.

## Core principles

- **Compile hygiene ≠ verification:** Linting, typechecking, builds, and unit tests are prerequisites. Verification means running the real app or service against real traffic and capturing evidence.
- **Application code is truth:** Never fake missing routes, stub handlers, or add unit-style UI tests to `packages/desktop/src/checks.blood`.
- **Multiplayer by default:** Back every feature with real server/sync/SFU state visible to space members; no single-player shortcuts.
- **Living docs:** Update specs, [`docs/plans/tenant-architecture.md`](plans/tenant-architecture.md), and [`docs/topology.html`](topology.html) whenever implementation reveals a better design.
- **No PRs / no direct GitHub pushes:** Land via `bwf land` (Braid + Cloudflare Artifacts) with local Tier-1 receipts and `Proof:` evidence.

## Workflow

1. **Ground scope:** Read the task/spec and query live symbols (`blood map <dir> --docs`, `blood show --sig --callers <sym>`, `docs/topology.html`). If a required backend route or dependency is missing, stop and escalate instead of stubbing.
2. **Work on a clean branch:** Branch from latest `origin/main` (max 3 hyphenated words, no slashes/prefixes) and stay within scope.
3. **Implement real wiring:** Delete replaced code in the same change; no legacy shims without `compat: expires: YYYY-MM-DD (#issue)`.
4. **Run compile hygiene once:**
   - Blood: `blood check`, `blood lint`, `blood build desktop.main -o app` (from `packages/desktop`), `packages/voice/tools/check.sh` if voice changed.
   - TS (`packages/{schema,protocol,core,db,client,i18n,terces}`, `services/*`): `bun run check`, `bun run lint:effect-simplifications`, `bun run typecheck:tsc`.
5. **Verify against the real app / service:**
   - **Desktop UI:** Drive `./app` against `script/dev-backend.sh app --no-window --one-pixel --inspect-socket /tmp/app.sock`. Check with one picture while working. After the last edit, film an interactive flow once in dark mode with `bun script/film.ts` and inspect it with `read_file`. Small visual changes without an interaction need only a picture (`--headless-render <out>.png --frames 2 --show <state>`). Confirm zero `ui.audit_frame_panes` layout violations.
   - **Backend services:** Drive the running service (`script/dev-backend.sh`) with real HTTP/WS/SSE traffic and capture live request/response logs. Prove failure/rejection and concurrency boundaries, not just the happy path.
   - **Adversarial review:** For non-trivial changes, run `.agents/skills/verify-review/SKILL.md` before the final evidence.
6. **Attach proof and land:**
   - Upload evidence with `bun script/proof.ts <file...> --label "<description>"` (or let `bwf land` upload files referenced in the changelog entry).
   - Write the changelog entry (`bwf land --template`) and `Proof:` trailers in the commit message, then run `bwf land`.
