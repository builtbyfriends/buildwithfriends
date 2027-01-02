export type SeedSize = "small" | "medium" | "large"

export interface StudioPersona {
  readonly handle: string
  readonly name: string
  readonly role: "admin" | "member"
  readonly discipline: string
  readonly about: string
  readonly hue: number
  readonly focusChannels: ReadonlyArray<string>
  readonly reactiveReplies: ReadonlyArray<string>
}

export interface ChannelSpec {
  readonly slug: string
  readonly name: string
  readonly kind: "text" | "voice"
}

export interface ProjectSpec {
  readonly slug: string
  readonly name: string
  readonly keyPrefix: string
  readonly status: "planned" | "in_progress" | "paused" | "completed"
  readonly summary: string
  readonly instructions: string
  readonly memoryDocs: ReadonlyArray<{ readonly path: string; readonly content: string }>
  readonly decisions: ReadonlyArray<{
    readonly question: string
    readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>
    readonly answeredOptionID?: string
  }>
}

export interface LabelGroupSpec {
  readonly name: string
  readonly exclusive: boolean
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string }>
}

export interface SizePreset {
  readonly personaCount: number
  readonly extraChannels: boolean
  readonly channelLimit: number
  readonly projectLimit: number
  readonly targetIssues: number
  readonly targetMessages: number
  readonly historyDays: number
}

export const SIZE_PRESETS: Readonly<Record<SeedSize, SizePreset>> = {
  small: {
    personaCount: 6,
    extraChannels: false,
    channelLimit: 8,
    projectLimit: 4,
    targetIssues: 48,
    targetMessages: 180,
    historyDays: 21,
  },
  medium: {
    personaCount: 10,
    extraChannels: false,
    channelLimit: 14,
    projectLimit: 6,
    targetIssues: 210,
    targetMessages: 820,
    historyDays: 65,
  },
  large: {
    personaCount: 10,
    extraChannels: true,
    channelLimit: 22,
    projectLimit: 6,
    targetIssues: 900,
    targetMessages: 5000,
    historyDays: 120,
  },
}

export const STUDIO_PERSONAS: ReadonlyArray<StudioPersona> = [
  {
    handle: "maya",
    name: "Maya Lin",
    role: "admin",
    discipline: "Engine Lead",
    about: "Vulkan/Metal frame graphs, greedy voxel meshing, and keeping p99 under 8ms.",
    hue: 205,
    focusChannels: ["engine-renderer", "general", "announcements", "art-shaders"],
    reactiveReplies: [
      "Just checked the Metal capture — draw call count dropped from 1,420 to 390 after instancing the foliage pass.",
      "On it. I can pull the GPU trace on the M3 Max and compare against Steam Deck RADV timings.",
      "Makes sense. Let's keep the shadow atlas at 2048x2048 for now so VRAM stays under 1.2GB on integrated GPUs.",
      "Good catch — I'll wire that into the frame graph barrier check before Friday's playtest build.",
    ],
  },
  {
    handle: "devon",
    name: "Devon Brooks",
    role: "admin",
    discipline: "Netcode & Systems",
    about: "Deterministic sim, 8-frame rollback, UDP snapshot compression, and desync hunting.",
    hue: 155,
    focusChannels: ["netcode-sync", "general", "qa-playtests", "release-ops"],
    reactiveReplies: [
      "Pulled the checksum dump from that match — looks like projectile spawn order diverged on tick 4812 during a 5-frame rollback.",
      "Yeah, input prediction is solid up to 110ms RTT now. Above 140ms we smoothly blend remote entity interpolation.",
      "I'll run the 3% packet-loss soak test against the relay and post the bandwidth histogram here.",
      "Agreed. Keeping snapshot payloads under 480 bytes/tick gives us plenty of headroom for 8-player arenas.",
    ],
  },
  {
    handle: "kenji",
    name: "Kenji Sato",
    role: "member",
    discipline: "Gameplay Engineer",
    about: "Movement feel, parry windows, hitstop curves, and controller haptics.",
    hue: 28,
    focusChannels: ["gameplay-combat", "general", "design-levels", "qa-playtests"],
    reactiveReplies: [
      "Bumped coyote time from 85ms to 110ms and trimmed dash recovery by 2 frames — air chains feel way snappier now.",
      "Testing that on DualSense right now. The parry hitstop (4 frames) reads super clean at 60fps and 120fps.",
      "Love that idea. Let's prototype it in the sandbox arena before touching the ranked movement curve.",
      "Nice spot — wall-kick momentum was clamping on 45-degree bevels. Fixing the normal projection now.",
    ],
  },
  {
    handle: "sara",
    name: "Sara Lindqvist",
    role: "member",
    discipline: "Technical Artist",
    about: "Stylized cel shaders, atmospheric fog, foliage wind, and GPU ribbon trails.",
    hue: 315,
    focusChannels: ["art-shaders", "engine-renderer", "design-levels", "general"],
    reactiveReplies: [
      "Pushed the updated rim-light LUT for Skybridge — silhouettes read way better against the sunset bloom now.",
      "I can swap the water caustics to a single-tap voronoi lookup so it costs <0.2ms on Deck.",
      "Ooh yes! Adding a subtle color shift on charged dashes makes team readability instant in 4v4 chaos.",
      "Dropping a before/after capture in a minute — the new vertex wind curve finally stopped looking like jelly.",
    ],
  },
  {
    handle: "tomas",
    name: "Tomas Herrera",
    role: "member",
    discipline: "Audio Director",
    about: "Spatial DSP, occlusion rays, adaptive combat stems, and punchy foley.",
    hue: 265,
    focusChannels: ["audio-sfx", "gameplay-combat", "general", "random"],
    reactiveReplies: [
      "Layered a transient click at +2.5kHz on the grapple latch — cuts right through the combat music stem now.",
      "Checking the voice stealing budget: we peaked at 42 active voices during the overtime cluster, well under the 64 cap.",
      "Good ear! The canyon reverb tail was bleeding into the spawn room; tightening the portal occlusion filter.",
      "Just bounced the new overtime percussion stem — smoothly crossfades on the next 4-bar boundary.",
    ],
  },
  {
    handle: "priya",
    name: "Priya Nair",
    role: "member",
    discipline: "Level Designer",
    about: "Arena sightlines, verticality, lighting beats, and multiplayer grayboxing.",
    hue: 48,
    focusChannels: ["design-levels", "gameplay-combat", "qa-playtests", "general"],
    reactiveReplies: [
      "Widened the mid-bridge flank by 2.5m so defenders can't lock both lanes with a single turret.",
      "Heatmaps from Friday's playtest show 70% of eliminations happened around the lower jump pad — moving the health pack up top.",
      "I'll block out two variations in the level editor and we can run a quick 10-minute scrim.",
      "Lighting pass on Foundry is in! The warm forge bounce naturally guides players toward the central objective.",
    ],
  },
  {
    handle: "eli",
    name: "Eli Kowalski",
    role: "member",
    discipline: "QA & Perf Lead",
    about: "Frame-time budgets, Steam Deck 60fps runs, deterministic replay fuzzing, crash triage.",
    hue: 182,
    focusChannels: ["qa-playtests", "release-ops", "netcode-sync", "engine-renderer"],
    reactiveReplies: [
      "Verified on Steam Deck OLED: locked 60fps at 1280x800 Medium, p99 frame time 14.8ms across a full 12-minute match.",
      "Repro'd reliably in 3/3 runs when alt-tabbing during map load — attached the replay seed to the ticket.",
      "Nightly replay fuzzer ran 1,200 matches overnight with zero desyncs and zero memory growth.",
      "Flagging this as a release blocker for v0.9-rc2 until we confirm the shader cache warm-up hitch is gone.",
    ],
  },
  {
    handle: "nora",
    name: "Nora Okafor",
    role: "member",
    discipline: "UI/UX & HUD",
    about: "Diegetic HUD, gamepad focus graphs, colorblind modes, and crisp typography.",
    hue: 345,
    focusChannels: ["general", "gameplay-combat", "qa-playtests", "art-shaders"],
    reactiveReplies: [
      "Updated the kill-feed contrast to pass WCAG AA over bright skyboxes and added optional compact mode.",
      "Gamepad focus ring now wraps cleanly between the loadout grid and the ready button.",
      "Good call — moving the stamina arc closer to the reticle cut eye travel in half during playtests.",
      "Just tested with deuteranopia and tritanopia filters; team outline hues are clearly distinct now.",
    ],
  },
  {
    handle: "lucas",
    name: "Lucas Meyer",
    role: "member",
    discipline: "Build & Release",
    about: "Fast CI, macOS/Linux/Windows packaging, notarization, and nightly depots.",
    hue: 115,
    focusChannels: ["release-ops", "engine-renderer", "announcements", "general"],
    reactiveReplies: [
      "Nightly build #418 is green across macOS arm64, Linux x86_64, and Windows — Steam beta branch updated.",
      "Trimmed shader precompile time in CI from 4m12s down to 52s by caching the SPIR-V artifacts.",
      "Notarization ticket came back clean in 90 seconds. Ready to cut the public playtest tag whenever you say go.",
      "Heads up: bumping the Rust/C++ asset packer cache key tonight so first incremental build may take ~20s longer.",
    ],
  },
  {
    handle: "aria",
    name: "Aria Chen",
    role: "admin",
    discipline: "Producer & Community",
    about: "Playtest coordination, public devlogs, roadmap triage, and contributor onboarding.",
    hue: 235,
    focusChannels: ["announcements", "general", "qa-playtests", "random"],
    reactiveReplies: [
      "Awesome progress everyone — adding this to Friday's public devlog highlights!",
      "Playtest #19 signups just crossed 240 players. Let's freeze gameplay balance changes by Thursday 4pm.",
      "Love seeing this come together. I'll link the issue in the milestone tracker so contributors can pick up follow-ups.",
      "Quick reminder: drop any cool clips or shader screenshots in #general before tomorrow's community recap.",
    ],
  },
]

