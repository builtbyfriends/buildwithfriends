# `terces` / `terces` CLI Reference

`terces` (also invoked via `terces` inside Terces) is a value-blind, JSON-output CLI for managing secrets, minting remote sandbox sessions, running a local phantom-token proxy, and self-hosting a SQLite vault server.

Run built-in docs anytime from the terminal:

```sh
terces --help
terces <command> --help
terces docs [overview | sandboxes | cloudflare | coworkers | mcp]
```

---

## Configuration & Precedence

Auth settings resolve in strict priority order:

1. **CLI flags:** `--vault-host <url>`, `--token <tok>` (for `login`, `--host` is also accepted)
2. **Package env vars:** `TERCES_HOST`, `TERCES_TOKEN`
3. **Saved config file:** `~/.config/terces/auth.json` (mode `0600`, override with `TERCES_CONFIG`)
4. **Fallback env vars:** `TERCES_HOST`, `TERCES_TOKEN` (wired automatically by `terces`)
5. **Default:** `http://127.0.0.1:14321`

Local offline SQLite mode (`--local`) stores encrypted envelopes at `~/.terces/secrets.sqlite` (override with `--db <path>` or `TERCES_DB`) using `VAULT_MASTER_KEY` / `TERCES_MASTER_KEY`.

---

## Commands

### `doctor`

Checks Bun runtime, native post-quantum WebCrypto (`ML-KEM-768` and `ML-DSA-65`), saved auth config, and live `GET /health` reachability.

```sh
terces doctor
```

### `login`

Saves remote vault URL and optional bearer token to `~/.config/terces/auth.json` (`0600`) and verifies identity via `GET /api/me`.

```sh
terces login --host https://terces.<org>.workers.dev --token <tok>
```

### `serve`

Starts a self-hosted SQLite vault + remote Base-URL proxy + MCP server + blind intake UI in one process.

```sh
terces serve --db ~/.terces/secrets.sqlite --port 14321 --admin-token <tok> --public-url https://secrets.company.com
```

### `session <create|list|revoke>`

Manages time-boxed remote sandbox sessions. Real secret bytes never enter the sandbox—only opaque `terces_sec_...` placeholders and `/p/<session_token>/<secret_id>` Base-URL proxy URLs.

```sh
# Mint a 1-hour session for a remote sandbox (dotenv format)
terces session create --secret OPENAI_API_KEY --secret STRIPE_SECRET_KEY --ttl 3600 --label e2b-run --format dotenv

# List active sessions
terces session list

# Revoke immediately on sandbox teardown
terces session revoke ss_...
```

### `find <queries...>`

Batch fuzzy search over secret metadata. Never returns raw secret values; returns close `suggestions` on miss.

```sh
terces find openai stripe cloudflare
terces find prod --local
```

### `create`

Ingests a secret privately via `--stdin`, `--clipboard`, or a hidden TTY prompt (echo disabled). Never accepts secret values as CLI arguments. Auto-infers `allowed_hosts`, `provider`, `injection`, and `rotation.management_url` for common providers.

```sh
printf '%s' "$KEY" | terces create --name OPENAI_API_KEY --stdin
terces create --name STRIPE_SECRET_KEY --clipboard --share alice@company.com
terces create --name CUSTOM_KEY --host api.example.com --rotation-url https://example.com/keys
```

### `generate`

Blindly generates a post-quantum secret inside the vault boundary and returns only its handle (`sec_...`), `ref`, and `publicKey` (if asymmetric).

```sh
terces generate \
  --name WEBHOOK_SECRET \
  --kind symmetric_key \
  --algorithm csprng-256-base64url \
  --host hooks.example.com \
  --rotation-url https://example.com/webhooks
```

Supported algorithms: `csprng-256-base64url`, `csprng-256-hex`, `csprng-256-password`, `ml-kem-768`, `ml-dsa-65`.

### `share <sec_...>`

Shares a secret by email. Defaults to `capability: ["use"]` so coworkers and their sandboxes can use the secret via the proxy without ever viewing plaintext.

```sh
terces share sec_... --to alice@company.com
terces share sec_... --to bob@company.com --capability use --capability rotate
```

### `compare <sec_...>`

Constant-time blind equality check against `--clipboard` or `--stdin` without printing either side.

```sh
terces compare sec_... --clipboard
```

### `rotate <sec_...>`

Rotates a secret according to its registered strategy (`auto_internal`, `auto_api`, or `manual_guided`).

```sh
terces rotate sec_... --algorithm csprng-256-hex
```

### `audit`

Reports overdue rotations, duplicate names, static vs. dynamic counts, and (with `--revoked-email`) the exact offboarding rotation queue derived from append-only receipts.

```sh
terces audit
terces audit --revoked-email former@company.com --local
```

### `import-1password`

Blindly migrates 1Password Environments (`op://` references or `.env` files) with auto-inferred hosts and rotation URLs.

```sh
terces import-1password --all-environments --local
terces import-1password --env-file .env.tpl --dry-run
```

### `sync`

Pushes secrets from the local SQLite vault (`~/.terces/secrets.sqlite`) up to the configured remote vault.

```sh
terces sync --dry-run
terces sync --name openai --share alice@company.com
```

### `run`

Spawns a local command behind an ephemeral `127.0.0.1` phantom-token reverse proxy, strips vault tokens (`VAULT_MASTER_KEY`, `TERCES_TOKEN`, `TERCES_TOKEN`) from child `env`, writes a `0600` `TERCES_FILE` manifest, and scrubs stdout/stderr.

```sh
terces run --secret OPENAI_API_KEY -- bun dev
```

A few programs need the real value, such as Apple code signing. `--reveal` reads it from the online vault and puts it only into the command's environment:

```sh
terces share <sec_...> --to mac-release@example.com --capability reveal
TERCES_CONFIG=~/.config/terces/mac-release.json terces run --owner zack@example.com --reveal APPLE_API_KEY_ID -- bun run release:mac
```

- The account needs its own live `reveal` grant for every name. The owner's sign-in, people who share the space, and agents (MCP) are refused.
- Every value that leaves the vault has a `revealed` receipt.
- `--owner` is whose secrets these are, so nobody else can supply a value by sharing one with the same name.
- Use a separate account for each job. `terces revoke <sec_...> --from <account>` stops it.
- The command can read the account's sign-in file, and hiding values in its output is best effort. Run only code you trust.

---

## Standalone Binary & Coworker Distribution

Compile a zero-dependency executable (macOS or Linux) from `packages/terces`:

```sh
bun run build:bin
# Outputs ./dist/terces
```
