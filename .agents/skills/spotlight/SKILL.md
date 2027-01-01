---
name: spotlight
description: Base for everything shown with the spotlight component - media, words and steps in a popover, dialog, card or hover. Use when making, changing or checking one. For a specific use, load spotlight-whats-new, spotlight-feature or spotlight-tutorial, which build on this.
---

# Spotlight

One component: optional media, words, optional steps. Only the place around it changes. Run the commands from the repo root.

| Where                                     | What                                             |
| ----------------------------------------- | ------------------------------------------------ |
| `packages/seven/controls/spotlight.blood` | The component. Never write a one-off copy of it  |
| `packages/desktop/src/spotlight.blood`    | Each spotlight of the app: words, place, when    |
| `packages/desktop/assets/spotlight`       | Its films, `<name>-dark.film` and `-light`       |
| `packages/i18n/locales/{en,es}`           | Its words, `spotlight.*` in `desktop-shell.json` |

## Pick the use

| It says                               | Skill                 |
| ------------------------------------- | --------------------- |
| What changed since you were last here | `spotlight-whats-new` |
| This one thing is new                 | `spotlight-feature`   |
| How to do this, step by step          | `spotlight-tutorial`  |

The changelog in Changes shows landed changes the same way (`packages/seven/threads/highlight.blood`). Its steps are the `Spotlight:` lines of the landing's entry, so nothing is added to the app: `bwf land --template`.

## Shape

| Shape             | Size                                  | When                                        |
| ----------------- | ------------------------------------- | ------------------------------------------- |
| Words below       | 360 wide, media 16:10, steps are dots | The default                                 |
| Words to the side | 680x320, media 5:4, steps are a list  | Steps worth jumping between                 |
| Hover             | 280 wide, one step, nothing to press  | An explanation of what is under the pointer |

`spotlight_popover` by default. `spotlight_dialog` only when there is nothing on the page to point at. `spotlight` as a `.Card` only on an empty page. `spotlight_hover` for the hover.

## Add one

1. Words in both languages, then `bun script/generate-i18n.ts && bunx oxfmt packages/i18n/src/generated.ts`.
2. In `spotlight.blood` of the app, a new `SpotlightId`. The compiler then names each place to fill in:
   - `kept`: the name the account remembers it by. A new name shows it to everybody once more.
   - `films`: one for each step.
   - `spotlight_of`: title, steps, last button.
   - `spotlight_places`: the parts it explains. The first that is on screen is lit.
3. `next_spotlight`: when it opens by itself. Leave it out if only a menu opens it.
4. A menu item that sends `.Spotlight(.Open(id))`, so that it can be found again.

## Words

- Title: what the person can do, at most 5 words. No "Introducing", no exclamation mark.
- Text: one or two short sentences, at most 100 characters. Say what to press and what happens.
- Name things as the app writes them. No code words.
- At most 5 steps. One idea in each.
- The last button names what happens next ("Open Issues"). "Done" if nothing does.

## Media

1. Film the real feature with `script/film.ts`, against `script/dev-backend.sh`. Dark and light. Spotlights are off by themselves in an app that is driven or filmed; `BWF_SPOTLIGHTS=1` turns them on. No errors, no real people's data.
2. Cut each step:

   ```bash
   bun .agents/skills/spotlight/media.ts film.mp4 compare-dark --from 13 --for 7 --crop 1290,308,1040 --side --app
   ```

   It writes a loop and a still to look at in `tmp/spotlight`, and with `--app` the film for the app. `--crop` counts in pixels of the film. Leave out `--side` for words below and hover. `--large` is for the changelog, without `--app`.

3. Look at the still and at the first and last picture of the loop:

   ```bash
   ffmpeg -v error -y -i tmp/spotlight/compare-dark.mp4 -vf "select='eq(n,0)+eq(n,209)',tile=2x1" -frames:v 1 tmp/spotlight/ends.png
   ```

   `209` is seconds × 30 − 1.

## Gotchas

- Crop to the part that changes. A whole window at 360 wide can't be read.
- A crop that fits the end of a loop can cut the start in half. That is what the two pictures are for.
- Nothing may be cut in half at the edge: buttons, lines of text, the pointer.
- Keep two corners of the media quiet: the close button is at the top right when the words are below, and the pause button at the bottom right always.
- Each film adds about 0.5 MB to the app. Delete the films of a spotlight that is gone.
- Start the loop after the page has finished moving. A half-faded page shows as a ghost each time it repeats.

## Behavior

- Opens by itself once per person, on whatever computer. One for each start of the app. Afterwards it is found again from a menu.
- It stays open while the page is used, moves to what each step explains, and lights that up. No arrow, no ring.
- Films loop. Nothing moves to the next step by itself.
- Pausing shows the still.

## Check

Run the app with `BWF_SPOTLIGHTS=1` and go through every step in dark and light. Press each button and Escape, use the page under it, open the side panel, hide the sidebar. Then start the app again: it stays closed.
