# Deep Research Dossier Template

Synthesize all worker reports into a single, deduplicated, evidence-backed
markdown dossier. Omit or rename a section only if genuinely irrelevant to the
subject type — never pad empty sections.

```markdown
# Deep Research: <Subject>

> **Scope:** <Exact boundaries of what was studied>
> **Date:** <YYYY-MM-DD>
> **Evidence tags:** `[Primary]` official/code · `[Empirical]` metrics/teardowns · `[User signal]` forums/reviews · `[Inference]` synthesis

## Executive Brief

- **What it actually is (2–3 sentences):** Core mechanism and why it matters.
- **Top 3 things that work:** Concrete mechanisms + why.
- **Top 3 pain points / failure modes:** Concrete friction + who it hits.
- **Biggest strategic / leapfrog opportunity:** The single highest-leverage insight.

---

## 1. Anatomy, Mechanics & Every Variation

### Core Flow & State Machine

(Concise walkthrough or Mermaid `flowchart`/`stateDiagram-v2` showing entry points, branches, and exit/completion states.)

### Complete Variation Matrix

| Variant / Mode | Trigger / Segment | Core Mechanism | Status (Current / Deprecated / A/B) | Source |
| :------------- | :---------------- | :------------- | :---------------------------------- | :----- |
| ...            | ...               | ...            | ...                                 | ...    |

### Historical Evolution

Timeline of major versions, pivots, and deprecated mechanisms (with years).

---

## 2. UI, UX & Interaction Design

_(For technical systems: API, Mental Model & Operator Ergonomics)_

- **Flow architecture:** Step count, progressive disclosure, defaults, skip/escape hatches.
- **Microcopy & framing:** Notable phrasing, tone, and how it shapes user action.
- **States & edge cases:** Empty states, mid-flow drop-off/resume, mobile vs. desktop vs. web differences.
- **Deliberate vs. accidental friction:** Where friction helps quality/retention vs. where it leaks users.

---

## 3. User Voice: Complaints, Praise & Workarounds

### What Users & Practitioners Praise

- Concrete themes with short verbatim quotes and sources.

### What Users & Practitioners Complain About

- Recurring pain points ranked by frequency/severity, with verbatim quotes and who is affected.

### Ecosystem Workarounds

- Bots, plugins, scripts, templates, or manual rituals people built to fill the gaps.

---

## 4. What Worked vs. What Didn't (Case Studies & Metrics)

### Empirical Evidence & Case Studies

- Published numbers, activation/retention lifts, teardown findings (always include date, sample/context, and caveats).

### What Worked (and Why)

- ...

### What Didn't Work / Reverted Experiments

- ...

### Contradictions (Official Claims vs. Reality)

- Side-by-side comparison where marketing/docs and practitioner reality diverge.

---

## 5. Architecture, Infra & Engineering Notes

- **Data model & state:** How state, config, and progress are stored/synced.
- **APIs, flags & telemetry:** Experimentation hooks, event instrumentation, public/internal APIs.
- **Scale, latency & abuse constraints:** Bottlenecks, rate limits, anti-spam/trust-and-safety interactions.

---

## 6. Competitive & Adjacent Landscape

| Product | Core Approach | Where It Beats `<Subject>` | Where It Loses | Best For |
| :------ | :------------ | :------------------------- | :------------- | :------- |
| ...     | ...           | ...                        | ...            | ...      |

### Adjacent-Category Inspiration

- 2–3 non-obvious examples from unrelated categories solving the same underlying job.

---

## 7. Novel, Cutting-Edge & OSS Opportunities

### Emerging & Frontier Approaches

- Concrete recent patterns (AI-native/adaptive, zero-config, local-first, multiplayer, protocol-level, etc.).

### Open-Source Ecosystem

| Project / Repo | What It Does | Maturity / Stack | Fit / Limitation |
| :------------- | :----------- | :--------------- | :--------------- |
| ...            | ...          | ...              | ...              |

### Whitespace & How to Leapfrog

- 3–5 concrete opportunities that solve incumbent failure modes rather than copying them.

---

## 8. Actionable Takeaways

_(If inside a repo/product: tailor to the user's stack and constraints. Otherwise keep general.)_

- **Steal directly:** Proven patterns worth adopting as-is.
- **Avoid:** Known traps and segment mismatches.
- **Experiment / Leapfrog:** High-upside bets to prototype.

---

## 9. Open Questions & Unverified Gaps

- What could not be verified publicly (e.g., undisclosed internal metrics, current A/B holdouts) and how to test or verify it directly.

## 10. Sources

- Grouped, deduplicated list of primary links, teardowns, engineering posts, and community threads.
```