export const BASE_CHANNELS: ReadonlyArray<ChannelSpec> = [
  { slug: "general", name: "general", kind: "text" },
  { slug: "announcements", name: "announcements", kind: "text" },
  { slug: "engine-renderer", name: "engine-renderer", kind: "text" },
  { slug: "netcode-sync", name: "netcode-sync", kind: "text" },
  { slug: "gameplay-combat", name: "gameplay-combat", kind: "text" },
  { slug: "art-shaders", name: "art-shaders", kind: "text" },
  { slug: "audio-sfx", name: "audio-sfx", kind: "text" },
  { slug: "design-levels", name: "design-levels", kind: "text" },
  { slug: "qa-playtests", name: "qa-playtests", kind: "text" },
  { slug: "release-ops", name: "release-ops", kind: "text" },
  { slug: "random", name: "random", kind: "text" },
  { slug: "lounge", name: "Lounge", kind: "voice" },
  { slug: "playtest-voice", name: "Playtest Voice", kind: "voice" },
  { slug: "daily-standup", name: "Daily Standup", kind: "voice" },
]

export const EXTRA_CHANNELS: ReadonlyArray<ChannelSpec> = [
  { slug: "physics-sim", name: "physics-sim", kind: "text" },
  { slug: "modding-api", name: "modding-api", kind: "text" },
  { slug: "steam-deck", name: "steam-deck", kind: "text" },
  { slug: "replay-theater", name: "replay-theater", kind: "text" },
  { slug: "localization", name: "localization", kind: "text" },
  { slug: "accessibility", name: "accessibility", kind: "text" },
  { slug: "devlog-drafts", name: "devlog-drafts", kind: "text" },
  { slug: "contributor-help", name: "contributor-help", kind: "text" },
]

export const STUDIO_PROJECTS: ReadonlyArray<ProjectSpec> = [
  {
    slug: "voxel-engine",
    name: "Voxel Engine",
    keyPrefix: "ENG",
    status: "in_progress",
    summary: "Cross-platform Metal/Vulkan renderer, greedy chunk mesher, and hot-reloadable shader pipeline.",
    instructions:
      "Target 120fps on desktop and locked 60fps on Steam Deck. Zero per-frame heap allocations in render submission.",
    memoryDocs: [
      {
        path: "architecture/frame-graph.md",
        content:
          "# Frame Graph Budget\n\n- Shadow cascade pass: <= 1.8ms\n- Opaque voxel + character G-buffer: <= 2.4ms\n- Cel lighting + volumetric fog: <= 1.6ms\n- Transparent particles + HUD: <= 1.0ms\n- Total GPU budget at 1440p: **6.8ms** (p99 <= 8.0ms)\n",
      },
      {
        path: "conventions/shaders.md",
        content:
          "# Shader Authoring\n\nAll materials compile from shared WGSL/Slang sources to MSL and SPIR-V. Keep bind group 0 for per-frame uniforms and bind group 1 for material tables.\n",
      },
    ],
    decisions: [
      {
        question: "Default shadow cascade resolution for Steam Deck Medium preset?",
        options: [
          { id: "1024", label: "1024x1024 (saves 1.1ms GPU, softer edges)" },
          { id: "2048", label: "2048x2048 (crisp cel shadows, +0.9ms)" },
        ],
        answeredOptionID: "2048",
      },
      {
        question: "Should we enable async compute for particle simulation on macOS Apple Silicon?",
        options: [
          { id: "yes", label: "Enable async compute queue" },
          { id: "defer", label: "Keep inline until v0.10" },
        ],
      },
    ],
  },
  {
    slug: "starfall-arena",
    name: "Starfall Arena",
    keyPrefix: "STR",
    status: "in_progress",
    summary: "Flagship 4v4 aerial movement shooter built on Open Games Engine.",
    instructions:
      "Every movement tweak must be tested with both keyboard+mouse and DualSense/Steam Deck gamepad. Preserve readable silhouettes in 4v4 fights.",
    memoryDocs: [
      {
        path: "combat/movement-tuning.md",
        content:
          "# Movement Constants (v0.9)\n\n- Coyote time: `110ms`\n- Jump buffer: `120ms`\n- Air dash cooldown: `1.35s`\n- Parry active window: `140ms` (4-frame hitstop on deflect)\n",
      },
    ],
    decisions: [
      {
        question: "Overtime tie-breaker format for ranked 4v4 matches?",
        options: [
          { id: "sudden-death", label: "Sudden Death — single capture point" },
          { id: "shrinking-ring", label: "Shrinking Arena Ring (90s max)" },
        ],
        answeredOptionID: "shrinking-ring",
      },
    ],
  },
  {
    slug: "netcode-rollback",
    name: "Netcode & Rollback",
    keyPrefix: "NET",
    status: "in_progress",
    summary: "Deterministic 60Hz simulation, 8-frame rollback, and UDP delta snapshot compression.",
    instructions:
      "Simulation code must never call wall-clock time, OS RNG, or unsorted hash maps. Every PR touching sim runs the 500-match replay fuzzer.",
    memoryDocs: [
      {
        path: "protocol/snapshot-wire.md",
        content:
          "# Snapshot Wire Budget\n\nTarget <= 480 bytes per 60Hz tick for 8 players + 32 active projectiles using bit-packed quantized transforms and delta baselines.\n",
      },
    ],
    decisions: [
      {
        question: "Maximum rollback depth before switching to input delay?",
        options: [
          { id: "6f", label: "6 frames (100ms) + dynamic delay" },
          { id: "8f", label: "8 frames (133ms) + dynamic delay" },
        ],
        answeredOptionID: "8f",
      },
    ],
  },
  {
    slug: "audio-dsp",
    name: "Audio & Spatial DSP",
    keyPrefix: "AUD",
    status: "in_progress",
    summary: "Zero-allocation spatial mixer, raycast occlusion, and adaptive combat music stems.",
    instructions:
      "Audio render callback runs on real-time thread — zero locks, zero heap allocations, max 64 concurrent voices.",
    memoryDocs: [
      {
        path: "mixing/loudness-targets.md",
        content:
          "# Loudness Targets\n\n- Integrated loudness: `-14 LUFS`\n- True peak ceiling: `-1.0 dBTP`\n- Voice chat ducking: `-4.5 dB` on music stem\n",
      },
    ],
    decisions: [],
  },
  {
    slug: "level-editor",
    name: "Level Editor",
    keyPrefix: "LVL",
    status: "planned",
    summary: "In-engine multiplayer grayboxing, spline tools, and instant live playtest mode.",
    instructions: "Edits sync as lightweight CRDT ops so designers can block out arenas together in real time.",
    memoryDocs: [],
    decisions: [
      {
        question: "Map file serialization format for community mods?",
        options: [
          { id: "json-zstd", label: "Human-readable JSON + zstd for shipping" },
          { id: "binary", label: "Custom binary chunk container only" },
        ],
      },
    ],
  },
  {
    slug: "release-perf",
    name: "Release & Perf",
    keyPrefix: "REL",
    status: "in_progress",
    summary: "Steam Deck 60fps verification, nightly builds, and automated replay regression suite.",
    instructions: "Every nightly build posts frame-time percentiles and binary size deltas to #release-ops.",
    memoryDocs: [],
    decisions: [],
  },
]

