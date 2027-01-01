# Database & Control-Plane Package (`packages/db`)

`@bwf/db` owns the Drizzle Postgres schema, SQL migrations, Hyperdrive connection layer, control-plane repository/service, OpenAuth subject/token helpers, and gateway routing.

## Boundaries

- **DB-backed consumers only:** Only `services/api`, `services/auth`, and `services/chat` may depend on `@bwf/db`. Stateless/DO-only Workers (`ai`, `users`, `app-sandbox`, `agent-cli-runner`, `braid-gate`, `qa-mailbox`) and `@bwf/core` must never import `@bwf/db` (enforced by `oxlint.config.ts`).
- **DAG direction:** May depend only on `@bwf/schema` and `@bwf/core`, never `@bwf/client`, `@bwf/protocol`, or `services/*`.

## Migrations & deploys

- Use `snake_case` Drizzle column names so SQL column names never need redundant string aliases (`ast-grep` `no-drizzle-column-name`).
- Generate migrations from `packages/db`: `bun run db:generate`.
- Apply migrations before deploying DB-backed Workers via `bwf deploy` or `bun run deploy:services` (`script/deploy-services.ts` runs `cd packages/db && bun run db:migrate` first).
