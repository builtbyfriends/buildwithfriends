/**
 * In-CLI documentation for `terces` / `terces`.
 * Powers `--help`, `<command> --help`, and `terces docs [topic]`.
 */

export const MAIN_HELP = `terces — Agent-first, zero-knowledge secret & config manager

Usage:
  terces <command> [options]

Core Commands:
  find [query...]    Search secrets (handles only) and config entries (includes value; --full for all metadata)
  get <name|id>      Read a non-secret config value (refuses real secrets; --json for metadata)
  set <name> <val>   Create or update a non-secret config value (rejects secret-like values)
  run                Run a command with phantom-proxied secrets (--secret) and plaintext config (--config)
  session            Mint, list, or revoke short-lived remote sandbox sessions (create|list|revoke)
  doctor             Check Bun, post-quantum WebCrypto, auth config, and vault /health

More:
  terces help --all           List all 20 commands (create, generate, share, rotate, audit, onboard, serve, ...)
  terces <command> --help     Flags and examples for a specific command
  terces docs [topic]         Guides: overview, sandboxes, cloudflare, coworkers, mcp
  terces --help --json        Machine-readable command directory
`

export const ALL_HELP = `terces — All commands

Usage:
  terces <command> [options]

Core (Daily Use):
  find [query...]    Search secrets (handles only) and config entries (includes value; --full for all metadata)
  get <name|id>      Read a non-secret config value (refuses real secrets; --json for metadata)
  set <name> <val>   Create or update a non-secret config value (rejects secret-like values)
  run                Run a command with phantom-proxied secrets (--secret) and plaintext config (--config)
  session            Mint, list, or revoke short-lived remote sandbox sessions (create|list|revoke)
  doctor             Check Bun, post-quantum WebCrypto, auth config, and vault /health

Secret Lifecycle (Value-Blind):
  generate           Blindly generate a post-quantum secret (256-bit CSPRNG, ML-KEM-768, ML-DSA-65)
  create             Ingest a secret via --stdin, --clipboard, or hidden TTY prompt (never argv)
  share              Share a secret or config with a coworker by email (defaults to capability: use)
  revoke             Take back all of a coworker's access to a secret (--from <email>)
  compare            Blind constant-time equality check via --clipboard or --stdin
  rotate             Rotate a secret via registered strategy (auto_internal, auto_api, manual_guided)
  audit              Report overdue rotations, duplicates, and offboarding queues (--revoked-email)

Setup, Providers & Sync:
  login              Save remote vault URL & token to ~/.config/terces/auth.json (0600)
  serve              Run self-hosted SQLite vault + remote proxy + MCP + blind intake server
  providers          List known providers (--check to live-verify provider URLs, --json for structured output)
  guide <q>          Provider setup guide, prefilled create URLs, scopes, and rotate/revoke steps
  onboard <q>        Guided/CLI onboarding: prefilled URL, prefix check, live API verify, seal
  import-1password   Blindly migrate 1Password Environments (.env, op://, --all-environments)
  sync               Push local SQLite vault secrets up to the remote vault
  push-cf            Blindly push vault secrets directly to a Cloudflare Worker (zero local visibility)
  docs [topic]       Show built-in guides (overview, sandboxes, cloudflare, coworkers, mcp)

Global Flags:
  --local            Operate on local SQLite vault (~/.terces/secrets.sqlite) instead of remote
  --db <path>        Override local SQLite database path (env: TERCES_DB)
  --vault-host <u>   Override remote vault URL (env: TERCES_HOST)
  --token <tok>      Override bearer token (env: TERCES_TOKEN)
  --json             Machine-readable JSON output where applicable
  -h, --help         Show help for the CLI or any subcommand (e.g. terces run --help)
`

