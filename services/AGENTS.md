# Backend Services (`services/`)

Independently deployed Cloudflare Workers (TypeScript) and native Blood services. See [`README.md`](README.md) for the service inventory and Worker names, and root [`AGENTS.md`](../AGENTS.md) for deploy, test, and landing rules.

## Boundaries

- **Dependency direction:** Services may import `@bwf/schema`, `@bwf/core`, `@bwf/protocol`, and `@bwf/i18n`; only DB-backed services (`api`, `auth`, `chat`) import `@bwf/db`. Nothing in `packages/` may import from `services/*`, and services (`src/` and `test/`) must never import sibling services.
- **Internal RPC contracts:** Declare cross-service `WorkerEntrypoint` RPC interfaces (such as `BraidGitHubTokenRpc`) and internal Durable Object HTTP paths/URLs (`@bwf/protocol/internal/*`) once in `packages/protocol` so callers and callees stay typechecked against a single contract.
