# `open-games` Staging Space

Reproducible, backdated staging space (`open-games`) for marketing captures, UI/UX testing, performance profiling, and live agent-driven multiplayer demos.

## Quick Start (Local Dev)

```bash
bwf dev backend                                  # start local backend (or BWF_ENABLE_VOICE=0 BWF_OFFLINE=1 script/dev-backend.sh)
bwf staging setup                                # seed medium preset (~210 issues, ~820 backdated msgs, 10 personas)
bwf staging recreate --size large --seed 42      # tear down & re-seed stress preset (~900 issues, ~5,000 msgs)
bwf staging reset                                # wipe DO state, projects, and non-general channels
bwf dev app                                      # open desktop app and join via the printed invite link
```

Run `bwf staging -h` or `bwf staging <verb> -h` for flags on any subcommand.

## Production (`app.bwf.chat`)

Production mode provisions real studio persona accounts (`qa-og-*@bwf.chat`) through `bwf-qa-mailbox` (`qa-mailbox.bwf.chat`).

1. Deploy `services/chat` and `services/api` (`bwf deploy`) so `/t/:tenantID/social/staging/{seed,reset}` is live.
2. Export `QA_MAILBOX_TOKEN` (and optionally `BWF_OWNER_EMAIL` to own the space with your own account):

```bash
export QA_MAILBOX_TOKEN="..."
bwf staging setup --prod --size medium --seed 42
bwf staging recreate --prod --size medium --seed 42
```

> **Security guard:** `/t/:tenantID/social/staging/{seed,reset}` is strictly restricted to space **owners** AND only spaces whose slug is `open-games` or starts with `staging-`.

## Size Presets

| Preset   | Personas | Channels | Projects | Issues | Messages | History Window |
| :------- | :------: | :------: | :------: | :----: | :------: | :------------: |
| `small`  |    6     |    8     |    4     |  ~48   |   ~180   |    21 days     |
| `medium` |    10    |    14    |    6     |  ~210  |   ~820   |    65 days     |
| `large`  |    10    |    22    |    6     |  ~900  |  ~5,000  |    120 days    |

## Agent-Driven Multiplayer Personas

Every seeded persona (`maya`, `devon`, `kenji`, `sara`, `tomas`, `priya`, `eli`, `nora`, `lucas`, `aria`) is a real BWF user with cached OAuth credentials in `.cloudflare/open-games/<env>/state.json`.

### Live Multiplayer Swarm (`bwf staging simulate`)

```bash
bwf staging simulate --personas 6 --interval-ms 4000 --duration-s 120
```

Add `--prod` to run against `https://app.bwf.chat`. Mention any persona (`@maya`, `@devon`, etc.) or post in any channel and the matching persona shows a live typing indicator and replies in real time.

### Subagent / Scripted Actions (`bwf staging act`)

```bash
bwf staging act --as maya history --channel engine-renderer --limit 15 --json
bwf staging act --as maya send --channel engine-renderer --typing-ms 1500 --body "Metal capture looks clean — 6.4ms GPU!"
bwf staging act --as devon react --channel engine-renderer --message msg_... --emoji "🔥"
bwf staging act --as eli issue-create --project release-perf --title "Verify Steam Deck p99" --priority 2
bwf staging act --as eli issue-comment --id iss_... --body "Confirmed 11.9ms median on OLED!"
```
