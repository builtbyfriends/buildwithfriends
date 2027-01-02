# Source

The page that reads the code of a space's repos: browse, search, go back in time, and ask why a line is there. The app shows it after
Settings, Experiments, Source is on.

The package asks for nothing itself. It keeps the state, draws it, and says what it needs:

- Call `Source.follow(now)` on each turn while the page is open, and `Source.rest()` while another one is.
- Give what a person does to `Source.act`, and answers to `Source.hear` or `Source.miss`. All three can hand back more to ask for.
- Each of them returns a `Deed`: `Fetch` an `Ask` from the gateway, show a `Change`, start a `Chat`, `Copy` text or `Visit` an address.
- `Source.settle` runs after a layout. It brings the note into view and keeps what is drawn around what is in sight.

| File          | What it does                                                  |
| ------------- | ------------------------------------------------------------- |
| `wire.blood`  | What can be asked of the gateway, and its answers             |
| `tree.blood`  | Folders and files, and finding a file by its name             |
| `state.blood` | What is open, asked and kept, and what each act does          |
| `prose.blood` | The text of a Markdown file, without the HTML around it       |
| `note.blood`  | Picked lines, who wrote them, the question, and what is drawn |
| `place.blood` | What is open as an address, and what a web page needs         |
| `view.blood`  | The list next to the page, and both bars                      |
| `page.blood`  | A folder, a file and the note                                 |

Braid Hub shows the same page on the web (`services/braid-hub/app/source_*.blood`). It draws its own elements and uses the state from here: `Source.place`
and `Source.visit` for addresses, `Source.hand` for the mouse on lines, and `Source.in_view` in place of `Source.settle`.

The gateway reads GitHub in `packages/core/src/github/source.ts`, for repos that the space chose in Settings, GitHub. Everything that is asked by commit never changes,
so it is asked once.
