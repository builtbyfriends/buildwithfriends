---
name: spotlight-whats-new
description: Make the "What's new" popover of the desktop app from the changelog entries of its landings. Use when asked for release notes, a changelog, or what's new inside the app.
---

# What's new

Load the `spotlight` skill first: shape, words, media and checks are there. This is only what differs.

- **Shape:** words to the side, at the person's own row at the foot of the sidebar, whose menu opens it again. With the sidebar hidden it is a dialog. Title "What’s new", last button "Done", and "All changes" opens Changes.
- **When:** the first time the app opens after an update, at most once a week. Nearly every landing is a release, so never one for each version. Somebody who just signed up never gets it.
- **Where:** replace the steps and films of `.News` in `packages/desktop/src/spotlight.blood`, and give it a new `kept` name with the month.
- **Steps:** 1 to 3, the change most people will notice first. Fewer than that worth telling: don't show it.

## Collect

Every landing carries an entry. List those of the last week:

```bash
git fetch origin main
git log origin/main --since="7 days ago" --format='%n%h%n%B' | grep -E '^[0-9a-f]{7,}$|^(Title|For|Now|Part-of):'
```

- Take `For: people` only. Join entries that share a `Part-of`.
- Leave out fixes, unless people were waiting for one.
- Shorten `Title` to the step's title and `Now` to its text. Say only what the entry says.
- Landings before 2026-12-30 19:49 UTC have no entry.
- `Now` and `Tried` link films. They were made as proof, so look before you cut one: test data, "Connecting" or an old look means filming again.
