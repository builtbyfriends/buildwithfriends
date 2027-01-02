# Marketing

buildwithfriends is software for building software. A team and AI share one chat. The running app is next to the chat.

## Rules

- **Name:** buildwithfriends. One word, lowercase.
- **Files:** see [assets.md](assets.md).
- **Example:** [Open Games](https://github.com/nvsd/open-games), an open-source game store that takes 0% from developers. Use real apps only.
- **Page:** headline, one or two sentences, email form, the app, footer. No other sections.
- **Video:** show the whole feature first. Then show its parts.
- **Background:** the space colony in [setting.md](setting.md).
- **Art:** painted. See [art-style.md](art-style.md).
- **The app on the page:** a copy that responds to clicks, recorded from the current app, light and dark. Sample data. No server. Phones show screenshots. No errors visible.
- **Action:** join the beta by email. No pricing, credits, or plans.
- **Claims:** shipped features only.
- **People:** Zack, Joe, Louis. See [Example data](#example-data).
- **Games:** the featured game is 0 A.D. by Wildfire Games. It is free and open source. The other games are invented. Do not show other real games: the Open Games sample data contains some. Replace them.
- **Credit:** the page footer names 0 A.D., Wildfire Games and CC BY-SA 3.0, and says the image is cropped.
- **Logo:** cut from the scene paintings. See [art-style.md](art-style.md).
- **Bots:** model name and logo. No mascots.
- **Design system:** Seven Years (`packages/seven`).

## Layout

Live at <https://buildwithfriends.dev>. Code: [services/site](../services/site).

- **Order:** logo and sign-in link, headline, sentence, email form, the app, footer.
- **Headline and sentence:** one line each on desktop. Centered.
- **The app:** 1384 px wide on a 1440 px screen. Maximum 1680 px. Side margin 28 px.
- **Fold:** on a 1440 × 900 screen, a quarter of the app is below the first screen.
- **Phone:** the chat, then the running app below it.

## Text

- **Headline:** Building is better with friends
- **Sentence:** One chat for your team and AI, with the software you're building running beside it.
- **Button:** Join the beta
- **After sign-up:** You're on the list. We'll email you when your invite is ready.

- **Invalid email:** Check the email address.
- **Failed sign-up:** That didn't work. Try again in a minute.

## Beta emails

- **Stored in:** the D1 database `bwf-site`, table `beta_signup`. Columns: `email`, `created_at`. One row per address.
- **Not in:** the app database. The website has no access to it.
- **Read the list:** in `services/site`, run `bun run beta`.
- **Limit:** 5 attempts per minute per IP address.

## Example data

For the marketing page, its screenshots, and its mockups. Run `bwf staging setup` (`bwf staging -h`, [open-games-staging.md](../docs/open-games-staging.md)) to seed, reset, or drive live multiplayer personas in `open-games`.

- **Space:** Open Games
- **Users:** Zack (signed in, writes first), Joe, Louis. Joe and Louis are in the Standup voice channel. Initials as pictures. No last names or email addresses.
- **Model:** Claude Sonnet 5.6, with its logo
- **Projects:** Developer portal, 0% launch
- **Text channels:** general, game-devs
- **Voice channels:** Standup
- **Build channels:** store (open), launcher, server
- **Running app:** the Open Games store. Featured game: 0 A.D., free.

## Undecided

- The scene in the app icon.
