# Schema Package (`packages/schema`)

`@bwf/schema` owns pure, serializable wire and storage contracts shared by `protocol`, `core`, `db`, `client`, and `services/*`.

## Boundaries

- **Root contract layer:** Never import from `@bwf/core`, `@bwf/db`, `@bwf/protocol`, `@bwf/client`, or `services/*` (enforced by `oxlint.config.ts`).
- **Browser- and edge-safe:** Keep runtime behavior, side effects, SQL/Drizzle schemas, and Node/Worker-only APIs out of this package.
- **Single canonical definition:** Define each brand, error, and domain schema once here and re-export from `src/index.ts`.
