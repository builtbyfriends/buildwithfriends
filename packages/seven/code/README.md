# Code

Everything about code that the app shows, wherever it shows it: snippets in messages, changes, logs and whole files. It reads the code
once, lays it out for the width it gets, colors it, and lets people pick, fold and copy it.

## Draw code

Make a `seven.Code` once and keep it. Reading the words takes time, drawing them doesn't.

```blood
let code = seven.Code.new("ts", text)

seven.code_block(mut v, look, "snippet", code, width, .Raised) { move act => .Code(move act) }
```

| What you have                       | How to make it                          | What draws it |
| ----------------------------------- | --------------------------------------- | ------------- |
| Code or a diff in a message or card | `Code.new(language, text)`              | `code_block`  |
| A change to one file, on a page     | `Code.changed(read_patch(patch, path))` | `diff_lines`  |
| The same as a card, with its name   | `Code.changed(read_patch(patch, path))` | `diff_card`   |
| A file to read                      | `Code.file(language, text)`             | `code_file`   |

The ground of a `code_block` is `.Raised` for a card of its own, `.Sunk` inside a card, and `.Bare` as part of one.

`Code.copies(text)` gives the clipboard another text than the one that shows. Logs use it, because they only show their end.

## Width

Give each of them the width it has now, and call it again when that changes. Nothing else is needed: the code is laid out again each time
it is drawn. When a person drags the edge of a pane, the lines move with it.

This line has room in a wide pane:

```blood
let from = std.num.max(parts.len(), 1) - 1
```

In a narrow one it becomes:

```blood
let from = std.num.max(
    parts.len(),
    1
) - 1
```

A line that fits stays as it was written, and short lines are never put together. A line that is too long is broken by the first of these
that applies:

1. A comment at its end goes above it.
2. `&&` and `||` start new lines, and so does each call of a chain. In SQL, each clause does.
3. What is in the longest brackets goes on lines of its own, one value each. More than 8 short values share lines.
4. What is left breaks between words.

Each part is laid out again in the same way until it fits. Steps to the right are as wide as in the code itself, from 2 to 4 spaces.

- Only spaces and line breaks change, and only on the screen. Copying gives the lines as they were written, and numbers stay those of the file.
- Code that is very deep starts at most halfway across, so that its words keep some room.
- Plain text, commands and lines of more than 2,000 letters only break between words.
- Languages without colors of their own are laid out as plain text.

How narrow code gets depends on where it is:

| Where                    | Least letters in a line | When it gets narrower           |
| ------------------------ | ----------------------- | ------------------------------- |
| In a message             | none                    | It always fits                  |
| With numbers             | 48                      | It moves sideways, numbers stay |
| Two sides of a change    | 40 on each side         | The same                        |
| Deep lines, with numbers | 36 after their spaces   | The same                        |

The rules are in `fit.blood`, and the least letters are at the top of `view.blood`.

## Hands

What people do with code comes out as one message, `CodeAct`. Its state is one `CodeHands` in `look.hands`, for all the code there is.

- Give each act to `look.hands.take`, and put the text it returns in the clipboard.
- After each step, call `look.hands.follow` with what has the focus and what is pressed. Draw again when it returns true.
- Call `Window.set_cursor` with `look.hands.cursor()`.
- Keep `look.hands` when you make another look, such as for a dark window.

People can then:

- pick letters by dragging, words with two clicks, and lines with three or by dragging over their numbers. Shift and a click pick up to there, and Escape
  drops it
- copy what is picked, with the keys or with the button beside it. The button at the top copies all of it
- move code sideways when it is wider than its place, by scrolling sideways or with Shift
- open and close folds

## Folds

With `Look.folds_code`, a `code_block` starts with only its types and signatures. It is off at first. In the app it is "Fold code" in
Settings, Experiments, and `/fold`.

- Structs, enums, interfaces and types stay whole. Functions and methods keep their signature, and dots stand for their body.
- Imports, loose statements and private constants are hidden, until someone shows all of it.
- A snippet without a type or a signature isn't folded, and neither is one that would get less than 2 lines shorter.
- Copying gives all of it, also what is hidden.

## Changes

`read_patch` finds which removed and added lines take each other's place, and marks the words in them that differ.

- Removed lines have a dashed bar and added ones a solid bar, so they can be told apart without their colors.
- Set `split` in `diff_lines` or `diff_card` to put the two sides next to each other. They need 700 points, `SPLIT_LEAST`, and stay below
  each other with less. `split_chip` is the switch, and `look.hands.split` its state.
- A diff that someone writes in a message is drawn as one too, through `Code.new("diff", text)`.

## On top of code

- **Notes** lie between lines. `take_note` makes room below a line and returns its row, and the last argument of `diff_lines`, `diff_card` and
  `code_file` draws it. In a change, `diff_lines_note_width` says how much room it has.
- **What a search found** goes into `CodeMarks.hits`, and the one the person is at into `CodeMarks.hit`.
- **Bars** beside rows, such as those that an agent changes now, go into `CodeMarks.hues`.
- **Rows that an app talks about**, such as a function with a note below it, go into `CodeMarks.lit`. They look like picked lines, and give way while a
  person picks some.

## Code that is being written

`lines_field` with a `language`, such as `"sql"`, colors its words while the person writes, with the same theme.

## Colors

`Look.code` is the `CodeTheme`: our own, or one of nine from well-known editors. A theme changes only the letters. The ground
comes from the look, so code fits in light and dark.

To add a theme, add its name and its colors for dark and light in `theme.blood`.

## Long code

Lines are drawn 32 to a box, and boxes out of sight cost nothing. On a cloud machine a usual snippet takes about 1 ms for each picture,
and a file of 5,000 lines about 16 ms, because all of it is laid out each time. For a page that shows whole files:

- Call `Code.lay(width)` on each turn. It keeps where the lines go until the width or the notes change, and `code_file` then only draws them.
- Say in `CodeMarks.seen` what is in sight, with some room around it. Of the rest only the room is drawn.

With both, a file of 1,900 long lines went from 30 ms to 3 ms.

## Files

| File          | What it does                                                    |
| ------------- | --------------------------------------------------------------- |
| `code.blood`  | Reads code: its lines, their colors, and room for notes         |
| `patch.blood` | Reads changes: which lines and words differ                     |
| `fit.blood`   | Breaks lines that are too long                                  |
| `fold.blood`  | Finds what can be hidden                                        |
| `plan.blood`  | Says where each line is on the screen                           |
| `view.blood`  | Paints the lines, and turns the pointer and keys into `CodeAct` |
| `hands.blood` | Keeps what is picked, folded and moved                          |
| `block.blood` | `code_block`, `diff_lines` and `code_file`                      |
| `card.blood`  | `diff_card` and `diff_note`                                     |
| `theme.blood` | The colors                                                      |

To look at all of it, open the page "Code" in the gallery. Matching lines, marking words, the bars and the Pierre theme come from Pierre's open
source packages, written again in Blood. See `../NOTICE.md`.
