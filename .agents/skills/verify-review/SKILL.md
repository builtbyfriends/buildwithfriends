---
name: verify-review
description: Spawn a fresh, zero-context adversarial subagent to review your verification method against the feature you built, exposing blind spots, author bias, silent simulations, and untested failure or concurrency paths before calling work done.
---

# Adversarial Verification Review

Use this skill after building and verifying a non-trivial feature, **before** the final evidence, so that its fixes don't need a second film.

## Why

The agent that wrote the code shares the same blind spots when writing its verification script (author bias: happy-path tests, single-actor runs, manual curls bypassing real callers, simulated environments). A fresh subagent with **no prior conversation history** breaks those assumptions quickly.

## Procedure

1. **Invoke a fresh `research` subagent** (`invoke_subagent` with `TypeName: "research"`, `Role: "Adversarial Verification Reviewer"`).
2. **Give it ONLY three things** (no excuses, no narrative framing, no leading hints):
   - **Feature:** What the feature claims to do and the exact file paths changed.
   - **Verification:** The exact commands, scripts, inputs, and environments you ran.
   - **Prompt:**
     ```text
     Adversarially review my verification method against the feature.
     Inspect the actual code at the paths above and find every gap, blind spot,
     silent simulation, race condition, or untested failure/integration path where
     this verification could pass while the feature is broken in real use.

     Return:
     1. Critical bugs or broken paths the verification missed (with file:line evidence).
     2. Feature claims that were untested or only simulated.
     3. Concrete verification upgrades required to actually prove the feature works.
     ```
3. **Act on the findings:**
   - Fix every real bug the reviewer uncovers (or present bugs to the user with fix-now vs file-issue choices).
   - Upgrade your verification to cover the missed failure, contention, and integration boundaries.
   - Explicitly flag any environment that could not be tested natively (e.g., another OS or external host) instead of presenting a simulation as end-to-end proof.
