# Seven Years UI Library (`packages/seven`)

Shared [Blood](https://github.com/anomalyco/blood) component system used by `packages/desktop`, `gallery`, and `examples/phone`.

## Core invariants

- **Component library, not an app:** Zero pages, zero domain state, zero persistence. Callers pass display data in and handle returned messages.
- **Single source of truth for chrome:** Change shared colors, typography, icons, glass shaders, and controls here in the same change rather than overriding them in `packages/desktop`.
- **Zero heap allocations on hot paths:** Put `@budget(max_heap_allocs: 0)` on pure per-frame color, quad, and layout helpers.
- **No third-party logos:** Never commit external company logos; callers supply `seven.Logo` pixels at runtime.

## Discovery & codegen

```sh
blood map packages/seven --docs
blood show --sig --callers <symbol>
```

Generators live in `tools/` and emit:

- `shaders/ui.metal` — patched Metal blur shader (`tools/blur.py`; regenerate after Blood `ui` upgrades)
- `base/icon.blood` — generated from `tools/icons.json` (`tools/icons.ts`)
- `markdown/signs.blood` — generated from STIX Two Math font data (`tools/math_font.py`)

## Checks & verification

`blood check seven && blood lint seven`. Inspect visual changes in `gallery` or via `packages/desktop` offscreen rendering.
