# Braun Design Style (`marketing/braun`)

Dieter Rams / Braun industrial-design motion graphics and visual assets for Build with Friends.

## Design Tokens

| Role            | Hex       | Usage                                   |
| --------------- | --------- | --------------------------------------- |
| Chassis         | `#F2F1EC` | Warm matte anodized background          |
| Surface         | `#FAF9F6` | Raised instrument panels                |
| Recess          | `#E7E4DC` | Recessed control bays & progress rails  |
| Graphite LCD    | `#22221F` | Dark terminal / hub / watchdog readouts |
| Ink             | `#181816` | Primary headlines & labels              |
| Muted           | `#6E6C66` | Secondary technical annotations         |
| Hairline        | `#CFCBC1` | Outer bezel & 1px panel borders         |
| Signal Orange   | `#E85A24` | Active routing signal / current step    |
| Technical Green | `#2B7A4B` | Verified checks / `LKGR` / `main`       |
| Alert Red       | `#C9382B` | Regression / revert                     |
| Warm Amber      | `#D49B1A` | `HITL` (human-in-the-loop) tag          |

## Principles

- **Zero glows, gradients, or glassmorphism.** Matte surfaces and 1px hairline rules only.
- **Orthogonal 90° schematic traces** with flat circular signal pips (no decorative curves).
- **Functional color only:** orange = active signal, green = verified, red = failing/reverted, amber = HITL.
- **Motifs:** circular indicator LEDs, outer bezel with model code (`CI-01`), perforated Braun speaker-grid dot matrix.

## Assets

- [`disci-ket/`](./disci-ket/) — 15s 1280×720 H.264 animation explaining `disci` (distributed CI + free sandbox compute) → `ket-gate` (immutable ledger) → `LKGR` coordinator (auto-fix or pull & tag `HITL`).

### Re-rendering

Requires Google Chrome and `ffmpeg` on `PATH`:

```sh
bun marketing/braun/disci-ket/render.ts
```
