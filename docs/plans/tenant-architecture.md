# Tenant Architecture Outline

> Living architecture outline paired with [`docs/topology.html`](../topology.html). Update freely whenever implementation or verification reveals a better design.

## Overview

Build with Friends (BWF) is a multiplayer-by-default workspace for talking, building software together with AI agents, and hosting live apps. This document outlines the system topology for space (tenant) isolation, multiplayer human chat, voice, AI agent collaboration, CLI runner proxying, and agent-only compute sandboxes with live previews.

## Core Terminology

- **Space (Tenant):** The multiplayer organization and security isolation boundary in BWF. Every member, role, chat channel, voice room, AI session, and dev sandbox belongs to a space.
- **Build Channel & OpenCode Workspace (Sandbox):** A channel with its own compute. Upstream OpenCode's remote execution environment abstraction is scoped to a single Build channel inside a space (`wrk_<channel suffix>`) and operated exclusively by the AI agent.

## Stack & Architecture Direction

- **Desktop Client:** Native [Blood](https://github.com/anomalyco/blood) client (`packages/desktop`) using Blood's `ui` package and Seven Years, paired with the local daemon (`packages/daemon`) — multiplayer by default (see [`docs/topology.html`](../topology.html)).
- **Authentication & Identity:** **OpenAuth** (`services/auth`, `auth.bwf.chat`) running on Cloudflare Workers, issuing 6-digit email sign-in codes and statelessly verifiable tokens with refresh.
- **Global Control Plane Database:** **Postgres on PlanetScale**, accessed from Cloudflare Workers through **Cloudflare Hyperdrive** for low-latency edge connection pooling.
- **Social & Sync Plane:** `services/chat` (per-space `TenantSocialDO`) and `services/users` (per-user `UserHubDO`) for channels, presence, threads, voice rosters, and cross-space state.
- **Voice Media Plane:** Self-hosted signaling gateway and edge UDP SFU (`services/voice`) backed by `packages/voice` (wire codecs, effect interfaces, and deterministic simulator), with short-lived HS256 room tokens minted by `services/api` at `/api/voice/token` (`VOICE_URL` + `VOICE_SIGNING_SECRET`).
- **Per-Channel Dev Sandboxes:** **Cloudflare Containers** (`services/app-sandbox`) owned by per-Build-channel Durable Objects, keeping compute, coordination, and preview proxying inside Cloudflare.
- **CLI Runner:** `services/agent-cli-runner` (`AgentCliRunnerDO` + Cloudflare Container + desktop tunnel) for routing `claude`, `codex`, and `agy` CLI agents; see [`docs/agent-cli-runner-proxy.md`](../agent-cli-runner-proxy.md).
- **Domain Isolation:** Separate reserved apex domains for the primary app/auth origins (`app.bwf.chat`, `auth.bwf.chat`) and dev preview origins (`*.bwf.software`), ensuring cookie isolation and first-level wildcard TLS under Universal SSL.
- **Multiplayer Channel + Agent UX:** Multiple users collaborate together in shared channels alongside an OpenCode agent, with human chat and agent collaboration unified in the same channel experience.

## System Topology

See [`docs/topology.html`](../topology.html) for the interactive visual diagram.

```text
                ┌────────────────────────────────────────────┐
                │    Desktop Client (Blood UI + Daemon)      │
                │  • Spaces, projects, channels, threads     │
                │  • Human chat, presence & voice controls   │
                │  • AI chat, bots & live app previews       │
                └──────────┬─────────────────────┬───────────┘
                           │ HTTPS / SSE / WSS   │ Audio / Media
                           ▼                     ▼
┌─────────────────────────────────────────┐  ┌─────────────────────────┐
│       Edge Gateway & Auth Proxy         │  │   Voice Media Plane     │
│  • Authenticates the user (services/auth│  │  (services/voice SFU)   │
│  • Enforces space membership & RBAC     │  │  • Space-and-channel    │
│  • Stamps verified author metadata onto │  │    scoped media rooms   │
│    outgoing AI prompts                  │  └─────────────────────────┘
│  • Mints scoped voice room tokens       │
│  • Routes API, realtime & preview hosts │
└──────────┬──────────────────┬───────────┘
           │                  │
           ▼                  ▼
┌─────────────────────┐  ┌─────────────────────────────────────────────┐
│ Global Control Plane│  │          Per-Space Isolation Silo           │
│ (PlanetScale PG)    │  │                                             │
│ • Users & auth      │  │  ┌──────────────────┐  ┌─────────────────┐  │
│ • Spaces (tenants)  │  │  │ Social / Sync    │  │ OpenCode Durable│  │
│ • Memberships/RBAC  │  │  │ Durable Object   │  │ Object          │  │
│ • Invites, channels │  │  │ • Human chat     │  │ • Space SQLite  │  │
│ • GitHub connections│  │  │ • Presence &     │  │ • AI sessions   │  │
│                     │  │  │   typing         │  │ • Event stream  │  │
│                     │  │  │ • Voice roster   │  │ • CLI runner    │  │
│                     │  │  │ • Links to AI    │  │ • Idle alarm    │  │
│                     │  │  │   sessions       │  │                 │  │
│                     │  │  └──────────────────┘  └────────┬────────┘  │
└─────────────────────┘  └─────────────────────────────────┼───────────┘
                                                           │
                                            Sandbox Provider Contract
                                                           ▼
                              ┌────────────────────────────────────────┐
                              │ Per-Channel Dev Sandboxes (Agent-Only) │
                              │  • Managed solely by the AI agent      │
                              │  • Files, git proxy, builds & preview  │
                              │  • Auto-suspends when idle             │
                              └────────────────────────────────────────┘
```

## Domains & Services

### Global Control Plane

- Backed by **Postgres on PlanetScale** (connected via **Cloudflare Hyperdrive**) with **OpenAuth** (`services/auth`) handling user identity, 6-digit email sign-in codes, and token issuance.
- Owns cross-space identity and governance: users, authentication, spaces (tenants), memberships, roles, invitations, channels, repositories, and GitHub connections.
- Owns profiles: a base name, picture, about and accent per user, and what differs in a space on its membership, with the email used there. The list of a space's members never has an email.
- Serves as the authorization source of truth consulted by `services/api` before admitting any request into a space silo.
- Stores personal per-user credentials separately from space-shared credentials so private tokens never leak across members of a space.

### API Gateway & Auth Proxy (`services/api`)

- Single entry point for all client HTTP, SSE, and WebSocket traffic (`app.bwf.chat`) and preview hosts (`*.bwf.software`).
- Verifies OpenAuth tokens (standard bearer headers plus query tokens for WebSocket handshakes and internal streaming bridges) and enforces space membership and role-based access control (including who may submit prompts, approve tool permissions, or view live previews).
- Propagates authoritative Control Plane channel-to-session bindings into each space's social/sync layer (blocking external calls to internal sync routes).
- Overwrites outgoing AI prompt metadata with verified author identity so multiplayer attribution cannot be spoofed by clients.
- Proxies HTTP and hot-reload WebSocket traffic for in-progress previews under isolated per-Build-channel origins gated by space membership, and proxies GitHub git traffic with short-lived tokens.
- Keeps profile pictures in the R2 bucket `TENANT_BLOBS`, named by the SHA-256 of their bytes, and serves them to signed-in users.
- Holds a space to the repos it chose per linked GitHub account: all of them, or a list. A new link starts with none. Owners and admins choose, and bots, build channels and Linear get nothing else (`GitHub.Access`).
- Reads changes and their checks from Braid (`BRAID_URL`, with `BRAID_KEY` kept on the gateway) for every member of a space, and only for repos that the space chose from its linked GitHub accounts.
- Reads the changes of the chosen repos that no Braid holds straight from GitHub: pull requests, and the commits of the default branch (`packages/core/src/github/changes.ts`).

### Social, User Hub & Sync Engine (`services/chat`, `services/users`)

- Dedicated to multiplayer human interaction: channels, threads, direct messages, online presence, typing indicators, unread state, and the live voice-channel roster.
- Uses hibernatable WebSockets so idle spaces incur minimal cost while keeping chat and presence responsive even when no compute sandbox is awake.
- Supports **multiplayer human-plus-agent channels** by binding a channel to an OpenCode session identifier inside `services/ai`, forwarding authorized member prompts (with verified author identity and relevant channel context) to the agent while keeping human chat storage decoupled from OpenCode's database.

### Per-Space OpenCode Durable Object (`services/ai`)

- Runs the embedded serverless OpenCode runtime (`@opencode/sdk`, `@opencode/server`) with an isolated SQLite database per space.
- Owns all projects, AI sessions, transcripts, event streams, CLI runner routing, and sandbox bindings for that space, completely isolated from every other space.
- Wakes rapidly to serve transcript history and session state without booting any dev sandbox container.
- A Build channel is an AI chat with its own compute. There is no separate "app" record: creating the channel asks this object to create the channel's session inside the channel's sandbox workspace (`wrk_<channel suffix>`), and the channel's preview origin (`<channel>-<space>.bwf.software`) resolves to the same sandbox. A port prefix on the preview host (`<port>-<channel>-<space>.bwf.software`) reaches any port the agent serves.
- Integrates with platform infrastructure through narrow adapters:
  - **Sandbox Provider (`services/app-sandbox`):** Implements creation, connection, idle suspension via Durable Object alarms, and teardown for per-channel dev sandboxes.
  - **CLI Runner Plugin (`services/agent-cli-runner`):** Routes `bwf-cli-claude`, `bwf-cli-codex`, and `bwf-cli-agy` models to the desktop tunnel or an on-demand Cloudflare Container (see [`docs/agent-cli-runner-proxy.md`](../agent-cli-runner-proxy.md)).
  - **Object Storage Blob Adapter:** Persists screenshots, pasted media, and attachments under a space-scoped object storage prefix instead of local disk.

### Voice Media Plane (`services/voice`)

- Keeps real-time multiplayer audio (and future screen sharing) directly between clients and the media server, off the Durable Object and application planes.
- Rooms are namespaced by space and voice channel, with short-lived HS256 participant join tokens minted by `services/api` at `/api/voice/token` (`VOICE_URL` + `VOICE_SIGNING_SECRET`) only after verifying space membership; the social/sync layer keeps the sidebar voice roster synchronized across members.
- `packages/voice` implements the wire codecs (signaling, STUN/ICE, RTP/RTCP, SRTP/DAVE), effect interfaces, and deterministic simulator for `services/voice`.

### Per-Channel Dev Sandboxes (`services/app-sandbox`)

- Each Build channel has its own isolated dev sandbox container owned by a Durable Object. Compute is disposable and has no database row of its own; it is derived from the channel, clones any connected GitHub repo into `/workspace` via the git proxy on first start, snapshots workspace files on idle, and restores them on wake.
- End users do not manage infrastructure directly; the AI agent operates the filesystem, git repository, dependencies, builds, and live dev server.
- Suspends automatically on idle via the OpenCode Durable Object's alarm mechanism so inactive sandboxes consume no compute.

### Desktop Client Layer (`packages/desktop`, `packages/daemon`)

- Built natively in **Blood** (pinned in `workspace.blood`) using Blood's `ui` package and Seven Years — **multiplayer by default** with no single-player local server mode.
- Authenticates directly with `services/auth` (`auth.bwf.chat`) using 6-digit email codes and persists `access_token` / `refresh_token` with automatic `401` refresh.
- Runs background workers against `services/api` (`app.bwf.chat`) for live spaces, projects, channels, and invite links, paired with `packages/daemon` (see [`docs/topology.html`](../topology.html)).

## Key User Flows

### Live Multiplayer Building

- **Joining a space:** Members connect for instant chat, presence, and voice rosters, optionally join a voice room, and read AI session history from `services/ai` without waiting for containers to boot.
- **Iterating with an agent:** A member sends a prompt; `services/api` authenticates the member, stamps verified author metadata, and routes the prompt to `services/ai`, which wakes or connects to the channel's sandbox (`services/app-sandbox`) and routes model calls (including via `services/agent-cli-runner` when configured). The agent edits files and maintains the running dev server.
- **Live shared preview:** All members viewing the channel's preview URL (`*.bwf.software`) receive hot-reload updates through `services/api`'s HTTP and WebSocket proxy as soon as the agent writes changes.
- **Going offline:** Dev sandboxes suspend automatically on idle and restore workspace snapshots on next wake.

## Security & Isolation Principles

- **Hard space boundaries:** Separate SQLite database per space, space-scoped object storage prefixes, space-scoped voice rooms, and edge-enforced role checks on every request.
- **Per-channel compute and origin isolation:** Separate dev sandboxes and distinct preview origins on `*.bwf.software` prevent untrusted generated code from accessing BWF authentication cookies or other apps' state.
- **Minimal upstream fork surface:** Upstream `@opencode/*` packages remain cleanly consumed dependencies; BWF multiplayer capabilities, authentication, RBAC, social chat, voice, CLI proxying, and live previews live around them.

## Cloudflare Operational Guardrails

- **SQLite-Backed Durable Objects & Startup Initialization**
  - Use SQLite storage for all Durable Object namespaces (synchronous SQL, transactions, and point-in-time recovery).
  - Run schema migrations inside concurrency-blocking initialization in the Durable Object constructor using an explicit migration table rather than unsupported SQLite user-version pragmas.
- **No Shutdown Hooks — Persist Incrementally**
  - Durable Objects do not guarantee shutdown hooks on eviction, crash, or deferred deploys; in-memory state is ephemeral. Persist critical state to SQLite before risky operations and keep per-connection WebSocket metadata (user identity, role, voice channel state) in serialized WebSocket attachments so it survives hibernation.
- **Single Alarm Owner per Durable Object**
  - Each Durable Object has only one alarm slot, and setting a new alarm overwrites any existing one. On `TenantOpenCodeDO`, leave alarm ownership exclusively to OpenCode's idle-suspension scheduler. On social/sync Durable Objects, route scheduled work through a single SQLite-backed scheduler and make alarm handlers idempotent (at-least-once delivery).
- **Hibernation Hygiene & Message Batching**
  - Keep social/sync Durable Objects on the Hibernation WebSocket API with no background timers or outbound WebSockets so idle spaces hibernate cleanly while protocol pings keep clients connected.
  - Batch high-frequency bursty updates (such as typing indicators and presence changes) into combined WebSocket frames.
  - Because OpenCode SSE streams keep `TenantOpenCodeDO` awake while members actively view AI sessions, keep human chat and presence isolated from `TenantOpenCodeDO`.
- **Preview Domain, Wildcard TLS & Lowercase Identifiers**
  - Host dev previews on `*.bwf.software`, separate from `app.bwf.chat` / `auth.bwf.chat`, for cookie/origin isolation and first-level wildcard Universal SSL coverage.
  - Always normalize sandbox and channel identifiers to lowercase before creating Durable Objects or preview hostnames (DNS hostnames are lowercase while Durable Object names are case-sensitive).
- **Sandbox Preview WebSocket Bridging & Host Headers**
  - Explicitly bridge both ends of hot-reload WebSockets inside the Durable Object so active preview connections keep the container awake.
  - Ensure agent-generated dev server configs permit the preview domain's `Host` header.
- **Voice Room Isolation & Roster Sync**
  - Keep voice/SFU signing credentials strictly on `services/api`, mint short-lived tokens scoped to a specific space-and-channel room only after membership verification, and drive live sidebar occupancy through the social/sync plane.

## Module Map

### Workspace Dependency Direction

```text
  packages/schema (@bwf/schema — pure types, IDs, events, errors)
       ▲                    ▲
       │                    │
  packages/protocol    packages/core (@bwf/core — domain logic, Effect services, adapters)
  (@bwf/protocol)           ▲
       ▲                    │
       │               packages/db (@bwf/db — Drizzle/Postgres, gateway routing)
       │                    ▲
       ├──────────┐         │
       │          │         │
  packages/client └────► services/* (Cloudflare Workers & Durable Objects)
  (@bwf/client)          ▲
                         │ (consumes upstream @opencode/* packages)
                  Upstream OpenCode Packages
```

### Shared Packages (`packages/*`)

- **`packages/schema` (`@bwf/schema`):** Branded identifiers, schemas, events, and typed errors for users, spaces (tenants), memberships, roles, invitations, projects, channels, GitHub connections, hub state, and voice.
- **`packages/protocol` (`@bwf/protocol`):** Declarative HTTP API groups, internal RPC contracts, middleware contracts, and wire schemas; depends only on `@bwf/schema`.
- **`packages/core` (`@bwf/core`):** Postgres/Drizzle/OpenAuth-free domain logic, social/voice/invite engines, and OpenCode platform adapters; depends on `@bwf/schema` and never on `services/*`.
- **`packages/db` (`@bwf/db`):** Control Plane Drizzle/Postgres schema, migrations, and gateway auth/routing/RBAC policy; imported only by DB-backed services (`api`, `auth`, `chat`).
- **`packages/client` (`@bwf/client`):** Typed HTTP/WebSocket client; depends only on `@bwf/schema` and `@bwf/protocol`.
- **`packages/terces` (`terces`):** Standalone zero-workspace-dependency secret vault, proxy, and CLI.
- **`packages/desktop` & `packages/daemon` (Blood):** Native multiplayer-by-default desktop client and local sync/attention daemon (see [`packages/desktop/README.md`](../../packages/desktop/README.md) and [`packages/desktop/AGENTS.md`](../../packages/desktop/AGENTS.md)).
- **`packages/voice` (Blood):** Pure least-privilege (`caps: []`) Blood voice wire codecs, effect interfaces, and deterministic simulator (see [`packages/voice/README.md`](../../packages/voice/README.md)).

### Deployable Cloud Services (`services/*`)

- **`services/api` (`@bwf/api`):** Public ingress (`app.bwf.chat`, `*.bwf.software`), OpenAuth token verification, RBAC, prompt author stamping, GitHub/git proxy, voice token minting, and Durable Object / preview routing.
- **`services/auth` (`@bwf/auth`):** OpenAuth Cloudflare Worker (`auth.bwf.chat`) issuing 6-digit email codes and tokens.
- **`services/ai` (`@bwf/ai`):** Per-space OpenCode Durable Object host (`TenantOpenCodeDO`) wrapping upstream `@opencode/sdk` / `@opencode/server` with sandbox, blob, and CLI runner plugins.
- **`services/chat` (`@bwf/chat`):** Per-space hibernatable WebSocket hub (`TenantSocialDO`) for channels, presence, typing, issues, and voice rosters.
- **`services/users` (`@bwf/users`):** Per-user Durable Object (`UserHubDO`) for cross-space user state and live updates.
- **`services/app-sandbox` (`@bwf/app-sandbox`):** Per-build-channel Durable Object (`AppSandboxDO`) and Cloudflare Container for agent command execution, repo cloning, snapshots, and preview serving.
- **`services/agent-cli-runner` (`@bwf/agent-cli-runner`):** On-demand CLI runner Durable Object (`AgentCliRunnerDO`), Cloudflare Container daemon, and desktop tunnel (see [`docs/agent-cli-runner-proxy.md`](../agent-cli-runner-proxy.md)).
