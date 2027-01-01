# Core Package (`packages/core`)

`@bwf/core` holds stateless, multi-service domain engines and shared primitives (RBAC, social/hub/search/project SQLite engines, sandbox provider/WebSocket helpers, crypto/secret vault, GitHub/Artifacts clients, feature flags).

## Boundaries

- **No Postgres, Drizzle, or OpenAuth:** Control-plane SQL schemas, migrations, Hyperdrive, and OpenAuth live in `packages/db` (`@bwf/db`). Keep `@bwf/core` free of `pg`, `drizzle-orm`, and `@openauthjs/openauth` (enforced by `oxlint.config.ts` and `test/import-boundaries.test.ts`).
- **Multi-consumer rule:** Only code shared by 2+ services (or shared between a service and repo tooling) belongs in `packages/core`. Single-service domain logic (e.g., Linear sync in `services/chat`, secret browser broker / STT / triage in `services/api`) belongs in `services/<name>/src/`.
- **DAG direction:** May depend only on `@bwf/schema`, never `@bwf/db`, `@bwf/protocol`, `@bwf/client`, or `services/*`.
