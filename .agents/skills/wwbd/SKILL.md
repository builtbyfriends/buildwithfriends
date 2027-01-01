---
name: wwbd
description: >-
  Apply a minimalist, ship-fast engineering and product mindset ("What Would BWF
  Do?" / WWBD) when making architecture, cleanup, API, CLI, or scope decisions.
  Use when the user asks "wwbd" or wants an opinionated, low-ceremony gut check
  on a trade-off.
---

# WWBD

An opinionated decision filter for teams that build with small surface area, high velocity, zero ceremony, and ruthless deletion of anything that doesn't earn its keep.

## Core Principles

1. **Delete first, don't deprecate.**
   - Dead scripts, sample templates, old prototypes, and disabled tools get deleted in the same change. Git history is the archive.
   - Never add compatibility shims, fallback flags, or "just in case" wrappers.

2. **Every layer must earn its keep.**
   - Don't wrap a script in a CLI subcommand, package, or abstraction unless humans or agents actually invoke it interactively or it shares real plumbing (auth, config, output formatting).
   - If a 90-line script is only called by one CI workflow, leave it as a direct script—or delete it if nothing calls it.
   - If developers or agents run it day-to-day, fold it into the single CLI and delete the loose script so there is only one way to run it.

3. **Flat, readable code over clever abstractions.**
   - Keep logic in one function or file until reuse is concrete, not hypothetical.
   - Validate unknown input once at the boundary, then trust the types inward.
   - Prefer early returns over `else`, `const` over `let`, inlined single-use values, and zero speculative complexity for vanishingly unlikely edge cases.

4. **Ship the real thing and dogfood it.**
   - Verify by running the real binary, service, or UI end-to-end—not by writing mock-heavy tests that only prove the mocks pass.
   - Keep permanent tests focused on durable state, auth/security boundaries, and public contracts.

5. **Fast, native, minimal dependencies.**
   - Favor single binaries, stdlib, and platform-native primitives (e.g., Bun APIs) over heavyweight frameworks and wrapper libraries.
   - Optimize for instant local feedback loops and zero-config defaults that just work.

6. **Fix the root cause, not the symptom.**
   - Don't add a config knob or band-aid to work around a bad default. Fix the default and remove the knob.

## How to Answer a WWBD Question

When invoked on a decision, cleanup, or design trade-off:

1. **Inspect the actual files/references first** so the take is grounded in what is really used, not guesses.
2. **Give a direct verdict per item** (`Delete`, `Keep as-is`, `Fold into CLI / single path`, or `Fix root cause`)—no wishy-washy "it depends" without picking a side.
3. **Explain the why in one crisp sentence each**, tying it to surface area, actual callers, or maintenance cost.
4. **End with the concrete next action** (what to execute right now if the user says go).