export const CLI_COMMAND_CATALOG = {
  core: [
    {
      name: "find",
      summary: "Search secrets (handles only) and config entries (includes value; --full for all metadata)",
    },
    { name: "get", summary: "Read a non-secret config value by name or ID (refuses real secrets)" },
    { name: "set", summary: "Create or update a non-secret config value (rejects secret-like values)" },
    { name: "run", summary: "Run a command with phantom-proxied secrets (--secret) and plaintext config (--config)" },
    { name: "session", summary: "Mint, list, or revoke short-lived remote sandbox sessions" },
    { name: "doctor", summary: "Check Bun, native PQ WebCrypto, auth config, and /health" },
  ],
  admin: [
    { name: "generate", summary: "Blindly generate a post-quantum secret inside the vault" },
    { name: "create", summary: "Ingest a secret via --stdin, --clipboard, or hidden TTY prompt" },
    { name: "share", summary: "Share a secret or config with a coworker by email" },
    { name: "revoke", summary: "Revoke all of a coworker's access to a secret" },
    { name: "compare", summary: "Blind constant-time equality check via --clipboard or --stdin" },
    { name: "rotate", summary: "Rotate a secret via its registered rotation strategy" },
    { name: "audit", summary: "Report overdue rotations, duplicates, and offboarding queues" },
    { name: "login", summary: "Save remote vault URL & token to ~/.config/terces/auth.json" },
    { name: "serve", summary: "Start a self-hosted SQLite vault + remote proxy + MCP server" },
    { name: "providers", summary: "List known providers or live-check provider URLs" },
    { name: "guide", summary: "Show provider setup guide, prefilled create URLs, and scopes" },
    { name: "onboard", summary: "End-to-end provider onboarding with prefix check and live verify" },
    { name: "import-1password", summary: "Blindly migrate 1Password Environments or .env files" },
    { name: "sync", summary: "Push local SQLite vault secrets to the remote vault" },
    { name: "push-cf", summary: "Blindly push vault secrets directly to a Cloudflare Worker" },
    { name: "docs", summary: "Read built-in topic guides" },
  ],
  docs: ["overview", "sandboxes", "cloudflare", "coworkers", "mcp"],
} as const

