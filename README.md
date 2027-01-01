<p align="center">
  <picture>
    <source srcset=".github/assets/bwf-logo-dark.png" media="(prefers-color-scheme: dark)" />
    <source srcset=".github/assets/bwf-logo-light.png" media="(prefers-color-scheme: light)" />
    <img src=".github/assets/bwf-logo-light.png" alt="Build with Friends" width="640" />
  </picture>
</p>

<p align="center">
  Multiplayer workspace for talking, building software together with AI agents, and hosting live apps.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/desktop-Blood%200.0.28-242424?style=flat-square&labelColor=161616" alt="Desktop: Blood 0.0.28" height="20" />
  <img src="https://img.shields.io/badge/backend-Cloudflare%20Workers-242424?style=flat-square&labelColor=161616" alt="Backend: Cloudflare Workers" height="20" />
  <img src="https://img.shields.io/badge/mode-Multiplayer%20by%20default-242424?style=flat-square&labelColor=161616" alt="Mode: Multiplayer by default" height="20" />
</p>

> _"Have an idea with friends, build it with agents, and give people a working app that stays online after everyone closes their laptops."_

---

### Desktop App (Blood)

The desktop client lives in [`packages/desktop`](./packages/desktop) and is written natively in [Blood](https://github.com/anomalyco/blood) (`v0.0.28`) using Blood's `ui` package and [Seven Years](./packages/seven).

Always run Blood commands with `packages/desktop` as the working directory (the app reads its fonts from `../seven/fonts`), or use the root helper script:

```bash
# Build and launch from packages/desktop
cd packages/desktop
blood toolchain default 0.0.28
blood build desktop.main -o app
./app

# Or from the repository root
bun run dev:desktop
```

See [`packages/desktop/README.md`](./packages/desktop/README.md) and [`packages/desktop/AGENTS.md`](./packages/desktop/AGENTS.md) for headless PNG rendering, local backend overrides (`BWF_AUTH_URL`, `BWF_GATEWAY_URL`), fonts, and Linux build steps.

### Architecture

Build with Friends is **multiplayer by default**. Every space (tenant) has shared channels, voice rooms, an isolated OpenCode Durable Object (`services/ai`), on-demand CLI runners (`services/agent-cli-runner`), and per-build-channel dev sandbox containers (`services/app-sandbox`) served behind `services/api`.

See [`docs/topology.html`](./docs/topology.html) for the full system diagram.

| Area                    | Path                                                                                   | Purpose                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Desktop client**      | [`packages/desktop`](./packages/desktop)                                               | Native Blood (`v0.0.28`) desktop app using Seven Years                                                         |
| **Design system**       | [`packages/seven`](./packages/seven)                                                   | Seven Years components, fonts, gallery and phone example in Blood                                              |
| **Voice stack**         | [`packages/voice`](./packages/voice)                                                   | Shared Blood voice wire codecs, effect interfaces, and deterministic simulator                                 |
| **CLI, daemon & Braid** | `packages/{cli,daemon,braid,braid-mcp}`                                                | `bwf` CLI (with `bwf plugin` registry + built-in `braid`), local sync daemon, Braid core, and Braid MCP plugin |
| **Shared TS packages**  | `packages/{schema,protocol,core,db,client,i18n}`                                       | `@bwf/*` schemas, HTTP contracts, stateless engines, Postgres/OpenAuth layer, client, and i18n                 |
| **Cloudflare services** | `services/{api,auth,chat,ai,users,app-sandbox,agent-cli-runner,braid-gate,qa-mailbox}` | Edge gateway, email sign-in, tenant DOs, sandboxes, CLI runner, Braid merge gate, and QA mailbox               |
| **Native services**     | `services/{voice,braid-hub}`                                                           | Fly.io Blood voice signaling/SFU gateway and Braid Hub dashboard/API                                           |

### Development

Requires Bun (see `packageManager` in [`package.json`](./package.json)) and Blood `v0.0.28`.

```bash
# Install TypeScript workspace dependencies
bun install

# TypeScript lint and typecheck
bun run check

# Run a Cloudflare Worker service locally (for example, edge-gateway)
cd services/api && bun run dev
```

Linting, typechecking, and unit tests are compile hygiene only. For desktop UI changes, verify by building and driving `./app` end-to-end against the real backend with screenshots and recordings (see [`docs/agent-process.md`](./docs/agent-process.md)).

### Documentation

- [`packages/cli/README.md`](./packages/cli/README.md) — `bwf` CLI, built-in `braid` commands, and CLI plugin registration (`bwf plugin`)
- [`docs/braid.md`](./docs/braid.md) — Braid landing workflow, standalone usage, and MCP/CLI plugins
- [`docs/topology.html`](./docs/topology.html) — end-to-end system topology diagram
- [`docs/plans/tenant-architecture.md`](./docs/plans/tenant-architecture.md) — living tenant and service architecture outline
- [`docs/agent-cli-runner-proxy.md`](./docs/agent-cli-runner-proxy.md) — CLI runner wire contract
- [`docs/agent-process.md`](./docs/agent-process.md) — subagent execution and real-verification workflow
- [`packages/desktop/README.md`](./packages/desktop/README.md) & [`packages/desktop/AGENTS.md`](./packages/desktop/AGENTS.md) — Blood desktop setup, layout, and guardrails
- [`packages/seven/README.md`](./packages/seven/README.md) — Seven Years components, and how to look at them
- [`docs/reference.md`](./docs/reference.md) — album of inspiration and reference pictures, and how to add one
- [`packages/voice/README.md`](./packages/voice/README.md) — Blood voice protocol and simulator library

### Contributing & Security

- Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md) before merging a change.
- Report vulnerabilities privately following [`SECURITY.md`](./SECURITY.md).

### Built with OpenCode & Blood

Build with Friends is an independent project by Built by Friends, not affiliated with Anomaly. Backend agent sessions consume upstream `@opencode/*` packages (`@opencode/sdk`, `@opencode/schema`, `@opencode/plugin`, `@opencode/util`, `@opencode/server`) and the desktop and voice clients are built in [Blood](https://github.com/anomalyco/blood).
