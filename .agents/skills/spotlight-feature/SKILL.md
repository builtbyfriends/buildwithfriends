---
name: spotlight-feature
description: Announce one new feature inside the desktop app with a popover at the place where the feature lives. Use when asked to advertise, announce or point out a new feature.
---

# New feature

Load the `spotlight` skill first: shape, words, media and checks are there. This is only what differs.

- **Shape:** words below, one step, no dots. A small blue "New" above the title.
- **Place:** on the control that opens the feature, in a part of the app that is already on screen. Never cover the feature itself.
- **Set:** `fresh: true` for "New", `later: true` for "Not now", `last` for the other button. Copy `.Issues`.
- **Buttons:** "Not now", and one that opens the feature ("Open Issues"). Both mean it was seen.
- **When:** once, when the person can use the feature. Not to somebody who has used it, and never two in one start of the app.
- **Media:** one loop of the moment that makes it worth having, not a tour. The result is on screen for the last second.
- **Text:** what it lets you do, then what others see, since everything here is shared.

If it takes more than one step to explain, use `spotlight-tutorial`, and let the button here start it.
Remove the announcement after two weeks.