export const COMMAND_HELP: Readonly<Record<string, string>> = {
  doctor: `terces doctor — Verify runtime, post-quantum WebCrypto, auth config, and vault health

Usage:
  terces doctor [--vault-host <url>] [--token <tok>]

Checks:
  - Bun runtime version
  - Native WebCrypto ML-KEM-768 and ML-DSA-65 support
  - Saved auth file (~/.config/terces/auth.json) and env overrides
  - Live GET /health and GET /api/me reachability`,

  get: `terces get — Read a non-secret config value (kind="config") by name or ID

Usage:
  terces get <NAME_OR_ID> [--local] [--json]

Refuses real secrets. Prints the raw value by default, or full JSON metadata with --json.`,

  set: `terces set — Create or update a non-secret config value (kind="config")

Usage:
  terces set <NAME> <VALUE> [--scope personal|space] [--notes "<text>"] [--share <email>] [--force] [--local]

Stores public IDs, domains, URLs, and other non-secret configuration alongside secrets.
Rejects secret-like values (sk-, ghp_, PEM keys, etc.) unless --force is passed, and never overwrites a real secret.`,

  login: `terces login — Save remote vault host & token and verify identity

Usage:
  terces login --host <https://secrets.yourcompany.com> [--token <tok>]

Flags:
  --host, --vault-host <url>   Vault base URL (e.g. https://terces.<org>.workers.dev)
  --token <tok>                Bearer token (omit if authenticating via Cloudflare Access)

Saves credentials with mode 0600 to ~/.config/terces/auth.json (override via TERCES_CONFIG).`,

  serve: `terces serve — Start a self-hosted SQLite vault + remote proxy + MCP server

Usage:
  terces serve [--db <path>] [--port 14321] [--hostname 127.0.0.1] [--admin-token <tok>] [--public-url <url>]

Environment:
  VAULT_MASTER_KEY     Root symmetric KEK (required in production)
  VAULT_KEK_ID         Active KEK version label (default: local-v1)
  VAULT_ADMIN_TOKEN    Static bearer token (ephemeral token generated if omitted)
  VAULT_ADMIN_EMAIL    Owner email for admin token (default: <user>@local)`,

  session: `terces session — Manage short-lived remote sandbox sessions

Usage:
  terces session create --secret <sec_...|NAME> [--ttl 3600] [--label <name>] [--format json|dotenv]
  terces session list
  terces session revoke <ss_...>

Examples:
  # Mint env vars for E2B, Modal, Daytona, Vercel Sandbox, Cloudflare Sandbox, or Docker:
  terces session create --secret OPENAI_API_KEY --secret STRIPE_SECRET_KEY --ttl 3600 --format dotenv

  # Revoke a session immediately after a sandbox exits:
  terces session revoke ss_...

Emitted env vars contain only opaque placeholders (terces_sec_...) and Base-URL proxy URLs
(/p/<session_token>/<secret_id>). Real secrets never enter sandbox memory.`,

  find: `terces find — Batch fuzzy discovery (secrets return handles only; kind="config" includes value)

Usage:
  terces find [query...] [--full] [--local]

Options:
  --full, --verbose  Include full rotation, injection, ref, and timestamp metadata (compact by default)
  --local            Search local SQLite vault instead of remote

Examples:
  terces find openai stripe cloudflare
  terces find --full --local`,

  providers: `terces providers — List known secret providers and live-check their URLs

Usage:
  terces providers [--check] [--json]`,

  guide: `terces guide — Show provider setup instructions, prefilled create URLs, and scopes

Usage:
  terces guide <provider-or-env-var> [--name <ENV_NAME>] [--scopes <a,b>] [--account-id <id>] [--json]`,

  onboard: `terces onboard — End-to-end guided or CLI secret onboarding

Usage:
  terces onboard <provider-or-env-var> [--name <ENV_NAME>] [--scopes <a,b>] [--account-id <id>] [--auto] [--open] [--stdin|--clipboard] [--no-verify] [--force] [--local] [--json]`,

  generate: `terces generate — Blindly generate a post-quantum secret inside the vault

Usage:
  terces generate --name <NAME> --host <allowed-host> --rotation-url <url> [options]

Options:
  --kind <kind>          symmetric_key (default) | api_key | asymmetric_key | web_login | oauth_connection
  --algorithm <algo>     csprng-256-base64url (default) | csprng-256-hex | csprng-256-password | ml-kem-768 | ml-dsa-65
  --provider <name>      Provider label (default: custom)
  --strategy <strat>     auto_internal (default) | auto_api | manual_guided
  --cadence-days <n>     Rotation cadence in days (default: 90)
  --share <email>        Share immediately with coworker email (repeatable)
  --local                Store in local SQLite vault`,

  create: `terces create — Ingest a secret privately (never pass values as CLI args)

Usage:
  printf '%s' "$KEY" | terces create --name <NAME> [--host <h>] [--rotation-url <url>] [--stdin|--clipboard]

Options:
  --stdin                Read secret value from stdin
  --clipboard            Read secret value from OS clipboard (pbpaste / xclip / wl-paste)
  --host <host>          Allowed target hostname (auto-inferred for common providers if omitted)
  --provider <name>      Provider name (auto-inferred from NAME if omitted)
  --rotation-url <url>   Dashboard/API rotation URL (auto-inferred for common providers if omitted)
  --kind <kind>          api_key (default) | symmetric_key | web_login | oauth_connection | asymmetric_key
  --strategy <strat>     manual_guided | auto_api | auto_internal
  --share <email>        Grant 'use' capability to coworker email (repeatable)
  --local                Store in local SQLite vault

If neither --stdin nor --clipboard is passed on an interactive TTY, prompts with echo disabled.`,

  revoke: `terces revoke — Take back everything a person or account can do with a secret

Usage:
  terces revoke <sec_...> --from <alice@company.com> [--local]`,

  share: `terces share — Share a secret with a coworker by email

Usage:
  terces share <sec_...> --to <alice@company.com> [--capability use|rotate|share|reveal] [--local]

Defaults to capability "use" so recipients and their remote sandboxes can use the secret
through the proxy without ever viewing plaintext.`,

  compare: `terces compare — Blind constant-time equality check (never prints either side)

Usage:
  terces compare <sec_...> --clipboard|--stdin [--local]`,

  rotate: `terces rotate — Rotate a secret via its registered rotation strategy

Usage:
  terces rotate <sec_...> [--algorithm <algo>] [--local]`,

  audit: `terces audit — Inspect overdue rotations, duplicates, and offboarding queues

Usage:
  terces audit [--revoked-email <bob@company.com>] [--local]`,

  "import-1password": `terces import-1password — Blindly migrate 1Password Environments or .env files

Usage:
  terces import-1password --all-environments [--share <email>] [--dry-run] [--local]
  terces import-1password --env-file <.env|.env.tpl> [--env-name <prefix>] [--dry-run] [--local]
  cat .env | terces import-1password --stdin [--dry-run] [--local]`,

  sync: `terces sync — Push local SQLite vault secrets to the remote vault

Usage:
  terces sync [--name <filter>] [--share <email>] [--overwrite] [--dry-run]`,

  "push-cf": `terces push-cf — Blindly push vault secrets directly to a Cloudflare Worker

Usage:
  terces push-cf --worker <worker-name> --account-id <cf-account-id> --secret <NAME[:BINDING]> [--secret ...] [--cf-token-secret <NAME>] [--local]

The vault unseals the requested secrets inside its boundary and uploads them directly to Cloudflare's
Workers Secrets API using the vault's stored CLOUDFLARE_API_TOKEN. No secret bytes ever reach the CLI or agent.

Examples:
  terces push-cf --worker bwf-braid-gate --account-id e2c844d4dfb413db0306afbe8e3f6403 --secret KET_AUTH_TOKEN:BRAID_AUTH_TOKEN --secret KET_READ_TOKEN:BRAID_READ_TOKEN --secret CONTEXT_HMAC_SALT
  terces push-cf --worker bwf-edge-gateway --account-id e2c844d4dfb413db0306afbe8e3f6403 --secret KET_READ_TOKEN:BRAID_GATE_KEY`,

  run: `terces run — Run a command with phantom-proxied secrets and plaintext config entries

Usage:
  terces run [--secret <sec_...|NAME>] [--config <sec_...|NAME>] [--allow-missing] [--env-file <path>] [--local] -- <command...>

Defaults to the remote vault (or local SQLite when --local or TERCES_DB is set).
Real secrets inject opaque placeholders + *_PROXY_URL / *_BASE_URL and scrub stdout/stderr.
Non-secret config entries (kind="config") inject plaintext env vars directly without scrubbing.

  terces run --owner <email> --reveal <NAME> [--reveal <NAME> ...] -- <command...>

For a program that needs the real value, such as Apple code signing. Reads from the online vault with an
account that the owner gave a "reveal" grant (terces share <sec_...> --to <account> --capability reveal).
--owner is whose secrets these are. The owner's own sign-in and agents are refused. Values go only into the
command's environment, never to disk. Hiding them in the output is best effort: a decoded value isn't recognised.`,

  docs: `terces docs — Built-in guides

Usage:
  terces docs [overview | sandboxes | cloudflare | coworkers | mcp]`,
}

