# Glorb

Sixteen flat characters in Blood, each made of three see-through layers and two eyes. Their looks were traced from the recordings of 2026-12-12. Their motion is that of the earlier glass Glorb.

| File                       | What it does                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `sim/`                     | `glorb.sim`: the glass Glorb's springs, acting, reactions and touch, as moving blobs. No drawing |
| `art.blood`                | Kinds, colors, and reading the traced outlines                                                   |
| `glorb.blood`              | `glorb.Character`: states, reactions, touch, sound                                               |
| `stance.blood`             | Turns the blobs of one tick into flat outlines and a face                                        |
| `draw.blood`               | Draws one picture as straight RGBA                                                               |
| `data/characters.bin`      | Per character: resting outline and one recorded loop, as distance grids                          |
| `testdata/glim-motion.txt` | The motion `sim/` has to reproduce                                                               |
| `tools/film.blood`         | Films the characters without a window                                                            |

At rest a character is its own outline, stretched by the weight of the body. In an activity or a reaction its layers take the shape the body acts, one after the other: the front layer first, the back one 7 ticks later. During an activity its own back layer stays visible behind the shape. `State.Recorded` plays a loop exactly as recorded.

```sh
blood test glorb && blood test glorb.sim
blood build glorb.tools.main --release -o film
./film mix 6 240 30 | ffmpeg -f rawvideo -pix_fmt rgba -s 1920x480 -r 30 -i - mix.mp4
```
