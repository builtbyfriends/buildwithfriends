# Security

## IMPORTANT

We do not accept AI-generated security reports. Automated or AI-written vulnerability submissions will be closed without review.

## Threat Model

### Overview

Build with Friends (BWF) is a multiplayer workspace consisting of a native [Blood](https://github.com/anomalyco/blood) desktop client (`packages/desktop`) and Cloudflare Workers backend services (`services/*`). It provides shared spaces, channels, voice rooms, AI agent sessions, and per-build-channel dev sandboxes.

### Tenant & Preview Isolation

- Every space (tenant) is isolated into its own Durable Objects (`services/ai`, `services/chat`) with edge-enforced authentication and role-based access control (`services/api`, `services/auth`).
- Per-build-channel dev sandboxes (`services/app-sandbox`) serve live previews on a separate apex domain (`*.bwf.software`) isolated from primary app and auth origins (`app.bwf.chat`, `auth.bwf.chat`).

### Agent Execution

- In-cloud AI agents execute commands and edit files inside per-build-channel Cloudflare Containers (`services/app-sandbox`), isolated per channel and suspended when idle.

### Out of Scope

| Category                                         | Rationale                                                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Authorized member actions within RBAC**        | Space members exercising permissions granted by their role (e.g., prompting agents in a build channel) is expected behavior                                                                 |
| **LLM provider data handling**                   | Data sent to configured model providers is governed by those providers' policies                                                                                                            |
| **External MCP servers & GitHub repos**          | Third-party MCP servers and connected repositories are outside our trust boundary                                                                                                           |
| **Upstream Blood compiler / TLS pre-alpha gaps** | Blood is pre-alpha; report compiler, ownership-checker, or Blood `pkg/tls` vulnerabilities upstream to [`anomalyco/blood`](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md) |

---

# Reporting Security Issues

We appreciate responsible disclosure of security findings.

To report a security issue, please open a private GitHub Security Advisory at [Report a Vulnerability](https://github.com/builtbyfriends/buildwithfriends/security/advisories/new) rather than filing a public issue. Include clear reproduction steps, affected component(s), and impact so maintainers can triage and respond promptly.
