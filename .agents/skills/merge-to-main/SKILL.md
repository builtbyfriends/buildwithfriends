---
name: merge-to-main
description: Use when preparing to merge or push a change to main in this repository. Covers size, verification with evidence, checks, and commit messages.
---

# Landing Code via Braid + Cloudflare Artifacts

This repository has **no pull requests** and **no direct GitHub workflows**. Never run `gh pr create`, never open a PR, and never push directly to GitHub `main`. All code lands through **Braid + Cloudflare Artifacts** (local Tier-1 CI receipt + uploaded `Proof:` evidence → `shadow-main` merge queue → `main`, shadowed one-way to GitHub with identical SHAs). See `docs/braid.md`.

## 1. Size and Scope

- Work from the latest `origin/main`. If you use a branch, name it with at most three hyphen-separated words and no slashes or type prefixes.
- Inspect `git diff --stat origin/main...HEAD`. Merge one logical change at a time, and split a diff that combines independent features.

## 2. Verify

Verification is using the feature, with evidence. Tests, linting, type checks, and builds are not verification. Never merge or hand over work as unverified. If you are blocked, follow the "If blocked" rule in `AGENTS.md`.

- **Desktop**: drive `./app` end-to-end against the real backend (`script/dev-backend.sh`). Check with one picture while working. After the last edit, film any interactive feature (typing, searching, clicking, navigating, creating/editing, streaming, sync/voice) **once**, in dark mode, with `bun script/film.ts`. Use only a picture for small visual changes that don't require an interaction (see `packages/desktop/AGENTS.md` and `docs/agent-process.md`).
- **Services and packages**: send real traffic through the running service and keep the live logs.

To sign in to the app without an inbox, run it on `script/dev-backend.sh`.

Write the changelog entry (section 5) now. Show the user that entry rendered directly as readable prose with embedded pictures and clickable links (never inside a raw code block or text snippet), because it is what the changelog will say. Don't ask before landing: verify, land, then show the evidence.

## 3. Proof

Upload captured screenshots, videos, and live logs so reviewers and Braid can render them directly on the change:

```bash
bun script/proof.ts <file1> [file2 ...] --label "<description>"
```

- **Transports (`--via auto`)**: uses Braid Hub when `BRAID_URL` (or `--braid`) and `BRAID_AUTH` are set (pass `--change <id>` to attach directly to a Braid change), or falls back to the Cloudflare `cf` CLI (`cf auth login`). Pass `--dry-run` to preview keys and tags without uploading.
- **Commit trailers**: paste the printed `Proof:` lines at the end of your commit message so Braid automatically discovers and renders them:
  ```text
  Proof: <label> | <url>
  ```
- **PR / change description**: paste the printed `## Proof` Markdown block (`- ![<label>](<url>)` for images, `- [proof: <label>](<url>)` for videos/logs/links) into any PR or change description.

## 4. Run the Checks

- **`packages/desktop/` (Blood)**: run `cd packages/desktop && blood check && blood lint && blood build desktop.main -o app`. Do not add new UI checks to `src/checks.blood`.
- **`packages/voice/` (Blood)**: run `packages/voice/tools/check.sh`.
- **TypeScript packages & services**: run `bun run lint`, `bun run lint:effect-simplifications`, and `bun run typecheck:tsc` (CI uses `tsc`, not `bun check`).
- Run relevant TypeScript tests from the affected package or service directory (never from repo root).

## 5. Commit Message

Use `type(scope): summary`, where type is `feat`, `fix`, `docs`, `chore`, `refactor`, or `test`. The scope is optional and must be a single `[a-zA-Z0-9-]+` package or area name. Append `Proof: <label> | <url>` trailers for logs and other evidence that isn't in the entry.

The message also holds the **changelog entry**. `bwf land` and Braid's gate both refuse a landing without a complete one. `bwf land --template` prints it with its rules:

```text
feat(desktop): show the state of each model source

Title: You can see which models work before you ask one
For: people
Why: "It's not clear what's working and what's not working" | Alex | https://...
Before: A list of models without any state | shots/before.png
Now: Settings says whether each model is ready | shots/settings.png
Now: A chat names the sign-in that failed and lets you fix it | shots/fix.mp4
Tried: Broke a sign-in, asked a bot, fixed it from the chat, and the bot went on | shots/fix.mp4
```

- A change is something that is different for people who use the app or read the docs. It isn't a commit.
- Take the **Before** picture before you start. If you didn't, run the previous release, which is tagged (`git tag --sort=-creatordate`). If that can't be done, write `| no picture: <why>` instead, and never pass off another picture as the old version.
- **No evidence, no landing.** Every **Tried** line needs the film, picture or log that shows exactly what it says, from this version. Look at it before you land: an error in it means that the change isn't ready. If you can't try it, ask for what unblocks you.
- Files can be on your machine: `bwf land` uploads them and puts their links in the message.
- `For: nobody | <why nobody notices>` is for work under the hood. It needs only Title, Why and Tried, with a log or a picture as its evidence.
- Worth showing? Add up to 5 `Spotlight: <what they can do> | <what to press, and what happens> | <.film or picture>` lines, and Changes shows it large. Before and now is its first step by itself. Cut each film with the `spotlight` skill and `--large`.
- If one change takes several landings, add `Part-of: <first commit>` to the later ones.

## 6. Land via Braid + Cloudflare Artifacts

Do not push directly to GitHub or open a PR. Land your verified commit with local Tier-1 CI receipts and `Proof:` trailers through Braid (`bwf land`), which admits it to `shadow-main` on Cloudflare Artifacts, shadows every commit one-way to GitHub, and then automatically runs pending DB migrations and deploys any affected Cloudflare Workers (`--no-deploy` to skip). Never force-push `main`.
