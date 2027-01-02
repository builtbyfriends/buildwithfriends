# Seven Years in Blood

The components of Seven Years for apps that Blood's [`ui`](https://github.com/anomalyco/blood) draws.

|                                                                               |                                                                                                                                                            |
| :---------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`                                                                        | The look, the type and the icons                                                                                                                           |
| `controls`, `panes`, `talk`, `markdown`, `threads`, `issues`, `bots`, `phone` | The components. All of these folders are one package, `seven`.                                                                                             |
| `gallery`                                                                     | A window with every component, to look at next to the canvas                                                                                               |
| `examples/phone`                                                              | An app on a phone, made of the components: 17 screens that open each other                                                                                 |
| `examples/cast`                                                               | The bots, servers and logos that the gallery and the phone example show                                                                                    |
| `fonts`                                                                       | Inter, JetBrains Mono and the signs of STIX Two Math, under the SIL Open Font License that is beside them                                                  |
| `shaders`                                                                     | The Metal shaders of Blood's `ui` (MIT), changed so that glass is a plain blur                                                                             |
| `tools`                                                                       | What makes the fonts, `shaders/ui.metal` from the `ui` package, `base/icon.blood` from `icons.json`, and `markdown/signs.blood` from the font for formulas |

Change components here and nowhere else.

Seven Years is a component system and not an app. `seven` has no pages, no data and keeps nothing: an app gives a component what
it shows, and gets a message back. What only one app needs stays in that app.

## Use it

```blood
Dep { name: "seven", allow_ffi: true }
```

A member of this repository's `workspace.blood` finds it by name. `load_fonts` needs `allow_ffi`.

```blood
let look = seven.Look.new(dark, 300.0) // the hue of the accent that the person picked