export const LABEL_GROUPS: ReadonlyArray<LabelGroupSpec> = [
  {
    name: "Type",
    exclusive: true,
    labels: [
      { name: "bug", color: "#ef4444" },
      { name: "feature", color: "#3b82f6" },
      { name: "perf", color: "#f59e0b" },
      { name: "polish", color: "#a855f7" },
      { name: "tech-debt", color: "#6b7280" },
    ],
  },
  {
    name: "Area",
    exclusive: false,
    labels: [
      { name: "renderer", color: "#06b6d4" },
      { name: "netcode", color: "#10b981" },
      { name: "gameplay", color: "#f97316" },
      { name: "art", color: "#ec4899" },
      { name: "audio", color: "#8b5cf6" },
      { name: "ui", color: "#eab308" },
    ],
  },
  {
    name: "Platform",
    exclusive: false,
    labels: [
      { name: "macos", color: "#64748b" },
      { name: "steam-deck", color: "#14b8a6" },
    ],
  },
]

/** Deterministic PRNG (Mulberry32) so every run with the same seed reproduces identical data. */
export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function pick<T>(rng: () => number, items: ReadonlyArray<T>): T {
  const item = items[Math.floor(rng() * items.length)]
  if (item === undefined) throw new Error("Cannot pick from an empty array")
  return item
}

