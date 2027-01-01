---
name: research
description: Spawn a tracked, variance-tested swarm of fast parallel subagents (4, 8, 12, or 20) to research practical and academic ways someone has solved the current problem, then synthesize and log signal-vs-cost metrics.
---

# Research

1. Pick a balanced-random swarm size (`4`, `8`, `12`, or `20`) and stratified lenses:
   ```sh
   bun script/research-track.ts pick
   ```
   (Pass `--size <n>` only if the user explicitly requests a count.)
2. Spawn exactly `size` fast, low-cost read-only subagents in parallel, giving each one its assigned lens from `pick` so they don't repeat the same results.
3. Keep each agent's response short and concrete (real systems, repos, papers, tradeoffs — no generic advice).
4. Synthesize the results into a deduplicated map of approaches, key tradeoffs, and a clear recommendation.
5. Log the run to `~/.bwf/research-runs.jsonl`:
   ```sh
   bun script/research-track.ts log --id <id> --skill research --size <n> --topic "<topic>" --lenses "<ids>" --unique <k> --redundant <r> --gems <g> --wall-s <sec>
   ```
   View results anytime with `bun script/research-track.ts report`.
6. Before starting heavy implementation after research, suggest `/compact` or a fresh session with the chosen summary.
