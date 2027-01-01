---
name: spotlight-tutorial
description: Teach a flow in the desktop app step by step, with a popover that moves to what each step explains. Use when asked for a tutorial, onboarding, a guided tour or first-run help.
---

# Tutorial

Load the `spotlight` skill first: shape, words, media and checks are there. This is only what differs.

- **Shape:** words below, 2 to 5 steps with dots, Back and Next.
- **Order:** do the flow yourself in the app first and write down each press. A step is a press that somebody new wouldn't guess. Drop the rest.
- **Place:** each step sits on the control it is about, and that control is lit. Name a second place for when a panel covers the first (`spotlight_places`), or it closes there. Copy `.Build`.
- **Title:** starts with a verb ("Ask for it here"), and the steps read as a sentence in order.
- **Media:** one loop for each step, from one film of the whole flow, so names and data match.
- **When:** the first time someone opens the page. Closing it at any step counts as seen, and it can be started again from the page's menu.
- **Last button:** starts the real thing ("Start building").

On an empty page use a card in its middle instead. For the same tutorial away from its page, use a dialog with words to the side.
