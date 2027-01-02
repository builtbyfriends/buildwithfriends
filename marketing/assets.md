# Assets

52 files, and the Changes launch video. Album: <https://reference.buildwithfriends.dev/index.html#marketing>. Cloudflare sign-in required. Files: R2 bucket `bwf-reference`, folder `marketing`. To add or replace a file, see [docs/reference.md](../docs/reference.md).

## Scenes

2048 × 1536 PNG. Use the light file in light mode and the dark file in dark mode.

| Scene        | Light mode                                                                         | Dark mode                                                                        |
| ------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **Valley**   | [light](https://reference.buildwithfriends.dev/marketing/scene-valley-light.png)   | [dark](https://reference.buildwithfriends.dev/marketing/scene-valley-dark.png)   |
| **Rooftops** | [light](https://reference.buildwithfriends.dev/marketing/scene-rooftops-light.png) | [dark](https://reference.buildwithfriends.dev/marketing/scene-rooftops-dark.png) |
| **Coast**    | [light](https://reference.buildwithfriends.dev/marketing/scene-coast-light.png)    | [dark](https://reference.buildwithfriends.dev/marketing/scene-coast-dark.png)    |
| **Yard**     | [light](https://reference.buildwithfriends.dev/marketing/scene-yard-light.png)     | [dark](https://reference.buildwithfriends.dev/marketing/scene-yard-dark.png)     |
| **Orbit**    | [light](https://reference.buildwithfriends.dev/marketing/scene-orbit-light.png)    | [dark](https://reference.buildwithfriends.dev/marketing/scene-orbit-dark.png)    |

## Logos

Header logos are transparent. The app icon and the name are on paper.

| Scene        | Header                                                                                                                                                                 | App icon                                                                                                                                                                                                                                          | Name                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Valley**   | [light](https://reference.buildwithfriends.dev/marketing/header-valley-light.png), [dark](https://reference.buildwithfriends.dev/marketing/header-valley-dark.png)     | [light](https://reference.buildwithfriends.dev/marketing/icon-valley-light.png), [dark](https://reference.buildwithfriends.dev/marketing/icon-valley-dark.png), [dev](https://reference.buildwithfriends.dev/marketing/icon-valley-dev.png)       | [light](https://reference.buildwithfriends.dev/marketing/name-valley-light.png), [dark](https://reference.buildwithfriends.dev/marketing/name-valley-dark.png)     |
| **Rooftops** | [light](https://reference.buildwithfriends.dev/marketing/header-rooftops-light.png), [dark](https://reference.buildwithfriends.dev/marketing/header-rooftops-dark.png) | [light](https://reference.buildwithfriends.dev/marketing/icon-rooftops-light.png), [dark](https://reference.buildwithfriends.dev/marketing/icon-rooftops-dark.png), [dev](https://reference.buildwithfriends.dev/marketing/icon-rooftops-dev.png) | [light](https://reference.buildwithfriends.dev/marketing/name-rooftops-light.png), [dark](https://reference.buildwithfriends.dev/marketing/name-rooftops-dark.png) |
| **Coast**    | [light](https://reference.buildwithfriends.dev/marketing/header-coast-light.png), [dark](https://reference.buildwithfriends.dev/marketing/header-coast-dark.png)       | [light](https://reference.buildwithfriends.dev/marketing/icon-coast-light.png), [dark](https://reference.buildwithfriends.dev/marketing/icon-coast-dark.png), [dev](https://reference.buildwithfriends.dev/marketing/icon-coast-dev.png)          | [light](https://reference.buildwithfriends.dev/marketing/name-coast-light.png), [dark](https://reference.buildwithfriends.dev/marketing/name-coast-dark.png)       |
| **Yard**     | [light](https://reference.buildwithfriends.dev/marketing/header-yard-light.png), [dark](https://reference.buildwithfriends.dev/marketing/header-yard-dark.png)         | [light](https://reference.buildwithfriends.dev/marketing/icon-yard-light.png), [dark](https://reference.buildwithfriends.dev/marketing/icon-yard-dark.png), [dev](https://reference.buildwithfriends.dev/marketing/icon-yard-dev.png)             | [light](https://reference.buildwithfriends.dev/marketing/name-yard-light.png), [dark](https://reference.buildwithfriends.dev/marketing/name-yard-dark.png)         |
| **Orbit**    | [light](https://reference.buildwithfriends.dev/marketing/header-orbit-light.png), [dark](https://reference.buildwithfriends.dev/marketing/header-orbit-dark.png)       | [light](https://reference.buildwithfriends.dev/marketing/icon-orbit-light.png), [dark](https://reference.buildwithfriends.dev/marketing/icon-orbit-dark.png), [dev](https://reference.buildwithfriends.dev/marketing/icon-orbit-dev.png)          | [light](https://reference.buildwithfriends.dev/marketing/name-orbit-light.png), [dark](https://reference.buildwithfriends.dev/marketing/name-orbit-dark.png)       |

## Screenshots

Captures of the real app, 2027-01-02, with the [example data](MARKETING.md#example-data). The model's replies were scripted. The edits and the running store are real.

| Picture                    | Light mode                                           | Dark mode                                          |
| -------------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| **Desktop:** the app       | [light](../services/site/public/img/app-light.webp)  | [dark](../services/site/public/img/app-dark.webp)  |
| **Phone:** the chat        | [light](../services/site/public/img/chat-light.webp) | [dark](../services/site/public/img/chat-dark.webp) |
| **Phone:** the running app | [light](../services/site/public/img/live-light.webp) | [dark](../services/site/public/img/live-dark.webp) |

The desktop screenshots are shown until the copy of the app has loaded, and without JavaScript.

## Copy of the app

Recorded from the real app with the [example data](MARKETING.md#example-data). Files: [services/site/public/app](../services/site/public/app).

- **Screens:** one JSON file each in `light` and `dark`. Each is the list of shapes, text, icons and pictures that the app drew, and its buttons.
- **Player:** [replica.js](../services/site/public/replica.js). Draws the list on a canvas.
- **Which screens, and where buttons lead:** [replica-screens.ts](../script/replica-screens.ts).
- **Record again when the app changes:** start the app with `--inspect-socket`, sign in to a space with the example data, then run `bun script/record-replica.ts --socket <socket> --images <folder> --out services/site/public/app`.
- **Store:** static pages of [Open Games](https://github.com/nvsd/open-games), MIT license. Sign-in and purchases do nothing.
- **Fonts:** Inter and JetBrains Mono, SIL Open Font License. License texts are next to the fonts.
- **Emoji:** Noto Emoji. See [packages/seven/emoji](../packages/seven/emoji).

## Changes launch video

Approved 2027-01-01. Album: <https://reference.buildwithfriends.dev/index.html#changes-launch>. Files: folder `changes-launch`.

- **Video:** [changes-marketing.mp4](https://reference.buildwithfriends.dev/changes-launch/changes-marketing.mp4). 27.5 seconds, 1920 × 1080, no sound.
- **The page on its own:** [changes-demo.mp4](https://reference.buildwithfriends.dev/changes-launch/changes-demo.mp4). 19.5 seconds, 2688 × 1624, no sound.
- **Post text:** [post.txt](https://reference.buildwithfriends.dev/changes-launch/post.txt).
- **Source:** [changes-source.zip](https://reference.buildwithfriends.dev/changes-launch/changes-source.zip). Film code, recording, covers, scripts, and instructions.

## Game

- **File:** [game-0ad.png](https://reference.buildwithfriends.dev/marketing/game-0ad.png). Cropped.
- **Game:** [0 A.D.](https://play0ad.com/) by Wildfire Games.
- **Source:** the second screenshot on [Flathub](https://flathub.org/apps/com.play0ad.zeroad).
- **License:** [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). Credit is required. The cropped image has the same license.
