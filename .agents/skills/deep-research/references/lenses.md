# Deep Research Lenses & Worker Prompts

Use these 8 lenses across two waves of 4 parallel read-only `research` subagents.
Adapt the wording to match the subject type (see **Domain Adaptation** below).

## Shared Worker Prompt Wrapper

Wrap every worker's lens instructions with this contract:

```text
Subject: <exact subject and scope>
Wave: <1 or 2> | Lens #<N>: <Lens Name>
<Optional for Wave 2: Key terms, variants, and leads discovered in Wave 1: ...>

Investigate this subject strictly through your assigned lens using web search
(and docs/repo tools if applicable). Do not repeat general background.

Rules:
- Cite concrete sources (URLs, titles, dates/years, exact feature/API/repo names).
- Tag key findings as [Primary], [Empirical], [User signal], or [Inference].
- Include verbatim short quotes for vivid user complaints/praise or eng insights.
- Flag what is current vs. deprecated/historical.
- If public info is missing on a sub-point, say so explicitly — never fabricate.
- Keep your report dense and concrete (450–750 words for multi-part subjects, 400–600 for single features; bulleted, zero fluff).
```

---

## Wave 1: Core Anatomy

### Lens 1 — Mechanics, Flows & Variations

Focus on **everything the thing actually does and every variation of it**:

- All entry points, user/actor paths, states, and edge cases (e.g., new vs. returning, free vs. paid, admin vs. end-user, desktop vs. mobile vs. web, small vs. large scale).
- Complete inventory of variants, modes, configuration knobs, and known A/B tests.
- Historical evolution: how it worked in v1 vs. v2 vs. today, and what was deprecated or replaced.
- Exact official terminology and mental model.

### Lens 2 — UI, UX & Teardowns

Focus on **how it looks, feels, and guides behavior** (or for technical systems: **developer/operator ergonomics & API design**):

- Step-by-step flow anatomy: screen/step sequence, progressive disclosure, defaults, opt-in vs. opt-out, skip paths.
- Visual hierarchy, microcopy, empty states, loading/error states, feedback loops, and motion/timing cues.
- UX teardowns (Growth.Design, Mobbin, Built for Mars, designer blogs, Figma/product breakdowns).
- Cognitive load, time-to-value ("aha moment"), and friction design (intentional vs. accidental friction).

### Lens 3 — User Voice: Complaints, Praise & Failure Modes

Focus on **what real users, admins, developers, or customers actually say**:

- Search Reddit, Hacker News, X/Twitter, GitHub issues, community forums, G2/App Store/Trustpilot reviews.
- **Top complaints & pain points:** What breaks, annoys, confuses, or causes churn? Include recurring themes and 2–4 short verbatim quotes with dates/links.
- **Top praise & delight moments:** What do people genuinely love, brag about, or cite as the reason they stayed?
- **Workarounds & hacks:** Third-party bots, plugins, scripts, or rituals people invented to patch around limitations.

### Lens 4 — Architecture, Infra & Engineering

Focus on **how it is built under the hood**:

- Engineering blog posts, conference talks, podcasts, patents, API docs, SDKs, and reverse-engineering teardowns.
- Data model, state machines, persistence, sync/caching, feature flags/experimentation infra, and telemetry/event tracking.
- Scale constraints, latency budgets, abuse/rate-limit defenses, and operational tradeoffs.
- Known outages, migrations, or technical debt that shaped the product design.

---

## Wave 2: Proof, Landscape & Frontier

_(Always seed Wave 2 workers with the exact variant names, APIs, and leads uncovered in Wave 1.)_

### Lens 5 — Case Studies, Metrics & What Worked vs. Didn't

Focus on **empirical outcomes and hard-won lessons**:

- Published numbers: activation rates, retention lifts, conversion deltas, drop-off funnels, A/B test results from official posts, talks, podcasts, or credible teardowns.
- **What worked:** Specific mechanisms that demonstrably moved metrics and stuck around.
- **What didn't work:** Reverted experiments, deprecated flows, public missteps, or features that succeeded for one segment (e.g., giant communities) while failing for another (e.g., small teams).
- Postmortems and candid reflections from current/former PMs, designers, or engineers.

### Lens 6 — Competitive & Adjacent Landscape

Focus on **how everyone else solves the same job**:

- 3–5 direct competitors (how they implement the same feature/system, where they beat the subject, where they lose).
- 2–3 best-in-class _adjacent_ products from other categories (e.g., games, fintech, dev tools, consumer social) that solve the same underlying problem differently.
- Concrete comparison points: mechanism, UX tradeoffs, target segment fit, and why each company chose its design.

### Lens 7 — Novel, Cutting-Edge & OSS Opportunities

Focus on **what's next and how to leapfrog rather than copy**:

- Recent (last 18–24 months) cutting-edge experiments, papers, or indie/startup approaches rethinking this space (e.g., AI-native/adaptive flows, zero-config/inferred defaults, local-first, multiplayer/co-op mechanics, new protocols).
- Relevant open-source libraries, engines, templates, or reference implementations (with GitHub repos, stars/activity, and what they actually give you).
- **Whitespace & leapfrog opportunities:** Unsolved complaints from Lens 3 + structural blind spots of incumbents that a new product or OSS tool could nail.

### Lens 8 — Targeted Deep-Dive (Wildcard)

Dynamically assigned by the coordinator after Wave 1 to investigate the highest-value blind spot or contradiction. Match the depth to the user's stage (e.g., don't over-index on enterprise-scale anti-raid or trust-and-safety when researching for an early-stage product). Common picks:

- **Platform parity & handoffs** (mobile vs. desktop vs. web differences, deep linking, deferred invites, zero-install flows).
- **Activation, growth loops & monetization** (how the mechanism ties into invites, virality, time-to-value, paywalls, or upsells).
- **Accessibility, localization & edge segments** (screen readers, low-bandwidth, non-technical users, power users).
- **Standards, specs & interoperability** (for protocols, infra, or developer workflows).
- **Abuse, spam & trust/safety** _(only when central to the subject or explicitly requested; otherwise cover minimum-viable guardrails inside Lens 4)_.

---

## Domain Adaptation Guide

Swap lens focus automatically when the subject is not a consumer/SaaS UI feature:

| Subject Type                                                          | Lens 2 becomes                                | Lens 3 becomes                                 | Lens 6 becomes                                 |
| :-------------------------------------------------------------------- | :-------------------------------------------- | :--------------------------------------------- | :--------------------------------------------- |
| **Product / Feature** _(e.g. Discord onboarding)_                     | UI, UX & Teardowns                            | User/Admin Complaints, Praise & Workarounds    | Direct & Adjacent Product Competitors          |
| **Technical System / Infra** _(e.g. SQLite WAL, Figma multiplayer)_   | API, Ergonomics & Mental Model                | Production War Stories, Footguns & Bug Reports | Alternative Engines, Protocols & Architectures |
| **Dev / Team Workflow** _(e.g. GitHub Actions, stacked PRs)_          | CLI/UI Ergonomics & Daily Loop                | Developer Friction, Praise & Workarounds       | Competing Tools & Org Practices                |
| **Growth / Business Mechanism** _(e.g. Dropbox referrals, Slack PLG)_ | Funnel Design & Psychological Triggers        | Customer Sentiment, Abuse & Backlash           | Comparable Growth Loops Across Categories      |
| **Design Pattern** _(e.g. command palettes, multiplayer cursors)_     | Interaction Spec, States & Micro-interactions | Accessibility, Power-User & Novice Feedback    | Reference Implementations Across Top Apps      |