export function intRange(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

export function deterministicId(prefix: string, seed: number, index: number): string {
  const a = ((seed * 2654435761) ^ (index * 2246822519)) >>> 0
  const b = ((index * 3266489917 + 0x9e3779b9) ^ (seed * 668265263)) >>> 0
  const seq = index.toString(36).padStart(5, "0")
  const hash = a.toString(36).padStart(7, "0") + b.toString(36).padStart(7, "0")
  return `${prefix}_${seq}${hash}`.replaceAll(/[^a-z0-9_]/g, "0")
}

interface IssueTemplate {
  readonly projectSlug: string
  readonly title: string
  readonly description: string
  readonly typeLabel: string
  readonly areaLabel: string
  readonly platformLabel?: string
  readonly scopes: ReadonlyArray<string>
  readonly statusBias?: "queued" | "working" | "needs_you" | "blocked" | "done" | "canceled"
  readonly priorityBias?: 0 | 1 | 2 | 3 | 4
}

const ISSUE_TEMPLATES: ReadonlyArray<IssueTemplate> = [
  {
    projectSlug: "voxel-engine",
    title: "Instance foliage draw calls in opaque pass",
    description:
      "## Context\nSkybridge currently submits 940 separate foliage draws.\n\n## Goal\nBatch identical grass/fern meshes into indirect instanced draws so total opaque draws stay under 450.\n\n## Acceptance\n- GPU frame time on M3 Max <= 5.2ms\n- Zero visual pop on LOD transition",
    typeLabel: "perf",
    areaLabel: "renderer",
    platformLabel: "steam-deck",
    scopes: ["engine/renderer/foliage.zig", "shaders/foliage.wgsl"],
    statusBias: "done",
    priorityBias: 2,
  },
  {
    projectSlug: "voxel-engine",
    title: "Fix shadow cascade seam flicker at 45m split",
    description:
      "Visible shimmer along the cascade 1 -> 2 transition when camera pitches rapidly during aerial dashes. Add 4% blend band with rotated Poisson PCF.",
    typeLabel: "bug",
    areaLabel: "renderer",
    scopes: ["shaders/shadow_csm.wgsl", "engine/renderer/shadows.zig"],
    statusBias: "working",
    priorityBias: 2,
  },
  {
    projectSlug: "voxel-engine",
    title: "Shader hot-reload leaks old Metal pipeline states",
    description:
      "After ~30 shader edits in a single session, RSS climbs by ~400MB because retired `MTLRenderPipelineState` handles stay referenced by the fallback cache.",
    typeLabel: "bug",
    areaLabel: "renderer",
    platformLabel: "macos",
    scopes: ["engine/metal/pipeline_cache.mm"],
    statusBias: "needs_you",
    priorityBias: 1,
  },
  {
    projectSlug: "voxel-engine",
    title: "Greedy mesher produces T-junction cracks on chunk borders",
    description:
      "Sub-pixel skybox sparkles appear along diagonal chunk seams in Canyon. Stitch boundary quads or emit skirt indices on LOD mismatches.",
    typeLabel: "bug",
    areaLabel: "renderer",
    scopes: ["engine/voxel/greedy_mesher.zig"],
    priorityBias: 2,
  },
  {
    projectSlug: "voxel-engine",
    title: "Warm SPIR-V & MSL pipeline cache during splash screen",
    description:
      "Eliminate the 180ms hitch on first explosion particle spawn by precompiling the 14 combat PSOs asynchronously on startup.",
    typeLabel: "perf",
    areaLabel: "renderer",
    platformLabel: "steam-deck",
    scopes: ["engine/renderer/pso_warmup.zig"],
    priorityBias: 1,
  },
  {
    projectSlug: "voxel-engine",
    title: "Add volumetric god-ray pass for Skybridge sunset lighting",
    description:
      "Half-res raymarched fog volume with temporal reprojection and blue-noise dithering. Budget <= 0.7ms on Steam Deck.",
    typeLabel: "feature",
    areaLabel: "art",
    scopes: ["shaders/volumetric_fog.wgsl", "engine/renderer/post.zig"],
    priorityBias: 3,
  },
  {
    projectSlug: "starfall-arena",
    title: "Tune coyote time and jump buffer for high-speed wall kicks",
    description:
      "Playtesters report missed jumps when chaining off sloped pillars. Increase coyote window to 110ms and preserve horizontal carry speed.",
    typeLabel: "polish",
    areaLabel: "gameplay",
    scopes: ["game/sim/movement.zig", "game/sim/wallkick.zig"],
    statusBias: "done",
    priorityBias: 2,
  },
  {
    projectSlug: "starfall-arena",
    title: "Parry deflect hitstop feels inconsistent between 60Hz and 120Hz",
    description:
      "Hitstop timer was decrementing per render frame instead of simulation ticks, halving freeze duration on 120Hz monitors.",
    typeLabel: "bug",
    areaLabel: "gameplay",
    scopes: ["game/sim/combat.zig"],
    statusBias: "working",
    priorityBias: 1,
  },
  {
    projectSlug: "starfall-arena",
    title: "Add colorblind-safe team outline palette presets",
    description:
      "Support Deuteranopia, Protanopia, and Tritanopia presets for player silhouettes, capture zones, and projectile trails.",
    typeLabel: "feature",
    areaLabel: "ui",
    scopes: ["game/ui/accessibility.zig", "shaders/outline.wgsl"],
    priorityBias: 2,
  },
  {
    projectSlug: "starfall-arena",
    title: "Gamepad focus lost when closing scoreboard mid-respawn",
    description:
      "Holding Tab/Select on controller while respawning leaves UI focus stuck on the hidden scoreboard overlay until B is pressed twice.",
    typeLabel: "bug",
    areaLabel: "ui",
    platformLabel: "steam-deck",
    scopes: ["game/ui/scoreboard.zig", "game/ui/focus.zig"],
    statusBias: "needs_you",
    priorityBias: 2,
  },
  {
    projectSlug: "starfall-arena",
    title: "Grapple hook clips through thin catwalk railings on Foundry",
    description:
      "Ray-vs-capsule sweep misses railings thinner than 8cm when player velocity exceeds 24m/s. Switch to continuous swept sphere.",
    typeLabel: "bug",
    areaLabel: "gameplay",
    scopes: ["game/sim/grapple.zig", "engine/physics/sweep.zig"],
    priorityBias: 2,
  },
  {
    projectSlug: "starfall-arena",
    title: "Diegetic stamina arc around reticle",
    description:
      "Replace bottom-left stamina bar with subtle curved arc flanking the crosshair that pulses amber when dash is ready.",
    typeLabel: "polish",
    areaLabel: "ui",
    scopes: ["game/ui/hud_reticle.zig"],
    priorityBias: 3,
  },
  {
    projectSlug: "netcode-rollback",
    title: "Deterministic projectile spawn order on simultaneous rollbacks",
    description:
      "When two players fire on the exact same tick during a 5-frame rollback, entity IDs diverge because the spawn queue iterates an unordered map. Sort by player slot.",
    typeLabel: "bug",
    areaLabel: "netcode",
    scopes: ["net/sim/projectile_queue.zig"],
    statusBias: "working",
    priorityBias: 1,
  },
  {
    projectSlug: "netcode-rollback",
    title: "Quantize quaternion rotations to smallest-three 30-bit encoding",
    description:
      "Cuts per-player snapshot size by 14 bytes/tick (~6.7 KB/s saved per 8-player match) with <0.08 deg max angular error.",
    typeLabel: "perf",
    areaLabel: "netcode",
    scopes: ["net/wire/bitpack.zig"],
    statusBias: "done",
    priorityBias: 2,
  },
  {
    projectSlug: "netcode-rollback",
    title: "Jitter buffer stalls for 400ms after brief Wi-Fi roaming spike",
    description:
      "Adaptive buffer expands smoothly on latency spikes but takes 12 seconds to decay back down. Use asymmetric EWMA decay.",
    typeLabel: "bug",
    areaLabel: "netcode",
    scopes: ["net/transport/jitter.zig"],
    priorityBias: 2,
  },
  {
    projectSlug: "netcode-rollback",
    title: "Add automatic desync state-hash dump uploader for QA builds",
    description:
      "When two peers disagree on tick checksum, compress the last 60 ticks of inputs + state summary and save to `replays/desync-*.bin`.",
    typeLabel: "feature",
    areaLabel: "netcode",
    scopes: ["net/debug/desync_dump.zig"],
    priorityBias: 3,
  },
  {
    projectSlug: "audio-dsp",
    title: "Eliminate mutex contention in spatial voice pool",
    description:
      "Audio callback occasionally glitches on macOS when >12 rockets detonate simultaneously. Replace lock with SPSC ring buffer.",
    typeLabel: "perf",
    areaLabel: "audio",
    platformLabel: "macos",
    scopes: ["audio/mixer/voice_pool.zig"],
    statusBias: "needs_you",
    priorityBias: 1,
  },
  {
    projectSlug: "audio-dsp",
    title: "Portal-based reverb occlusion between Foundry indoor & outdoor zones",
    description: "Outdoor wind and distant gunfire should low-pass cleanly when stepping inside the foundry tunnel.",
    typeLabel: "feature",
    areaLabel: "audio",
    scopes: ["audio/dsp/occlusion.zig", "audio/dsp/reverb.zig"],
    priorityBias: 3,
  },
  {
    projectSlug: "audio-dsp",
    title: "Adaptive overtime music stem crossfade on 4-bar boundary",
    description:
      "Quantize intensity transitions to the musical grid so percussion ramps never feel jarring during sudden death.",
    typeLabel: "polish",
    areaLabel: "audio",
    scopes: ["audio/music/conductor.zig"],
    statusBias: "done",
    priorityBias: 3,
  },
  {
    projectSlug: "level-editor",
    title: "Multiplayer CRDT brush sync for live grayboxing",
    description:
      "Allow 2-4 designers to edit CSG blocks and jump pads simultaneously with per-user colored selection gizmos.",
    typeLabel: "feature",
    areaLabel: "ui",
    scopes: ["editor/crdt/ops.zig", "editor/viewport/gizmo.zig"],
    priorityBias: 2,
  },
  {
    projectSlug: "level-editor",
    title: "One-key toggle between editor flycam and live playtest pawn",
    description: "Pressing F5 drops the designer straight into the arena at camera position with zero scene reload.",
    typeLabel: "feature",
    areaLabel: "gameplay",
    scopes: ["editor/playtest_toggle.zig"],
    priorityBias: 2,
  },
  {
    projectSlug: "release-perf",
    title: "Steam Deck 60fps automated soak test in nightly CI",
    description:
      "Run 3 scripted 4v4 bot matches on Deck hardware runner and fail the build if p99 frame time exceeds 16.2ms.",
    typeLabel: "perf",
    areaLabel: "renderer",
    platformLabel: "steam-deck",
    scopes: ["ci/perf/deck_soak.ts"],
    statusBias: "working",
    priorityBias: 2,
  },
  {
    projectSlug: "release-perf",
    title: "macOS universal binary notarization intermittently times out",
    description:
      "Apple notarytool stalls on slow runner nights; add retry with exponential backoff and staple verification.",
    typeLabel: "bug",
    areaLabel: "renderer",
    platformLabel: "macos",
    scopes: ["ci/release/notarize.ts"],
    statusBias: "blocked",
    priorityBias: 2,
  },
  {
    projectSlug: "release-perf",
    title: "Publish weekly frame-time & binary-size trend chart to #release-ops",
    description: "Track macOS/Linux/Windows artifact sizes and median/p99 frame times across every nightly commit.",
    typeLabel: "feature",
    areaLabel: "ui",
    scopes: ["ci/perf/report.ts"],
    priorityBias: 4,
  },
]

const VARIANT_MODIFIERS = [
  "on Skybridge arena",
  "on Foundry map",
  "on Canyon outskirts",
  "in 4v4 overtime",
  "at 1440p ultrawide",
  "with 8 players active",
  "under 3% packet loss",
  "during rapid map transitions",
  "with gamepad input",
  "when spectating replay",
  "after hot-reloading assets",
  "on low-power battery profile",
]

const ISSUE_COMMENTS_POOL = [
  "Reproduced this locally on build #414. Grabbing a frame capture now so we have hard numbers.",
  "Just pushed a fix candidate to the branch — p99 dropped from 14.9ms to 9.2ms in my test run.",
  "Tested with 4 bots + 2 live peers at 80ms simulated RTT and couldn't trigger the regression anymore.",
  "Wait, does this also affect the replay viewer? Let's double-check before marking done.",
  "Good catch — I added a deterministic unit test for this edge case so the fuzzer covers it going forward.",
  "Reviewed the diff, looks super clean. One tiny nit: can we avoid allocating a temp Vec inside the inner loop?",
  "Confirmed on Steam Deck OLED! Locked 60fps even during heavy particle bursts.",
  "Bumping priority to High since three players hit this during Friday's community playtest.",
  "Split the shader cleanup into a follow-up sub-issue so this PR stays small and easy to bisect.",
  "Verified in tonight's nightly. Closing out!",
]

interface ConversationScript {
  readonly channel: string
  readonly turns: ReadonlyArray<{
    readonly persona: string
    readonly text: string
    readonly reactions?: ReadonlyArray<string>
    readonly edited?: boolean
  }>
}

const CONVERSATION_SCRIPTS: ReadonlyArray<ConversationScript> = [
  {
    channel: "general",
    turns: [
      {
        persona: "aria",
        text: "Playtest #18 wrap-up: 186 players joined across 42 matches! Biggest praise was the new aerial dash feel and Skybridge sunset lighting.",
        reactions: ["🔥", "🎉", "🚀"],
      },
      {
        persona: "kenji",
        text: "Seeing people chain wall-kicks into mid-air parries on their very first match made my whole week.",
        reactions: ["❤️", "🔥"],
      },
      {
        persona: "eli",
        text: "Zero hard crashes across all 42 matches too! Only 2 minor HUD glitches and one shadow seam bug we already logged.",
        reactions: ["👏", "💯"],
      },
      {
        persona: "maya",
        text: "Huge credit to @devon on the rollback stability — even EU-to-US East lobbies stayed buttery smooth.",
      },
      {
        persona: "devon",
        text: "Haha thanks! One tiny desync popped up in match #31 when two rockets spawned on the exact same tick, already got a fix brewing.",
        reactions: ["👀"],
      },
    ],
  },
  {
    channel: "announcements",
    turns: [
      {
        persona: "aria",
        text: "**Open Games v0.9-rc1 is live on the staging branch!**\n- New Skybridge & Foundry lighting pass\n- 8-frame rollback netcode with 30-bit quantized rotations\n- Spatial reverb portals + adaptive overtime music\n- Locked 60fps Steam Deck preset",
        reactions: ["🚀", "🎉", "🔥"],
      },
      {
        persona: "lucas",
        text: "Binaries are signed and uploaded for macOS arm64, Linux x86_64, and Windows. Drop any install quirks in #release-ops.",
        reactions: ["✅"],
      },
    ],
  },
  {
    channel: "engine-renderer",
    turns: [
      {
        persona: "maya",
        text: "Ran a Metal GPU counter trace on Skybridge. Foliage was 940 separate draw calls eating 3.1ms on its own. Switching to indirect instancing cut it to 18 draws and 0.45ms.",
        reactions: ["🤯", "🔥"],
      },
      {
        persona: "sara",
        text: "That's wild! Does indirect instancing still support per-clump wind phase offsets from the vertex color channel?",
      },
      {
        persona: "maya",
        text: "Yep — packed `(x, y, z, phase)` into a single `vec4<f32>` per instance buffer entry, so your wind shader works unchanged.",
        reactions: ["🙌"],
        edited: true,
      },
      {
        persona: "eli",
        text: "Just pulled that branch onto Steam Deck: median frame time dropped from 15.6ms to 11.9ms!",
        reactions: ["🚀", "💚"],
      },
    ],
  },
  {
    channel: "netcode-sync",
    turns: [
      {
        persona: "devon",
        text: "Found why tick 4812 diverged in replay #31: `spawn_projectiles` was iterating a hash map keyed by `EntityID` instead of sorted `PlayerSlot`. On a 5-frame rollback two clients allocated IDs in opposite order.",
        reactions: ["🎯"],
      },
      {
        persona: "eli",
        text: "Classic! I'm adding a multi-fire same-tick scenario to the nightly replay fuzzer so it can never sneak back in.",
        reactions: ["🙏"],
      },
      {
        persona: "kenji",
        text: "Wait — should we also check melee clash resolution on simultaneous parry ticks?",
      },
      {
        persona: "devon",
        text: "Already sorted by `(tick, player_slot)` there, just double-checked `combat.zig` and it's clean.",
        reactions: ["✅"],
      },
    ],
  },
  {
    channel: "gameplay-combat",
    turns: [
      {
        persona: "kenji",
        text: "Quick feel experiment: bumped coyote time from 85ms -> 110ms and added 4 frames of hitstop on air-parry deflects. Anyone down for a 5-min test in Playtest Voice?",
        reactions: ["🎮", "👀"],
      },
      {
        persona: "priya",
        text: "Jumping in right now! Want to see how the new coyote window feels on the Foundry jump-pad chain.",
      },
      {
        persona: "nora",
        text: "Paired with the new reticle stamina arc, timing the second dash feels effortless now.",
        reactions: ["🔥"],
      },
      {
        persona: "tomas",
        text: "And the 4-frame hitstop gives the parry metallic ring just enough breathing room to punch through the mix!",
        reactions: ["🎧", "✨"],
      },
    ],
  },
  {
    channel: "art-shaders",
    turns: [
      {
        persona: "sara",
        text: "Swapped the water caustics from dual-octave simplex to single-tap voronoi with a scrolling UV warp. Looks crisper AND saved 0.4ms on GPU.",
        reactions: ["✨", "🔥"],
      },
      {
        persona: "maya",
        text: "Clean! Did you pack the voronoi lookup into the shared noise atlas or a standalone 256x256 R8 texture?",
      },
      {
        persona: "sara",
        text: "Shared 256x256 RGBA8 noise atlas — channel B was unused so it's literally zero extra texture binds.",
        reactions: ["🧠", "💯"],
      },
    ],
  },
  {
    channel: "audio-sfx",
    turns: [
      {
        persona: "tomas",
        text: "Replaced the mutex in `voice_pool.zig` with a lock-free SPSC ring buffer. Fired 40 simultaneous rockets on macOS and zero audio xruns.",
        reactions: ["🎧", "🔥"],
      },
      {
        persona: "maya",
        text: "Love zero-alloc real-time threads. Did voice stealing kick in cleanly around voice 64?",
      },
      {
        persona: "tomas",
        text: "Yep, oldest lowest-priority ambient footsteps gracefully fade out over 12ms so combat cues stay crystal clear.",
        reactions: ["👏"],
      },
    ],
  },
  {
    channel: "design-levels",
    turns: [
      {
        persona: "priya",
        text: "Overlayed kill heatmaps from 40 matches on Skybridge — 70% of fights cluster on the lower bridge. Widened the upper flank by 2.5m and added a boost ring to reward vertical control.",
        reactions: ["🗺️", "🔥"],
      },
      {
        persona: "kenji",
        text: "Just ran laps on the updated layout — the upper boost ring chains straight into the spire wall-kick!",
        reactions: ["🚀"],
      },
      {
        persona: "sara",
        text: "I'll add a warm beacon light on the boost ring so players spot the new route immediately from spawn.",
        reactions: ["❤️"],
      },
    ],
  },
  {
    channel: "qa-playtests",
    turns: [
      {
        persona: "eli",
        text: "Nightly replay fuzzer summary: 1,200 simulated 4v4 matches, 0 desyncs, 0 crashes, peak RSS flat at 612MB. Steam Deck p99 = 14.8ms.",
        reactions: ["✅", "🎉"],
      },
      {
        persona: "nora",
        text: "Found one gamepad focus bug when holding scoreboard during respawn — filed it and already have a 10-line fix ready.",
        reactions: ["🙌"],
      },
    ],
  },
  {
    channel: "release-ops",
    turns: [
      {
        persona: "lucas",
        text: "Cached the SPIR-V shader artifacts in CI — nightly pipeline dropped from 8m40s to 3m15s.",
        reactions: ["⚡", "🔥"],
      },
      {
        persona: "aria",
        text: "That makes hotfix turnarounds during playtest weekends SO much nicer. Thank you @lucas!",
        reactions: ["💚"],
      },
    ],
  },
  {
    channel: "random",
    turns: [
      {
        persona: "tomas",
        text: "Recorded myself hitting a cast-iron skillet with a wooden spoon for 20 minutes and somehow it became our best parry sound effect.",
        reactions: ["😂", "🍳", "🔥"],
      },
      {
        persona: "sara",
        text: "Peak indie game dev energy right there.",
        reactions: ["😂"],
      },
      {
        persona: "kenji",
        text: "Please put 'Cast Iron Skillet' in the game credits under Special Thanks.",
        reactions: ["💯", "😂"],
      },
    ],
  },
]

const SHORT_CHATTER: ReadonlyArray<{ readonly channel: string; readonly templates: ReadonlyArray<string> }> = [
  {
    channel: "general",
    templates: [
      "Morning team! Jumping into triage and then playtest prep.",
      "Anyone free for a quick 4v4 scrim in 15 mins to test the latest movement curve?",
      "Just saw a community clip of someone chaining 5 wall-kicks across Canyon — wild!",
      "Pushed a small QoL tweak to the settings menu, feels way snappier now.",
      "Reminder: Friday playtest starts at 2pm CT in Playtest Voice.",
      "Coffee #2 acquired, diving into the remaining v0.9 polish tickets.",
    ],
  },
  {
    channel: "engine-renderer",
    templates: [
      "Profiled the G-buffer pass at 4K — bandwidth is down 18% after packing normals into octahedral RG16.",
      "Double-checking Vulkan validation layers on Linux before merging the descriptor pool refactor.",
      "Frame pacing graph is dead flat at 8.33ms on 120Hz ProMotion now.",
      "Anyone else seeing a 1-frame flash when toggling MSAA from 4x to 2x?",
      "Shader compile cache hit rate is 99.4% on warm boot.",
    ],
  },
  {
    channel: "netcode-sync",
    templates: [
      "Bandwidth per client is holding steady at 29 KB/s during full 8-player firefights.",
      "Testing 120ms RTT + 2% packet loss profile on the relay — rollback feels invisible.",
      "Confirmed replay files from last week still load cleanly after the bitpack header bump.",
      "Added tick-drift telemetry to the debug overlay so QA can screenshot spikes directly.",
    ],
  },
  {
    channel: "gameplay-combat",
    templates: [
      "Trimmed dash cancel recovery by 1 tick; combos feel noticeably more responsive.",
      "Testing aim-assist falloff curves on Steam Deck — subtle slowdown at mid-range feels great.",
      "Bounce pad launch angle on Foundry feels way less punishing now.",
      "Prototyping a quick-ping wheel for non-voice teammates.",
    ],
  },
  {
    channel: "art-shaders",
    templates: [
      "Updated the Skybridge cloud deck with softer rim highlights.",
      "Testing a new hit-flash fresnel shader that stays legible in dark interiors.",
      "Cut particle overdraw in half by trimming transparent quad bounds on smoke puffs.",
      "Uploaded the updated icon sheet for weapon pickups.",
    ],
  },
  {
    channel: "audio-sfx",
    templates: [
      "Tweaked distant explosion low-pass curve so cross-map fights feel grounded.",
      "Added 6 new metal-grate footstep variations for Foundry catwalks.",
      "Ducking music stem by 4.5dB when teammates speak in voice chat — sounds super clean.",
    ],
  },
  {
    channel: "design-levels",
    templates: [
      "Adjusted spawn line-of-sight on Canyon so fresh spawns always have two cover options.",
      "Added subtle floor chevron decals guiding new players toward the mid jump pad.",
      "Testing a slightly tighter overtime ring radius on Skybridge.",
    ],
  },
  {
    channel: "qa-playtests",
    templates: [
      "Logged 2 minor UI clipping issues at 16:10 aspect ratio on Steam Deck.",
      "Verified hotfix build on macOS 15 + Windows 11 — both boot straight into lobby in 1.4s.",
      "Fuzzer passed 600 seeds overnight with zero assertion failures.",
    ],
  },
  {
    channel: "release-ops",
    templates: [
      "Nightly build green across all 3 desktop targets.",
      "Uploaded updated Steam Deck controller config to the beta branch.",
      "Binary size delta this week: -1.8MB after stripping unused debug symbols.",
    ],
  },
  {
    channel: "random",
    templates: [
      "Just got launched into orbit by a double jump-pad physics bug and honestly I kind of want to keep it as a secret mode.",
      "What's everyone playing this weekend?",
      "Friendly reminder to stretch your wrists!",
      "Finally fixed my desk cable management and gained +10fps IRL.",
    ],
  },
]

export interface GeneratedSeedData {
  readonly labelGroups: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly exclusive: boolean
    readonly createdAt: number
  }>
  readonly labels: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly color: string
    readonly groupID: string
    readonly createdAt: number
  }>
  readonly issues: ReadonlyArray<{
    readonly id: string
    readonly projectID: string
    readonly key: string
    readonly title: string
    readonly description: string
    readonly status: "queued" | "working" | "needs_you" | "blocked" | "done" | "canceled"
    readonly priority: 0 | 1 | 2 | 3 | 4
    readonly assigneeID: string | null
    readonly labelIDs: ReadonlyArray<string>
    readonly parentIssueID: string | null
    readonly branch: string | null
    readonly prURL: string | null
    readonly touchedScopes: ReadonlyArray<string>
    readonly sortOrder: string
    readonly createdAt: number
    readonly updatedAt: number
  }>
  readonly issueComments: ReadonlyArray<{
    readonly id: string
    readonly issueID: string
    readonly authorID: string
    readonly authorRole: "user" | "agent"
    readonly authorName: string
    readonly body: string
    readonly createdAt: number
    readonly updatedAt: number
  }>
  readonly messages: ReadonlyArray<{
    readonly id: string
    readonly channelID: string
    readonly authorUserID: string
    readonly authorName: string
    readonly body: string
    readonly mentions?: ReadonlyArray<{ readonly userID: string; readonly name: string }>
    readonly references?: ReadonlyArray<{ readonly kind: "ticket"; readonly id: string; readonly label: string }>
    readonly createdAt: number
    readonly editedAt?: number
  }>
  readonly reactions: ReadonlyArray<{
    readonly messageID: string
    readonly channelID: string
    readonly emoji: string
    readonly userID: string
    readonly createdAt: number
  }>
  readonly projectMemory: ReadonlyArray<{
    readonly projectID: string
    readonly path: string
    readonly content: string
    readonly updatedBy: string
    readonly updatedAt: number
  }>
  readonly decisions: ReadonlyArray<{
    readonly projectID: string
    readonly question: string
    readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>
    readonly optionID?: string
    readonly answeredByID?: string
    readonly answeredByName?: string
    readonly createdAt: number
  }>
}

