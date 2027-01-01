# `terces` (`terces`)

Agent-first, zero-knowledge secret manager built for **Cloudflare Workers + Durable Object SQLite** (deployed with the `cf` CLI) and **remote sandboxes** (E2B, Modal, Daytona, Vercel Sandbox, Cloudflare Sandboxes, Docker, Fly).

Instead of dropping raw `.env` files into an AI agent's sandbox where prompt injection or `stdout` logs can exfiltrate them, agents only ever receive **opaque placeholders** (`terces_sec_...`) and **Base-URL reverse proxy endpoints** (`/p/<session_token>/<secret_id>`). Your Cloudflare Worker injects real credentials on the wire, enforces host/path allowlists, blocks SSRF and cross-origin redirects, and scrubs echoed secrets from responses.

---

## Why `terces`

- **Zero raw secrets in sandboxes or LLM context:** Works in any remote sandbox with zero TLS MITM and zero CA certificate setup.
- **Pure Cloudflare, zero AWS, zero external DB:** Runs on a single Cloudflare Worker + Durable Object SQLite (`SecretVaultDO`), deployed via `cf deploy`.
- **Post-quantum blind generation:** Generates 256-bit CSPRNG keys and native WebCrypto `ML-KEM-768` / `ML-DSA-65` keypairs inside the vault without exposing private bytes.
- **Rotation-first by design:** Every secret requires `allowed_hosts` and `rotation` metadata at creation; audit & offboarding queues track exact blast radius via append-only receipts.
- **Built-in MCP & blind human intake:** Exposes an MCP `2025-11-25` endpoint (`/mcp`) plus single-use blind intake web pages (`/intake/:token`) so humans paste secrets directly into the vault without ever touching chat.
- **Coworker-ready:** Share secrets by email with `capability: "use"` by default (recipients never have to view plaintext) and gate `/login` + `/intake/*` with Cloudflare Access (free up to 50 seats).

---

## Architecture

```text
  Remote Sandbox / Local Agent                  Cloudflare Worker (SecretVaultDO)
  ┌───────────────────────────┐                ┌──────────────────────────────────┐
  │ OPENAI_API_KEY=terces_sec_.. │  HTTPS /p/...  │ 1. Verify short-lived session    │
  │ OPENAI_BASE_URL=https://  │ ─────────────► │ 2. Unseal DEK (AES-256-GCM + AD) │
  │   vault.../p/<sess>/<id>  │                │ 3. Check host/path allowlist     │
  │ (zero real secrets here)  │ ◄───────────── │ 4. Inject real header upstream   │
  └───────────────────────────┘  scrubbed resp │ 5. Block redirects & scrub echo  │
                                               └──────────────────────────────────┘
```

---

## Quickstart

### 1. Deploy to Cloudflare with `cf`

Create a temporary `.secrets.json` (never commit it):

```json
{
  "VAULT_MASTER_KEY": "<32+ byte random string>",
  "VAULT_KEK_ID": "cf-v1",
  "VAULT_ADMIN_TOKEN": "<random bearer token>",
  "VAULT_ADMIN_EMAIL": "you@company.com",
  "VAULT_PUBLIC_URL": "https://terces.<org>.workers.dev"
}
```

Deploy and immediately delete the temp file:

```sh
cd packages/terces
cf deploy --secrets-file .secrets.json && rm .secrets.json
```

### 2. Log in & store your first secret

```sh
terces login --host https://terces.<org>.workers.dev --token <VAULT_ADMIN_TOKEN>

# Store via stdin, clipboard (--clipboard), or hidden TTY prompt (never CLI args)
printf '%s' "$OPENAI_API_KEY" | terces create --name OPENAI_API_KEY --stdin
```

Common providers (OpenAI, Anthropic, Stripe, Cloudflare, GitHub, Gemini, etc.) automatically infer `allowed_hosts`, `injection`, and `rotation.management_url`.

### 3. Use in any remote sandbox (E2B, Modal, Daytona, Vercel, Cloudflare, Docker)

```sh
terces session create --secret OPENAI_API_KEY --ttl 3600 --format dotenv
```

Output (safe to pass into any remote sandbox):

```env
OPENAI_API_KEY=terces_sec_...
OPENAI_API_KEY_PROXY_URL=https://terces.<org>.workers.dev/p/terces_sess_.../sec_...
OPENAI_BASE_URL=https://terces.<org>.workers.dev/p/terces_sess_.../sec_.../v1
```

Revoke immediately when the sandbox finishes:

```sh
terces session revoke ss_...
```

### 4. Connect AI coding agents via MCP

Point Claude Code, Codex, OpenCode, Cursor, or Antigravity at:

- **URL:** `https://terces.<org>.workers.dev/mcp`
- **Header:** `Authorization: Bearer <token>`

### 5. Onboard coworkers

1. Protect `/login` and `/intake/*` with **Cloudflare Access** (Google/GitHub/email OTP), leaving `/mcp` and `/p/*` open for scoped bearer/session tokens.
2. Share the CLI (`bun add -g` or compiled binary via `bun run build:bin`).
3. Share secrets with least privilege (`use` by default—no plaintext reveal):
   ```sh
   terces share sec_... --to alice@company.com --capability use
   ```
4. When someone leaves, inspect every secret they ever touched:
   ```sh
   terces audit --revoked-email alice@company.com
   ```

### 6. Zero-downtime root KEK rotation

Upload a multi-version `VAULT_MASTER_KEYS_JSON` map alongside the new `VAULT_KEK_ID`:

```json
{
  "VAULT_MASTER_KEYS_JSON": "{\"cf-v1\":\"<old-key>\",\"cf-v2\":\"<new-key>\"}",
  "VAULT_KEK_ID": "cf-v2"
}
```

Existing secrets wrapped under `cf-v1` continue unsealing automatically while new writes and rotations seal under `cf-v2`.

---

## Documentation

- **Full CLI Reference:** [docs/cli.md](./docs/cli.md)
- **Built-in CLI docs:** `terces --help`, `terces <command> --help`, `terces docs [overview|sandboxes|cloudflare|coworkers|mcp]`
- **Agent instructions:** [AGENTS.md](./AGENTS.md)
