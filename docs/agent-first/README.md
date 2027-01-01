# Agent-First Harness

Start: `bun run agent run start`

## Progressive disclosure

- `bun run agent` — domains
- `bun run agent <domain>` — subcommands
- `bun run agent <domain> <cmd> --help` — flags
- Global flags: `--copy <name>`, `--env <local|test|live>`, `--json`.

## Domains

| Domain    | Commands                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `run`     | `start [--no-seed] [--voice]`, `status`, `rebuild [desktop\|backend]`, `stop [--all]`                                         |
| `cast`    | `list`, `seed`, `reset`, `token <actor>`, `situation <actor> <spec>`, `auth-test`                                             |
| `mock`    | `status`, `outcome <p> <mode>`, `mode <p> <fake\|test>`, `inbox`, `inbox-fail <on\|off>`, `webhook`, `clock`, `cron`, `files` |
| `drive`   | `screen`, `matrix`, `actions [domain]`, `act`, `search`, `sql [--pg]`, `explain`, `diff`, `stuck`                             |
| `log`     | `recent`, `trace <id\|actor\|fp>`, `scrub-check`                                                                              |
| `prove`   | `list`, `run [scenario\|area\|--all] [--isolated]`, `compare <sc> --label before\|after`, `affected`, `matrix`, `gallery`     |
| `explore` | `perm-sweep`, `multi-actor`, `race`, `interrupt`, `fuzz`, `borrowed`, `conditions`, `chaos [args]`                            |

## Done criteria

1. Record before and after (`prove compare <sc> --label before|after`); fix must fail before and pass after.
2. Check failure + recovery, other-side view, and every entry point (menu, shortcut, CLI, API, desktop).
3. Quick check one screen/size while working; run full `prove run --all` / `matrix` once at the end.
4. Keep permanent tests only for high-harm invariants (auth, permissions, saved data) after seeing them fail.
5. Name differences and gaps explicitly.

## Reference

- [MAP.md](MAP.md) — surfaces, cast, situations, outside services, invariants, journeys

## Traps

- `mock clock` persists until `mock clock reset` or `run stop`.
- `agent.config.json` disables shortcuts in `live` and refuses live keys in `local`/`test`.
- `services/auth` caps email codes at 5/hr per email; use `--isolated` for repeated desktop sign-in runs.
- `drive act` expands `:acme`, `:beta`, `:general`, `:project`, `:issue` from the copy's `cast.json`.
