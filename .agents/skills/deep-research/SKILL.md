---
name: deep-research
description: >-
  Run exhaustive, evidence-backed deep research on any specific subject — a
  product, feature, system, protocol, workflow, company practice, or design
  pattern (e.g., "how Discord does onboarding", "Stripe Checkout", "Linear's
  sync engine"). Spawns two waves of parallel read-only research workers across
  structured lenses (mechanics & variations, UI/UX & teardowns, complaints &
  praise, architecture & infra, case studies & what worked vs. didn't,
  competitors, and cutting-edge / OSS opportunities), then synthesizes a cited
  dossier. Use whenever the user asks to deeply research, dissect, tear down,
  or learn everything about a thing. Portable across any repo or workflow.
---

# Deep Research

Produce an exhaustive, cited dossier on a single subject ("the thing") —
covering every variation, user complaints and praise, UI/UX design,
architecture and infra, case studies, what worked vs. what didn't, competitors,
and novel/cutting-edge/OSS opportunities.

Self-contained and portable: requires no repo-specific scripts.

## Workflow

### 1. Frame the subject (fast, no unnecessary questions)

Before spawning workers, silently establish:

- **Subject & scope:** What exact thing is being studied? (e.g., "Discord onboarding" = user signup + server/community onboarding + Server Guide + invites/quests).
- **Subject type:** Product/Feature, Technical System/Infra, Developer/Team Workflow, Growth/Business Mechanism, or Design Pattern. Use this to adapt the lenses in [references/lenses.md](./references/lenses.md).
- **Depth mode:**
  - **Standard (default):** 2 waves × 4 workers (8 lenses total).
  - **Quick:** 1 wave × 4 workers (only if the user asks for a fast/brief overview).
  - **Exhaustive:** 3 waves × 4 workers (only if the user explicitly asks for maximum depth or a multi-part topic).
- **Repo/project context:** Check if the user is building something related in the current workspace. Only read local files if relevant to the "How to Apply" section — don't pollute research with local assumptions.

Only ask the user a clarifying question if the subject itself is genuinely ambiguous (e.g., a homonym). Otherwise start Wave 1 immediately.

### 2. Wave 1 — Core Anatomy (4 parallel workers)

Spawn up to 4 read-only `research` subagents in parallel (respecting concurrency caps — never exceed 4 concurrent workers per wave). Use a fast model (`flash` if available) for workers; reserve the coordinator model for synthesis.

Assign each worker one non-overlapping lens from **Wave 1** in [references/lenses.md](./references/lenses.md):

1. **Mechanics, Flows & Variations**
2. **UI, UX & Teardowns** _(or Interface/Protocol Ergonomics for non-UI systems)_
3. **User Voice: Complaints, Praise & Failure Modes**
4. **Architecture, Infra & Engineering**

_(Optional visual boost: If the user wants visual UI references and Mobbin MCP or a browser tool is available for a consumer/SaaS UI, the **coordinator** should run Mobbin searches in parallel with Wave 1 — `research` subagents do not have MCP access. Keep this opt-in so standard runs stay fast.)_

### 3. Mid-flight Synthesis & Wave 2 Targeting

Once Wave 1 returns, spend a brief beat extracting:

- **Exact internal/canonical names** of variants, features, APIs, and deprecated versions discovered in Wave 1 (e.g., Discord's _Community Onboarding_, _Server Guide_, _Customize Prompts_, _Welcome Screen_ deprecation).
- **Contradictions** between official claims and user/practitioner reports.
- **Blind spots or rabbit holes** that deserve a dedicated worker.

Seed **Wave 2** prompts with these exact terms so Wave 2 searches go much deeper than generic queries.

### 4. Wave 2 — Proof, Landscape & Frontier (4 parallel workers)

Spawn 4 read-only `research` subagents in parallel with the **Wave 2** lenses from [references/lenses.md](./references/lenses.md): 5. **Case Studies, Metrics & What Worked vs. Didn't** 6. **Competitive & Adjacent Landscape** 7. **Novel, Cutting-Edge & OSS Opportunities** 8. **Targeted Deep-Dive (Wildcard)** — aimed at the biggest blind spot, contradiction, or domain-specific angle from Wave 1 (e.g., abuse/spam/moderation, mobile vs. desktop parity, pricing/monetization, accessibility, scale/latency edge cases, or historical pivots).

### 5. Synthesize the Dossier

Deduplicate, cross-check contradictions, and write the final dossier following [references/report-template.md](./references/report-template.md).

Where to put the output:

- **Default:** Write it as a markdown artifact (or a file in the repo if the user asked to save it, e.g., `docs/research/<slug>.md`), then give the user a tight executive highlight in chat pointing to the full dossier.
- **If the user asked for an inline reply only:** Deliver the structured dossier directly in chat.

### 6. Handoff hygiene

If the user plans to build or implement based on the research, recommend `/compact` or a fresh session seeded with the dossier so research context doesn't bloat implementation.

## Evidence & Quality Rules

- **Ground every major claim.** Distinguish clearly between:
  - `[Primary]` — official docs, engineering blogs, changelogs, API specs, talks, source code.
  - `[Empirical]` — published case studies, growth teardowns, benchmarks, experiments with numbers.
  - `[User signal]` — Reddit, HN, X/Twitter, forums, GitHub issues, reviews (note recurring patterns + include brief verbatim quotes when illuminating).
  - `[Inference]` — synthesis, pattern-matching, or strategic hypothesis; never disguise inference as fact.
- **Name real things.** Always include exact feature/variant names, version/year markers (note when something was deprecated or replaced), real product/repo names, and source URLs.
- **Surface contradictions explicitly.** When official messaging says "X improved activation" and practitioners say "X broke small communities," put both side by side.
- **Zero generic filler.** Cut platitudes ("reduce friction," "know your user," "iterate quickly"). Every bullet must carry a concrete mechanism, number, failure mode, or design tradeoff.
- **Be honest about gaps.** If metrics, internal architecture, or recent A/B results aren't public, state that explicitly in an _Open Questions & Unverified Gaps_ section instead of guessing.
