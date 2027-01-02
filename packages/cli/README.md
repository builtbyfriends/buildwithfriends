# `@bwf/cli` (`bwf`)

Unified Build with Friends CLI written in Blood (`v0.0.28`, `std`-only).

## Install

### In a sandbox or developer machine

```sh
# From a local checkout (builds with Blood and installs to ~/.local/bin/bwf)
sh packages/cli/tools/install.sh

# Or fetch a prebuilt release binary (macOS arm64, Linux x86_64/arm64)
curl -fsSL https://raw.githubusercontent.com/builtbyfriends/buildwithfriends/main/packages/cli/tools/install.sh | sh
```

### Build locally

```sh
blood build cli.main -o packages/cli/bwf
```

## Commands

### Auth & Workspace (works anywhere with `bwf login` or `BWF_TOKEN` & `BWF_HOST`)

- `bwf login [--local] [--email <e>] [--code <c>] [--token <t>] [--host <u>]` — sign in and save credentials to `~/.config/bwf/credentials.json` (`--local` auto-reads the 6-digit OTP from `.cloudflare/dev-backend/auth.log` and mints a `bwf_agent_*` token)
- `bwf logout` — remove saved credentials
- `bwf status [--json]` — checks auth, host reachability, and repo context
- `bwf mcp tools [--json]` / `bwf mcp call <tool> [json-args]` — calls `POST /api/mcp`
- `bwf issue <list|get|save|comment|delete>` — manage space/project issues via MCP
- `bwf decision <post|poll>` — post/poll Attention Inbox decision cards
- `bwf checklist update --key <k> --context <c> --step <s>...` — update live checklist
- `bwf prefs [personal|space|all]` — read standing preferences
- `bwf secret <doctor|login|serve|session|find|generate|create|share|compare|rotate|audit|import-1password|sync|run|docs>` — agent-first, zero-knowledge secret vault & remote sandbox proxy (powered by [`terces`](../terces/README.md); full CLI reference in [`packages/terces/docs/cli.md`](../secret/docs/cli.md)):
  - `bwf secret doctor` — verify Bun, native post-quantum WebCrypto (`ML-KEM-768`/`ML-DSA-65`), auth config, and remote `/health`
  - `bwf secret login --host <url> [--token <tok>]` — save remote vault credentials to `~/.config/terces/auth.json` (`0600`)
  - `bwf secret serve [--db <path>] [--port 14321]` — start a self-hosted SQLite vault + remote proxy + MCP server
  - `bwf secret session <create|list|revoke>` — mint/revoke short-lived remote sandbox sessions (`--secret <NAME> --ttl 3600 --format dotenv`) emitting opaque `terces_sec_*` placeholders + `/p/...` proxy URLs
  - `bwf secret find <queries...> [--local]` — batch fuzzy search returning opaque `terces://secret/...` refs + suggestions (never raw values)
  - `bwf secret generate --name <N> --host <H> --rotation-url <URL> [--algorithm csprng-256-base64url|ml-kem-768|ml-dsa-65] [--share <email>] [--local]` — blind PQ secret generation inside the vault
  - `bwf secret create --name <N> [--host <H>] [--rotation-url <URL>] [--clipboard|--stdin] [--share <email>] [--local]` — private-input ingestion (never CLI args; auto-infers common providers)
  - `bwf secret share <sec_id> --to <alice@bwf.chat> [--local]` — share by email (`use` capability by default; recipients never have to see plaintext)
  - `bwf secret compare <sec_id> --clipboard|--stdin [--local]` — blind constant-time equality check
  - `bwf secret rotate <sec_id> [--algorithm <A>] [--local]` / `bwf secret audit [--revoked-email <email>] [--local]` — rotate secrets and inspect offboarding queues
  - `bwf secret import-1password --all-environments [--share <email>] [--dry-run] [--local]` (or `--env-file <path>` / `--stdin`) — blindly migrate 1Password Environments with auto-inferred hosts and rotation URLs
  - `bwf secret sync [--name <filter>] [--share <email>] [--dry-run]` — push local SQLite vault secrets to the remote vault
  - `bwf secret run --secret <sec_id|NAME> -- <cmd...>` — run `<cmd>` behind a local phantom-token reverse proxy while scrubbing stdout/stderr and stripping vault tokens from child `env`
  - `bwf secret docs [overview|sandboxes|cloudflare|coworkers|mcp]` / `bwf secret <cmd> --help` — built-in CLI guides and per-command help

### Repo Workflows (inside a BWF checkout)

- `bwf dev <backend|app|code|desktop>` — run local backend, multi-step desktop/daemon/voice/transcribe build, or print sign-in code
- `bwf check [all|ts|lint|changed|effect|codegen|blood|desktop|voice|braid|cli] [--tsc]` — deterministic exit codes (`10` lint, `11` typecheck, `12` codegen drift, `13` blood check, `14` test failure)
- `bwf verify <attention|sfu|bot-storm|ai-bridge|social|turn|wasm> [--local]` — run verification suites with saved credentials and local TLS/gateway env wired automatically
- `bwf snap <state> [--dark|--light] [--frames N] [--out path.png] [--local] [--upload --label L]` — build `packages/desktop/app`, capture headless PNG from `packages/desktop`, and optionally upload proof
- `bwf braid <land|sync|sem|find-break|merge-file|changes|runs|watch|status|version>` — built-in Braid plugin (also installed as the `braid` wrapper by `install.sh`)
- `bwf land [--template] [--proof file...] [--label L] [--domain D] [--braid-url U] [--skip-checks] [--dry-run] [--json]`: reads the changelog entry in HEAD's message (`--template` prints the format) and refuses without a complete one, checks what the branch touches, uploads the entry's pictures and attaches `Proof:` trailers, and hands the commits to Braid Gate as one landing. It says "Landed" only after reading main and finding the commit there. When another change lands first, it puts the branch on top of that one and tries again, as GitHub's merge button does, so only a real conflict stops it. Exit code `4` means that Braid has the commit but main doesn't yet, so run it again. `--json` prints one object: `ok`, `status` (`landed`, `ready` or `not_landed`), `reason`, `error`, `next`, `sha`, `subject`, `url`, `checks`, `proofs`, `log`

## Plugins

`bwf` dispatches external subcommands via an explicit registry and `PATH` discovery:

- `bwf plugin list [--json]` — list built-in (`braid`), registered, and `PATH`-discovered (`bwf-<name>`) plugins
- `bwf plugin add <name> <path> [--json]` — register an executable in `~/.config/bwf/plugins/plugins.json` (`0700`/`0600`; override dir with `BWF_PLUGIN_DIR`)
- `bwf plugin remove <name> [--json]` — unregister a plugin

Resolution order for `bwf <cmd> [args...]`:

1. Built-in `bwf` commands (never shadowed; `plugin add` rejects built-in names)
2. Registered plugins in `plugins.json`
3. `bwf-<cmd>` executables in `~/.local/bin` or `PATH`

Plugins inherit stdin/stdout/stderr and exit code, and receive `BWF_PLUGIN_HOST=bwf`, `BWF_PLUGIN_NAME=<name>`, and `BWF_REPO_ROOT=<path>`.
