# Build with Friends Desktop (Blood) (`packages/desktop`)

Native desktop client in [Blood](https://github.com/anomalyco/blood) (pinned in `../../workspace.blood`) using Blood's `ui` package and [Seven Years](../seven). All paths below are relative to `packages/desktop/`, and `blood` build/run commands must run from `packages/desktop` so `./app` loads `../seven/fonts`.

## Architecture & discovery

- **Multiplayer by default:** Backed by `services/auth` (`auth.bwf.chat`, `BWF_AUTH_URL`), `services/api` (`app.bwf.chat`, `BWF_GATEWAY_URL`) via `src/gateway.blood`, and remote `TenantOpenCodeDO` / `services/agent-cli-runner` via `src/engine.blood` and `src/bridge.blood` (no local `opencode` binary). See [`docs/topology.html`](../../docs/topology.html) and [`README.md`](README.md).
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
- Drive `./app` against the real local backend (`script/dev-backend.sh app --no-window --one-pixel --inspect-socket /tmp/app.sock`). Film interactive flows in dark mode with `bun script/film.ts`; use `--headless-render <out>.png` only for static visual tweaks.

## Conventions

- **Design system:** Keep shared colors, spacing, typography, icons, and controls in `packages/seven` (`seven.*`, `src/theme.blood`) rather than duplicating chrome here.
- **Explicit state machines:** Model modal, sign-in, gateway, and reply phases with Blood enums (`Gate`, `Stage`, `Ask`, `Heard`, `GatewayAsk`) carrying only state-valid data.
- **Visibility & idioms:** Mark exported items `pub` and internal helpers/constants `priv`; zero `unsafe`. Read [`docs/blood-idioms.md`](../../docs/blood-idioms.md).
- **Bot faces:** A bot is the [Glorb](../glorb) character of its model's family (`character_of`, `src/cast.blood`) and keeps the model's name. Only the newest words in a talk have a live one (`Seat`), in the server-reported `Mood`. Model pickers show the provider logo (`Look.logo`).
- **Frame throttling:** Animate bots and spinners only while visible (`Cast.play`, `seven.is_spinning`) and preserve idle/occluded throttling (`src/covered.blood`, `BUSY`/`CALM`/`COVERED` in `src/main.blood`).
