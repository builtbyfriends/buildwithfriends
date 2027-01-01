# Reference album

Pictures to look at while designing: <https://reference.buildwithfriends.dev/index.html>. The page asks for the same Cloudflare sign-in as Braid.

| Album              | What is in it                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dither`           | Dither and halftone, alone and behind app windows. Other people's work: look, don't ship.                                                                        |
| `open-ground`      | The inked marketing world: seven story plates, the builder, the ship, the sky, the five friends, the banner and the icon. Made for Build with Friends.           |
| `marketing`        | Finished pictures for the marketing page: scenes, logos, screenshots and the game image. Listed in `marketing/assets.md`.                                        |
| `changes-launch`   | The launch video about Changes, its post text, stills and source. Listed in `marketing/assets.md`.                                                               |
| `opencode-desktop` | Every settings page of OpenCode Desktop 2.6.7 in dark mode. `syntax-themes.json` has the dark and light code colors of its 47 themes.                            |
| `space-colony`     | Ring and cylinder colonies, and 1980s and 1990s painted animation backgrounds. For the setting in `marketing/setting.md`. Other people's work: look, don't ship. |

The files are in the private R2 bucket `bwf-reference`. `album.json` lists each album with its pictures and captions, and `index.html` draws the page from it.

## Look at a picture from a terminal

`cf` must be signed in to the Build With Friends account (`cf auth whoami`).

```bash
cf r2 objects get album.json --bucket-name bwf-reference > /tmp/album.json
cf r2 objects get opencode-desktop/05-appearance-theme-picker.png --bucket-name bwf-reference > /tmp/theme-picker.png
```

## Add a picture

1. Look at the picture first. Leave out names, addresses, keys and private projects.
2. Upload it to the folder of its album, with a short name in lowercase and hyphens:

   ```bash
   cf r2 objects put dither/new-picture.jpg --bucket-name bwf-reference --content-type image/jpeg --file new-picture.jpg
   ```

3. Get `album.json`, add the picture's `key` and `caption` to its album, and upload it again:

   ```bash
   cf r2 objects put album.json --bucket-name bwf-reference --content-type application/json --file /tmp/album.json
   ```

For a video or another file, `key` is the picture that the page shows, and `file` is the file that it opens.

A new album is a new entry in `album.json` with an `id`, a `title`, an `about` and its `pictures`. Add a line for it to the table above. If the pictures are other people's work, say so in `about`.
