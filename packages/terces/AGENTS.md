# `terces` (`packages/terces`)

Standalone, zero-workspace-dependency, agent-first secret manager, Cloudflare Worker (`SecretVaultDO`), remote sandbox proxy, MCP server, and `terces` CLI.

## Core invariants

- **Zero raw secrets in agent context or sandbox env:** Agents operate only on opaque handles (`sec_*`, `terces://secret/...`) and phantom placeholders (`terces_sec_*`). Never add an agent-facing raw-value read endpoint or MCP tool. The one exception is `POST /api/secrets/reveal` (`terces run --reveal`), for programs that can't use the proxy, such as code signing: it needs a `reveal` grant made out to the calling account, and refuses owners and agents.
- **Fail-closed metadata on write:** Every secret requires explicit `allowedHosts` and `rotation` (`provider`, `managementURL`, `strategy`, `cadenceDays`). Both value and metadata are envelope-encrypted under a per-version 256-bit DEK with `(scope, tenantID, secretID, version, field)` bound into AEAD associated data.
- **Zero `workspace` imports:** Keep `packages/terces` completely standalone (only `effect` runtime dep) so it can be published or mirrored to its own repo at any time.
- **Portable Cloudflare config:** Never hardcode an `accountId` or secret in `cloudflare.config.ts`. Use `CLOUDFLARE_ACCOUNT_ID` and upload secrets via `cf deploy --secrets-file <path>` (then delete the temporary file).
- **No Wrangler files:** Use the `cf` CLI (`cf dev`, `cf build`, `cf deploy`) with `cloudflare.config.ts` and `vite.config.ts`.
- **Single CLI source of truth:** All CLI commands live in `src/cli.ts` with help/guides in `src/cli-docs.ts`. `packages/cli/src/secret.blood` delegates directly here.

## Checks & verification

```sh
cd packages/terces
bun test
bun run typecheck:tsc
cf build
bunx oxlint --quiet .
```

When changing shared exports, also verify downstream consumers:

```sh
(cd packages/core && bun test test/secret.test.ts && bun run typecheck:tsc)
(cd services/app-sandbox && bun test test/secret-gateway.test.ts && bun run typecheck:tsc)
(cd services/api && bun test test/secret-mcp.test.ts && bun run typecheck:tsc)
blood check cli
```
