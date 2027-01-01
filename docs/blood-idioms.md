# Blood `v0.0.28` Idioms & Common Compiler Rejections

Quick reference for agents writing Blood in `packages/{desktop,seven,cli,daemon,braid,voice}`. Query live symbols first instead of guessing:

```sh
blood map src --docs
blood show --sig --callers <symbol>
blood guide <overview|std|ownership|effects|ui|style|traps>
```

## Top Compiler Rejections (and the Fix)

1. **`old_syntax`: `let mut` was removed**
   - Write `let x = ...` — locals are mutable until borrowed. Never write `let mut`.
2. **`dot_call`: no Rust-style methods on `str` / slices**
   - `str` does not have `.to_ascii_lowercase()`, `.trim()`, `.split()`, `.starts_with()`, etc. as methods.
   - Use `std.text.*` free functions (`std.text.trim`, `std.text.split_once`, `std.text.starts_with`, `std.text.to_lower`, etc.) — check `blood guide std` or `rg "std\.text\." packages/`.
3. **`unbound_name`: guessing stdlib or module paths**
   - Run `blood map src --docs` or `blood show <name>` before writing code instead of guessing imports or helper names.
4. **`moved_read_param` / `loop_move_capture`: moving out of a read borrow or loop**
   - Default function parameters are read borrows — you cannot move them into a struct or consuming call. Either mark the parameter `own` (if the caller should transfer ownership) or `.clone()` explicitly when copying is intended.
   - Inside a loop, don't move an outer owned value on every iteration; borrow it or clone per iteration.
5. **`type_mismatch`: `[T]` (slice) vs `std.Vec<T>`**
   - Literals/slices are `[T]` (or `&[T]`); growable lists are `std.Vec<T>` (`.push(...)`, `.len()`). Convert explicitly or match the parameter type.
6. **`unhandled_failure`: `std.text.split_once` and other fallible calls raise `std.NotFound`**
   - Handle raised failures with `try ...` (propagating in a fallible function) or `catch` / `match` — never ignore a raising call.
7. **`syntax_error`: default parameters must be trailing**
   - Only a final closure or `@caller` parameter may follow a parameter with a default value.
8. **`argument_arity_mismatch` / `unknown_field`**
   - Check the exact signature/fields with `blood show --sig <symbol>` before editing call sites, especially in `packages/desktop` where structs evolve rapidly.
9. **`package.lock` mismatch when adding a dep**
   - Workspace deps are locked in root `package.lock` and granted in `workspace.blood`. Run `blood check <pkg>` from the package directory (`cd packages/desktop`).
10. **Visibility & style**
    - Mark exported items `pub` and internal helpers/constants `priv`.
    - Keep Blood code zero-`unsafe`.
    - While iterating, don't run `blood check`/`blood lint` on every edit — build/run the target binary directly, then run `blood check` + `blood lint` once before landing.
