# Using Braid (Agent Quick Reference)

All code lands through **Braid + Cloudflare Artifacts** (`https://bwf-braid-gate.buildwithfriends.workers.dev`). Never open GitHub PRs (`gh pr create`) or push directly to GitHub `main` — Braid shadows every commit one-way to GitHub automatically.

## Landing Flow

1. **Get an isolated fork** (only Braid Gate has write access to `bbf/bwf`):
   - `POST /forks` `{ "taskId": "<id>" }` → returns `{ forkName, remote, token }` (short-lived write token scoped to `task-<id>`).
2. **Run local Tier-1 CI** on your own compute before submitting:
   - TS (`packages/{schema,protocol,core,db,client,i18n,terces}`, `services/*`): `bun run lint` (`ts:lint`) + `bun run typecheck:tsc` (`ts:typecheck`)
   - Blood desktop/seven: `cd packages/desktop && blood check && blood lint && blood build desktop.main -o app` (`blood:desktop`)
   - Blood braid / voice: `packages/braid/tools/check.sh` (`blood:braid`), `packages/voice/tools/check.sh` (`blood:voice`)
3. **Upload Proof + scrubbed chat context:**
   - The changelog entry in the commit's message, with its pictures: `bwf land --template` prints the format.
   - Visual/runtime proof (required for `packages/desktop/`, `packages/seven/`, `services/`):
     `bun script/proof.ts <file...> --label "<what was verified>"`
   - Chat provenance (mechanical secret scrubbing → `bwf-context` R2, never mirrored to GitHub):
     `POST /context` → returns `Chat-Ref: r2://bwf-context/<sha256>`.
4. **Land onto `shadow-main`:**
   - `POST /bundles/land` with `{ id, commitSha, parentSha, treeSha, baseTestSuiteSha, domain, touchedPaths, intent, entry, author, agent, chatRef, proofs, receipts }`.
   - Missing or tampered checks return `422` with exact `missingChecks` / `remediation` commands — run them and retry.

## After Admission (`shadow-main` → `main`)

- **When main moved:** `bwf land` (or `bwf sync` by itself) rebases the branch onto it. Git merges what it can, Braid merges the rest by function (`packages/braid/src/semantic_merge.blood`), and your own agent answers for a function that both sides changed: opencode, else claude, else `BWF_MERGE_AGENT`. It gets no tools and both reasons (`POST /merge/plan`). `bwf land` stops after an agent merged something. Read it, then run `bwf land` again.
- **The changelog entry:** every landing says what is different for people, who asked for it, how it was before and is now, and how it was tried, with the film, picture or log that shows it. The gate refuses an entry with a file that isn't uploaded. It is in the commit's message, `bwf land --template` prints the format, and `packages/core/src/changes/entry.ts` has the rules for `bwf land` and for the gate, which answers `missing_entry` or `bad_entry`.
- **What Braid keeps of a landing:** the changelog entry as its fields, the reason, the checks with their duration, the changed parts, and what was merged. `GET /landings/<sha>` has it, also for `BRAID_READ_TOKEN`, which the gateway uses for the Changes page.
- **Conversation:** `script/braid-context.ts` sends the conversation with your agent along, and the gate takes secrets out. `--no-chat` sends only the reason. The gateway shows it on the Changes page automatically in development and via `BWF_FLAGS=braid-gate-chats` in production, because everyone who sees a change can then read it.
- **When main broke:** `bwf find-break --check "<command>"` finds the commit, with `POST /verify/bisect` saying which one to try next. With `--undo` it reverts that commit, checks again, pushes, and tells Braid (`POST /landings/<sha>/quarantine`), which files a BWF issue in the linked space. Braid also undoes commits by itself; `find-break` says so when it already did.
- **What a commit changed:** `bwf sem [<commit>]` lists its functions, methods and types.

## Watching Runs

[`services/braid-hub/`](../services/braid-hub/) shows what Braid runs with live logs, the changes, the files and the agent keys, at `https://braid.buildwithfriends.dev`. The gateway reads changes and runs from its API (`BRAID_URL`).

## CLI & Plugins

- **Built-in:** `bwf braid <land|sync|sem|find-break|merge-file|changes|runs|watch|status|version>` (also installed as the `braid` wrapper by `packages/cli/tools/install.sh`).
- **External CLI plugins:** `bwf plugin <list|add|remove>` registers external binaries (such as `disci`) in `~/.config/bwf/plugins/plugins.json`, or put `bwf-<name>` on `PATH`. Built-in commands always take precedence. See [`packages/cli/README.md`](../packages/cli/README.md#plugins).

## MCP App Plugin

- **Auto-installed for every developer & agent:** `bash script/setup-braid-plugin.sh` (invoked automatically by `bun install` and `bun run setup:braid-plugin`) builds [`packages/braid-mcp/`](../packages/braid-mcp/) into `~/.gemini/config/plugins/bwf-braid`.
- Exposes `bwf_land_status` (inline + side-pane **BWF Braid** card) and `bwf_land` (live Tier-1 check receipts + bundle status).

## Push-to-Checkout

- **Push-sync local checkouts:** `bun script/braid-watch.ts` (needs `BRAID_AUTH_TOKEN`; fetches in background; fast-forwards only when clean, never stomps dirty edits).
- **Source:** [`packages/braid/`](../packages/braid/), [`services/braid-gate/`](../services/braid-gate/).