export interface PersonaRuntime {
  readonly handle: string
  readonly userID: string
  readonly name: string
  readonly email: string
  readonly role: "admin" | "member"
}

export function generateOpenGamesSeed(input: {
  readonly size: SeedSize
  readonly seed: number
  readonly now: number
  readonly personas: ReadonlyArray<PersonaRuntime>
  readonly channelsBySlug: ReadonlyMap<string, string>
  readonly projectsBySlug: ReadonlyMap<string, { readonly id: string; readonly keyPrefix: string }>
}): GeneratedSeedData {
  const preset = SIZE_PRESETS[input.size]
  const rng = createRng(input.seed)
  const historyMs = preset.historyDays * 24 * 60 * 60 * 1000
  const startMs = input.now - historyMs
  const personaByHandle = new Map(input.personas.map((p) => [p.handle, p]))
  const fallbackPersona = input.personas[0]
  if (!fallbackPersona) throw new Error("At least one persona is required to generate seed data")

  const resolvePersona = (handle: string): PersonaRuntime => personaByHandle.get(handle) ?? fallbackPersona

  const labelGroups: Array<{ id: string; name: string; exclusive: boolean; createdAt: number }> = []
  const labels: Array<{ id: string; name: string; color: string; groupID: string; createdAt: number }> = []
  const labelIDByName = new Map<string, string>()

  let groupIdx = 1
  let labelIdx = 1
  for (const group of LABEL_GROUPS) {
    const groupID = deterministicId("lbg", input.seed, groupIdx++)
    labelGroups.push({ id: groupID, name: group.name, exclusive: group.exclusive, createdAt: startMs })
    for (const label of group.labels) {
      const labelID = deterministicId("lbl", input.seed, labelIdx++)
      labels.push({ id: labelID, name: label.name, color: label.color, groupID, createdAt: startMs })
      labelIDByName.set(label.name, labelID)
    }
  }

  const statuses: ReadonlyArray<"queued" | "working" | "needs_you" | "blocked" | "done" | "canceled"> = [
    "queued",
    "queued",
    "queued",
    "working",
    "working",
    "needs_you",
    "blocked",
    "done",
    "done",
    "done",
    "canceled",
  ]
  const priorities: ReadonlyArray<0 | 1 | 2 | 3 | 4> = [0, 1, 2, 2, 3, 3, 3, 4]
  const keyCounters = new Map<string, number>()

  const issues: Array<GeneratedSeedData["issues"][number]> = []
  const issueComments: Array<GeneratedSeedData["issueComments"][number]> = []
  let commentIdx = 1

  const availableProjects = [...input.projectsBySlug.values()]
  if (availableProjects.length === 0) throw new Error("At least one project is required")
  for (let i = 0; i < preset.targetIssues; i += 1) {
    const template = ISSUE_TEMPLATES[i % ISSUE_TEMPLATES.length]
    if (!template) continue
    const projectEntry =
      input.projectsBySlug.get(template.projectSlug) ?? availableProjects[i % availableProjects.length]
    if (!projectEntry) continue
    const prefix = projectEntry.keyPrefix
    const seq = (keyCounters.get(prefix) ?? 0) + 1
    keyCounters.set(prefix, seq)
    const key = `${prefix}-${seq}`
    const id = deterministicId("iss", input.seed, i + 1)

    const isVariant = i >= ISSUE_TEMPLATES.length
    const title = isVariant ? `${template.title} (${pick(rng, VARIANT_MODIFIERS)})` : template.title
    const status = !isVariant && template.statusBias ? template.statusBias : pick(rng, statuses)
    const priority = !isVariant && template.priorityBias !== undefined ? template.priorityBias : pick(rng, priorities)
    const assignee = rng() < 0.85 ? pick(rng, input.personas) : null

    const issueLabelIDs: Array<string> = []
    const tLabel = labelIDByName.get(template.typeLabel)
    const aLabel = labelIDByName.get(template.areaLabel)
    const pLabel = template.platformLabel ? labelIDByName.get(template.platformLabel) : undefined
    if (tLabel) issueLabelIDs.push(tLabel)
    if (aLabel) issueLabelIDs.push(aLabel)
    if (pLabel) issueLabelIDs.push(pLabel)

    const createdAt = Math.floor(startMs + (historyMs * (i + rng() * 0.8)) / preset.targetIssues)
    const updatedAt = Math.min(input.now - 60_000, createdAt + intRange(rng, 10, 480) * 60_000)

    const parentCandidate =
      i > 12 && rng() < 0.14
        ? issues.find((existing) => existing.projectID === projectEntry.id && existing.parentIssueID === null)
        : undefined

    const branch =
      status === "working" || status === "needs_you" || status === "done"
        ? `${key.toLowerCase()}-${title
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/g, "-")
            .slice(0, 28)
            .replace(/-$/u, "")}`
        : null
    const prURL =
      status === "needs_you" || status === "done" ? `https://github.com/open-games/starfall/pull/${100 + i}` : null

    issues.push({
      id,
      projectID: projectEntry.id,
      key,
      title,
      description: template.description,
      status,
      priority,
      assigneeID: assignee ? assignee.userID : null,
      labelIDs: issueLabelIDs,
      parentIssueID: parentCandidate ? parentCandidate.id : null,
      branch,
      prURL,
      touchedScopes: template.scopes,
      sortOrder: `a${String(i).padStart(5, "0")}`,
      createdAt,
      updatedAt,
    })

    const numComments = status === "queued" ? intRange(rng, 0, 1) : intRange(rng, 1, 3)
    for (let c = 0; c < numComments; c += 1) {
      const commenter = pick(rng, input.personas)
      const cAt = Math.min(input.now - 30_000, createdAt + (c + 1) * intRange(rng, 15, 240) * 60_000)
      issueComments.push({
        id: deterministicId("icm", input.seed, commentIdx++),
        issueID: id,
        authorID: commenter.userID,
        authorRole: "user",
        authorName: commenter.name,
        body: pick(rng, ISSUE_COMMENTS_POOL),
        createdAt: cAt,
        updatedAt: cAt,
      })
    }
  }

  // Generate backdated messages grouped per channel in strict chronological order
  const textChannelSlugs = [...input.channelsBySlug.keys()].filter(
    (slug) => !["lounge", "playtest-voice", "daily-standup"].includes(slug),
  )
  const rawMessages: Array<{
    channelSlug: string
    channelID: string
    author: PersonaRuntime
    body: string
    mentions?: Array<{ userID: string; name: string }>
    references?: Array<{ kind: "ticket"; id: string; label: string }>
    createdAt: number
    editedAt?: number
    seedReactions: Array<string>
  }> = []

  // 1. Seed rich multi-turn curated conversations near the recent half of the timeline
  for (const script of CONVERSATION_SCRIPTS) {
    const channelID = input.channelsBySlug.get(script.channel)
    if (!channelID) continue
    const baseTime = input.now - intRange(rng, 2, Math.max(3, Math.floor(preset.historyDays / 3))) * 24 * 60 * 60 * 1000
    let cursor = baseTime
    for (const turn of script.turns) {
      cursor += intRange(rng, 45, 420) * 1000
      const author = resolvePersona(turn.persona)
      const mentions: Array<{ userID: string; name: string }> = []
      for (const p of input.personas) {
        if (turn.text.includes(`@${p.handle}`)) {
          mentions.push({ userID: p.userID, name: p.name })
        }
      }
      rawMessages.push({
        channelSlug: script.channel,
        channelID,
        author,
        body: turn.text,
        mentions: mentions.length > 0 ? mentions : undefined,
        createdAt: Math.min(input.now - 120_000, cursor),
        editedAt: turn.edited ? Math.min(input.now - 60_000, cursor + 45_000) : undefined,
        seedReactions: [...(turn.reactions ?? [])],
      })
    }
  }

  // 2. Fill remaining target messages across channels & full history span for realistic scrollback & perf testing
  const chatterByChannel = new Map(SHORT_CHATTER.map((c) => [c.channel, c.templates]))
  const fallbackChatter = SHORT_CHATTER[0]?.templates ?? ["Working on open-games polish!"]
  const remaining = Math.max(0, preset.targetMessages - rawMessages.length)
  const emojiPool = ["🔥", "👍", "🚀", "👀", "❤️", "✅", "🎉", "💯"]

  for (let m = 0; m < remaining; m += 1) {
    const slug = textChannelSlugs[m % textChannelSlugs.length]
    if (!slug) continue
    const channelID = input.channelsBySlug.get(slug)
    if (!channelID) continue
    const templates = chatterByChannel.get(slug) ?? fallbackChatter
    const author = pick(rng, input.personas)
    const createdAt = Math.floor(startMs + ((historyMs - 180_000) * (m + rng())) / Math.max(1, remaining))
    let body = pick(rng, templates)
    const references: Array<{ kind: "ticket"; id: string; label: string }> = []
    if (issues.length > 0 && rng() < 0.28) {
      const refIssue = pick(rng, issues)
      body = `${body} (tracking in ${refIssue.key})`
      references.push({ kind: "ticket", id: refIssue.id, label: refIssue.key })
    }
    const mentions: Array<{ userID: string; name: string }> = []
    if (rng() < 0.16) {
      const mentioned = pick(rng, input.personas)
      if (mentioned.userID !== author.userID) {
        body = `@${mentioned.handle} ${body}`
        mentions.push({ userID: mentioned.userID, name: mentioned.name })
      }
    }
    const seedReactions = rng() < 0.25 ? [pick(rng, emojiPool)] : []
    rawMessages.push({
      channelSlug: slug,
      channelID,
      author,
      body,
      mentions: mentions.length > 0 ? mentions : undefined,
      references: references.length > 0 ? references : undefined,
      createdAt,
      editedAt: rng() < 0.05 ? createdAt + 35_000 : undefined,
      seedReactions,
    })
  }

  // Sort globally by createdAt ASC so per-channel sync_seq matches chronological order
  rawMessages.sort((a, b) => a.createdAt - b.createdAt)

  const messages: Array<GeneratedSeedData["messages"][number]> = []
  const reactions: Array<GeneratedSeedData["reactions"][number]> = []

  for (let idx = 0; idx < rawMessages.length; idx += 1) {
    const item = rawMessages[idx]
    if (!item) continue
    const msgID = deterministicId("msg", input.seed, idx + 1)
    messages.push({
      id: msgID,
      channelID: item.channelID,
      authorUserID: item.author.userID,
      authorName: item.author.name,
      body: item.body,
      mentions: item.mentions,
      references: item.references,
      createdAt: item.createdAt,
      editedAt: item.editedAt,
    })
    for (const emoji of item.seedReactions) {
      const reactorCount = intRange(rng, 1, Math.min(4, input.personas.length))
      for (let r = 0; r < reactorCount; r += 1) {
        const reactor = input.personas[(idx + r) % input.personas.length]
        if (!reactor) continue
        reactions.push({
          messageID: msgID,
          channelID: item.channelID,
          emoji,
          userID: reactor.userID,
          createdAt: item.createdAt + (r + 1) * 12_000,
        })
      }
    }
  }

  // Project memory & decisions
  const projectMemory: Array<GeneratedSeedData["projectMemory"][number]> = []
  const decisions: Array<GeneratedSeedData["decisions"][number]> = []
  const lead = resolvePersona("maya")

  for (const spec of STUDIO_PROJECTS) {
    const project = input.projectsBySlug.get(spec.slug)
    if (!project) continue
    for (const doc of spec.memoryDocs) {
      projectMemory.push({
        projectID: project.id,
        path: doc.path,
        content: doc.content,
        updatedBy: lead.userID,
        updatedAt: startMs + 5 * 24 * 60 * 60 * 1000,
      })
    }
    for (const dec of spec.decisions) {
      decisions.push({
        projectID: project.id,
        question: dec.question,
        options: dec.options,
        optionID: dec.answeredOptionID,
        answeredByID: dec.answeredOptionID ? lead.userID : undefined,
        answeredByName: dec.answeredOptionID ? lead.name : undefined,
        createdAt: input.now - 10 * 24 * 60 * 60 * 1000,
      })
    }
  }

  return {
    labelGroups,
    labels,
    issues,
    issueComments,
    messages,
    reactions,
    projectMemory,
    decisions,
  }
}
