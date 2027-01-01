# BWF Braid MCP App Plugin

A small card for landing: what landed, or why it didn't, and what is waiting to land.

## Install / Update

```bash
bash script/setup-braid-plugin.sh
```

This builds the self-contained UI bundle (`dist/land-card.html`) and installs the finished plugin into `~/.gemini/config/plugins/bwf-braid` (automatically run by `script/env-setup.sh` and `bun install`).

## Tools

- `bwf_land_status`: what this branch still has to land, and the newest commits on main with their proof (also in the side pane `+` menu as **BWF Braid**).
- `bwf_land`: runs `bwf land --json`. HEAD's message has to hold a changelog entry (`bwf land --template`). `status` is `landed` only when main has the commit, `ready` after a dry run, and `not_landed` otherwise, with `reason`, `error` and `next`.

Both declare their answer as an output schema (`src/answer.ts`). People see it on the card, and agents get it as a few lines of text, so an agent replies with one short sentence at most.
