# Build with Friends Desktop (Blood) (`packages/desktop`)

Native desktop client in [Blood](https://github.com/anomalyco/blood) (pinned in `../../workspace.blood`) using Blood's `ui` package and [Seven Years](../seven). All paths below are relative to `packages/desktop/`, and `blood` build/run commands must run from `packages/desktop` so `./app` loads `../seven/fonts`.

## Architecture & discovery

- **Multiplayer by default:** Backed by `services/auth` (`auth.bwf.chat`, `BWF_AUTH_URL`), `services/api` (`app.bwf.chat`, `BWF_GATEWAY_URL`) via `src/gateway.blood`, and remote `TenantOpenCodeDO` via `src/engine.blood` and `src/bridge.blood` (no local `opencode` binary). See [`docs/topology.html`](../../docs/topology.html) and [`README.md`](README.md).
- Query live symbols directly instead of keeping file lists in Markdown:
  ```sh
  blood map src --docs
  blood show --sig --callers <symbol>
  blood guide ui
  ```

## Verification & checks

- No automated UI tests: add nothing to `src/checks.blood`.
- Build and run compile checks once before landing:
  ```sh
  cd packages/desktop && blood check desktop && blood lint desktop && blood build desktop.main -o app
  ```
- Drive `./app` against the real local backend (`script/dev-backend.sh app --no-window --one-pixel --inspect-socket /tmp/app.sock`). Check with one picture while working, film interactive flows once after the last edit (`bun script/film.ts`, dark mode), and use only a picture (`--headless-render <out>.png`) for small visual changes without an interaction.

## Conventions

- **Design system:** Keep shared colors, spacing, typography, icons, and controls in `packages/seven` (`seven.*`, `src/theme.blood`) rather than duplicating chrome here.
- **Explicit state machines:** Model modal, sign-in, gateway, and reply phases with Blood enums (`Gate`, `Stage`, `Ask`, `Heard`, `GatewayAsk`) carrying only state-valid data.
- **Visibility & idioms:** Mark exported items `pub` and internal helpers/constants `priv`; zero `unsafe`. Read [`docs/blood-idioms.md`](../../docs/blood-idioms.md).
- **Bot faces:** A bot has the logo of the company that made its model (`Look.logo`), or `PLAIN_BOT` when the model is unknown. No mascots: [Glorb](../glorb) is a design, not part of the app.
- **Frame throttling:** Animate spinners only while visible (`seven.is_spinning`) and preserve idle/occluded throttling (`src/covered.blood`, `BUSY`/`CALM`/`COVERED` in `src/main.blood`).