export const DOC_TOPICS: Readonly<Record<string, string>> = {
  overview: `# terces Overview

terces is a standalone, agent-first, zero-knowledge secret manager built on WebCrypto
(AES-256-GCM + AEAD associated data + native ML-KEM-768 / ML-DSA-65) and Cloudflare Workers
(Durable Object SQLite).

Core invariants:
  1. Agents never see raw secret bytes — only opaque handles (sec_...) and placeholders (terces_sec_...).
  2. Every secret requires explicit allowed_hosts and rotation metadata (writes fail closed).
  3. Sharing by email defaults to capability "use" (no plaintext reveal).
  4. All proxy responses and CLI child streams scrub echoed secret values.`,

  sandboxes: `# Using terces in Remote Sandboxes

Works in E2B, Modal, Daytona, Vercel Sandbox, Cloudflare Sandboxes, Docker, and Fly with
zero TLS MITM and zero CA cert installation:

  1. Mint a short-lived session before booting the sandbox:
     terces session create --secret OPENAI_API_KEY --secret STRIPE_SECRET_KEY --ttl 3600 --format dotenv

  2. Pass the emitted env vars into the sandbox:
     OPENAI_API_KEY=terces_sec_...
     OPENAI_BASE_URL=https://<your-vault>/p/<session_token>/<sec_id>/v1
     STRIPE_SECRET_KEY=terces_sec_...
     STRIPE_API_BASE=https://<your-vault>/p/<session_token>/<sec_id>

  3. Standard SDKs route through your Worker, which injects real credentials on the wire,
     enforces host/path allowlists, blocks SSRF & redirects, and scrubs echoed secrets.

  4. Revoke on teardown:
     terces session revoke <ss_...>`,

  cloudflare: `# Deploying to Cloudflare with the cf CLI

Zero AWS, zero Postgres, zero Wrangler files:

  1. Create a temporary .secrets.env (or JSON) with:
     VAULT_MASTER_KEY=<32+ byte random string>
     VAULT_KEK_ID=cf-v1
     VAULT_ADMIN_TOKEN=<optional bearer token>
     VAULT_ADMIN_EMAIL=you@company.com

  2. Deploy from packages/terces:
     cf deploy --secrets-file .secrets.env && rm .secrets.env

  3. Rotate root KEK with zero downtime:
     Set VAULT_MASTER_KEYS_JSON='{"cf-v1":"<old>","cf-v2":"<new>"}' and VAULT_KEK_ID=cf-v2
     via cf deploy --secrets-file.`,

  coworkers: `# Onboarding Coworkers

  1. Protect /login and /intake/* with Cloudflare Access (free up to 50 users), leaving
     /mcp and /p/* open to scoped bearer/session tokens.
  2. Share the CLI package or compiled binary (bun run build:bin).
  3. Coworker runs:
     terces login --host https://<your-vault> --token <tok>
  4. Share secrets with least privilege:
     terces share <sec_...> --to alice@company.com --capability use
  5. Offboard with audit trail:
     terces audit --revoked-email alice@company.com`,

  mcp: `# Connecting AI Agents via MCP

Point any MCP 2025-11-25 client (Claude Code, Codex, OpenCode, Cursor, Antigravity) at:
  URL:     https://<your-vault>/mcp
  Headers: Authorization: Bearer <token>

Exposed tools (all value-blind):
  - secret_find             Batch fuzzy discovery
  - secret_generate         Blind post-quantum secret generation
  - secret_request_input    Single-use blind intake HTML URL for humans
  - secret_create_session   Mint remote sandbox placeholders & proxy URLs
  - secret_share            Share by email (default capability: use)
  - secret_audit            Rotation & offboarding audit`,
}
