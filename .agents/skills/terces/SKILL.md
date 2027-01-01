---
name: terces
description: Agent-first, 1Password-free secret handling for Build with Friends (BWF). Use for finding, blindly generating post-quantum secrets, requesting human intake without touching chat, sharing secrets by BWF email, binding phantom-token proxies into sandboxes, rotating, and auditing credentials.
---

# BWF Secret Handling (`terces` & MCP `secret_*` / `bwf_secret_*`)

Never print, log, summarize, or paste raw secret values into chat, `.env` files, or CLI arguments.

## Core Rules

1. **Zero-visibility:** Always pass opaque handles (`sec_*` / `terces://secret/...`). Agents never receive raw secret bytes.
2. **Mandatory metadata on every new secret:** Always supply exact `allowed_hosts` (e.g., `["api.stripe.com"]`) and `rotation` metadata (`provider`, `management_url`, `strategy`, `cadence_days`) so BWF can automate or guide rotation.
3. **Batch discovery:** Pass multiple queries in a single `secret_find` / `terces find openai stripe` call. Use returned `suggestions` on miss rather than listing vaults.
4. **Blind generation:** For new internal keys, webhook secrets, passwords, or keypairs, call `secret_generate` (`csprng-256-base64url`, `csprng-256-password`, `ml-kem-768`, `ml-dsa-65`). The vault generates and seals the secret without returning private bytes.
5. **External secrets from humans:** Call `secret_request_input` (MCP App + `SEP-1036` URL Elicitation) so the user pastes the secret directly into the vault without ever pasting it in chat. Locally, use `--clipboard` or `--stdin` (never argv).
6. **Share by BWF email:** Call `secret_share` with `grantee_email: "alice@bwf.chat"`. Defaults to `["use"]` so recipients never have to view plaintext.
7. **Bind into sandboxes:** Call `secret_bind_sandbox` so `AppSandboxDO` `SecretGateway` injects opaque `terces_sec_*` placeholders and swaps real credentials only on egress to `allowed_hosts`.

## CLI Quick Reference (`terces` / `terces`)

```bash
terces doctor
terces login --host https://terces.<org>.workers.dev --token <tok>
terces session create --secret OPENAI_API_KEY --ttl 3600 --format dotenv
terces session revoke ss_...
terces find bwf-prod stripe cloudflare
terces generate --name WEBHOOK_SECRET --kind symmetric_key --algorithm csprng-256-base64url --host api.example.com --provider example --rotation-url https://dashboard.example.com/webhooks
terces create --name STRIPE_SECRET_KEY --clipboard
terces share sec_... --to alice@bwf.chat
terces compare sec_... --clipboard
terces run --secret sec_... -- bun dev
terces rotate sec_...
terces audit --revoked-email bob@bwf.chat
terces import-1password --all-environments --local
terces sync --dry-run
terces docs sandboxes
```