seven.dialog(mut v, look, "invite", 520.0, .Close) { v =>
    seven.dialog_title(mut v, look, "Invite people")
    seven.panel(mut v, look, "body") { v => … }
    seven.dialog_actions(mut v) { v =>
        seven.button(mut v, look, look.base, "send", "Send invite", seven.Button { kind: .Solid }, .Some(.Send))
    }
}
```

A person gives something a name where it is, not in a dialog: `sidebar_name` takes the place of its row, Enter or a press elsewhere saves,
and Escape stops. What can be undone happens at once, with a `notice`. Only what can't be undone asks first, with `confirm`.
One question or one field that needs the whole window is a `short_dialog`, which has no panel. `dialog` with panels is for long forms, lists
and things to look at.

Most components take the `Ground` they lie on, such as `look.page`, `look.tray` or `look.base`. It has the colors that can be
read there.

Twelve things are up to the app. `gallery/main.blood` does them all.

- Call `seven.load_fonts` once, with the folder of the fonts.
- On a Mac, give the bytes of `shaders/ui.metal` to `Window.reload_shaders` once. Without it, glass is grayer, lit at its edges, and shows a woven pattern over text.
  The file fits one version of `ui`: after an update of Blood, run `python3 tools/blur.py <folder of the ui package>` again.
- After each step, put `look.live.next(scene)` in `look.live`, and draw again when it `differs`. The focus ring needs it.
- Count `look.live.seconds` up while something works, and start again at `seven.SPINNER_LOOP`. The spinners need it.
- Draw a `window_ground` first, then the `sidebar` and the page in a `page_panel` on it.
- For glass on a Mac, in the `window_ground` and in what floats: call `look.on_glass()` when the look is made, and `seven.window_glass(mut window, look, on)`
  before each `present`, off while the sidebar is hidden. Without both the ground is one flat color. Give a composer that lies over a chat `behind: .Words`, and `.Covered` while a menu or a dialog is open. Put a `composer_edge` below it.
- For a `lines_field`, such as a `composer_field`: put `seven.Writing.read(scene)` in `look.writing` after each step, let it
  `follow` the field, and move the clipboard for `Copy`, `Cut` and `Paste`.
- For a `code_field`: put `seven.Writing.read(scene)` in `look.writing` too, for the box that is next, and give each change to `edit_code`.
- For code: give each `CodeAct` to `look.hands.take`, which returns what to put in the clipboard. After each step call `look.hands.follow` with
  what has the focus, draw again when it says so, and call `Window.set_cursor` with `look.hands.cursor()`. Keep `look.hands` when you make another look.
- When `menu_keys`, `model_menu`, `filter_menu` or a `question` sends the row to focus, give it to `ui.Cmds.focus`.
- When an `inbox_item` sends `Step`, open that row and give its `inbox_item_id` to `ui.Cmds.focus`.
- For `panes`: give each `PanesAct` to `Panes.take` and the id it returns to `ui.Cmds.focus`, call `Window.set_cursor` with `Panes.cursor`
  after each step, and write down `kept` for `Panes.restore`. The app adds the shortcuts.

Draw `dialog`, `confirm`, `float_over` and `float_above` last, in a stack that fills the window.

The library has no logos of other companies, because they aren't ours to share. An app gives its own as a `seven.Logo`:
`logo_pixels` turns a picture into one ink for light and for dark, and the app uploads both. Without one, the plain icon shows.
`company_tray` groups things below the logo of their company, in a frame with a little of its color: draw what is in it on
`look.company_ground(brand)`.

## Markdown

Read a text once with `seven.read_markdown(text, going)`, keep the blocks, and draw them with `seven.markdown`. `going` says that more of
the text is still coming. The app decides which links open: one that it has no message for is only words.

Pictures are links to them.

Formulas between `$` or `$$`, `\(` or `\[`, and in blocks of `math` or `latex` are set with STIX Two Math. Blocks of `mermaid` become
flowcharts, sequence and state diagrams, and pie charts. The other kinds show as code. A
diagram grows while it arrives, and shrinks or turns to fit.

`seven.markdown` calls its last argument with the source of a diagram that is pressed. To show it large, keep a `seven.DiagramView` of
it, draw `seven.diagram_window` last in the window, and give what it sends to `view.follow`, which says when to close it.

## Code

[code/README.md](code/README.md) says how all of this works, such as how code is laid out for its width.

`code` has everything about code, wherever it shows. Make a `seven.Code` once and keep it: reading the words takes time, drawing them doesn't.

- `Code.new(language, text)` for code in a message, also a diff. `Code.file(language, text)` keeps every line of a file and numbers them.
- `Code.changed(read_patch(patch, path))` for what a change did to one file. `size` counts its lines, and `take_note` makes room for a note.

| Where                                    | What draws it |
| ---------------------------------------- | ------------- |
| In a message or a card                   | `code_block`  |
| A change, on a page or in a pane         | `diff_lines`  |
| A change, as a card with its file's name | `diff_card`   |
| A file to read, with what a search found | `code_file`   |

All of them lay lines out for their width, pick words, lines and columns with the pointer, and copy what is picked. Code with numbers gets no
narrower than 48 letters, or 40 next to each other, and moves sideways instead. With `Look.folds_code` a `code_block` starts with only its types and signatures.
`split_chip` puts the two sides of changes next to each other. `Look.code` is the color theme.

## On a phone

Set `phone: true` in the `Look`. Messages, the composer, the sidebar, thread groups and the bots' costs then have the sizes for a
finger. `phone` has what only a phone has: `phone_bar`, `phone_sidebar`, `board_row`, `bot_row` and
`message_sheet`. Trays that fold, schedules, a bot's costs and the page of a call fit every size, but only their phone pages have
been compared with the design. The app keeps the bars of the phone free, and opens the sheet, because `ui` doesn't tell a long press yet.

`ui` has hosts for iOS and Android. These screens have only been drawn at 390 × 844 on Linux, and never on a phone.

## Run the gallery

Run these in `packages/seven`, where the fonts are.

```sh
blood run seven.gallery.main
```

On Linux, a package outside Blood's own repository can't link `ui` yet. There, copy this folder to `pkg/seven` of a checkout of
Blood. Take the `source` of each dependency out, and copy the grant to the `workspace.blood` there.

A picture instead of a window:

```sh
blood run seven.gallery.main -- --page Comments --dark --headless-render comments.png --frames 3
```

`--tab 3` presses Tab three times. `--at 100,40` puts the pointer there, `--hold` presses it and `--click` clicks.

## Run the example

```sh
blood run seven.examples.phone.main -- --screen Board
```

The other screens are `Chat`, `Sheet`, `Card`, `Library`, `Bots`, `Bot`, `MakeBot`, `Schedules`, `Schedule`, `Sidebar`, `Inbox`, `Direct`,
`Call` and `Settings`. A picture works as in the gallery.

## What `ui` can't do yet

- Glass: only on a Mac. The `window_ground` shows the desktop, and only what floats can blur the page behind it, at most eight at a time. `ui` decides how far it blurs (about 25, where the canvas has 48). What floats can't blur something else that floats, so a composer with `behind: .Covered` is solid.
  Elsewhere it is nearly solid.
- On a Mac, `ui` mixes light and macOS then mixes color values, so what lies on the ground's glass goes through `glazed`.
- A box has one shadow, so the two of the design are one here.
- Text in a message can't be selected.
- On Linux, a text of several lines is drawn closer together than its line height. `prose` places each line itself, so it isn't.
- On Linux, emoji in reactions come out as empty boxes.
