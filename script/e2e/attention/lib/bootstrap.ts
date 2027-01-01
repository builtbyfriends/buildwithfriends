import { AsyncLocalStorage } from "node:async_hooks"
import path from "node:path"
import { OpenAuth } from "../../../../packages/db/src/auth/openauth.ts"
import { Braid } from "../../../../packages/core/src/changes/braid.ts"
import { MemoryControlPlaneStore } from "../../../../packages/db/src/control-plane/memory.ts"
import { ControlPlane } from "../../../../packages/db/src/control-plane/service.ts"
import { GitHubApp } from "../../../../packages/core/src/github/app.ts"
import { BwfError } from "../../../../packages/schema/src/error.ts"
import type { Tenant } from "../../../../packages/schema/src/tenant.ts"
import { User } from "../../../../packages/schema/src/user.ts"
import { Effect, Exit, Layer, Schema, Scope } from "../../../../services/api/node_modules/effect/dist/index.js"
import { makeGateway } from "../../../../services/api/src/gateway.ts"
import { sendInitialSnapshot } from "../../../../services/chat/src/protocol.ts"
import type { SocialSocket } from "../../../../services/chat/src/protocol.ts"
import { greet } from "../../../../services/users/src/protocol.ts"
import type { HubSocket } from "../../../../services/users/src/protocol.ts"
import { createLocalDORegistry, ensureWebSocketPairGlobals } from "../../../lib/local-do.ts"
import type { LoopbackProviders } from "../providers/index.ts"
import type { RunConfig } from "./types.ts"

const __dirname = import.meta.dirname
const REPO_ROOT = path.resolve(__dirname, "../../../..")

const decodeUserID = Schema.decodeSync(User.ID)

export const E2E_USER_ALICE = decodeUserID("usr_alice")
export const E2E_USER_BOB = decodeUserID("usr_bob")
export const E2E_USER_VIEWER = decodeUserID("usr_viewer")

type SocialHostProvider = {
  hostFor: (id: Tenant.ID) => Parameters<typeof sendInitialSnapshot>[0]
}

function hasHostFor(instance: unknown): instance is SocialHostProvider {
  return (
    typeof instance === "object" && instance !== null && "hostFor" in instance && typeof instance.hostFor === "function"
  )
}

function parseTenantRole(raw: string | null): Tenant.Role {
  if (raw === "owner" || raw === "admin" || raw === "member" || raw === "viewer") return raw
  return "member"
}

function parseStringField(text: string, field: string, label: string): string {
  const raw: unknown = text ? JSON.parse(text) : {}
  if (typeof raw !== "object" || raw === null || !(field in raw)) {
    throw new Error(`Bootstrap ${label} response missing ${field}`)
  }
  const value =
    field === "id"
      ? "id" in raw
        ? raw.id
        : undefined
      : field === "token"
        ? "token" in raw
          ? raw.token
          : undefined
        : undefined
  if (typeof value !== "string") {
    throw new Error(`Bootstrap ${label} response field ${field} is not a string`)
  }
  return value
}

interface WsUpgradeState {
  readonly origReq: Request
  readonly server: Bun.Server<WsSocketData>
  upgraded: boolean
}

type WsSocketData =
  | {
      readonly kind: "hub"
      readonly userID: User.ID
      attachment?: unknown
      adapter?: HubSocket
    }
  | {
      readonly kind: "social"
      readonly tenantID: Tenant.ID
      readonly userID: User.ID
      readonly role: Tenant.Role
      readonly name: string
      attachment?: unknown
      adapter?: SocialSocket
    }

function findFreePort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("ok")
    },
  })
  const port = probe.port ?? 0
  void probe.stop(true)
  return port
}

export interface IntegratedStackHandle {
  readonly config: Partial<RunConfig>
  readonly stop: () => Promise<void>
}

export async function startIntegratedStack(
  providers: LoopbackProviders,
  tempDir: string,
): Promise<IntegratedStackHandle> {
  ensureWebSocketPairGlobals()

  const tokenAlice = process.env.BWF_E2E_TOKEN_ALICE || "bwf_e2e_token_alice"
  const tokenBob = process.env.BWF_E2E_TOKEN_BOB || "bwf_e2e_token_bob"
  const tokenViewer = process.env.BWF_E2E_TOKEN_VIEWER || "bwf_e2e_token_viewer"

  const subjectsByToken = new Map<string, OpenAuth.VerifiedSubject>([
    [tokenAlice, { userID: E2E_USER_ALICE, email: "alice@bwf.local", name: "Alice" }],
    [tokenBob, { userID: E2E_USER_BOB, email: "bob@bwf.local", name: "Bob" }],
    [tokenViewer, { userID: E2E_USER_VIEWER, email: "viewer@bwf.local", name: "Viewer" }],
  ])

  const envVars = providers.env()
  const doRegistry = createLocalDORegistry(tempDir, envVars)
  const getOrCreateHub = doRegistry.getOrCreateHub
  const getOrCreateSocial = doRegistry.getOrCreateSocial
  const wsContext = new AsyncLocalStorage<WsUpgradeState>()

  const openAuthLayer = Layer.succeed(OpenAuth.Service, {
    verifyToken: (token: string) => {
      const subject = subjectsByToken.get(token)
      if (!subject) {
        return Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid access token." }))
      }
      return Effect.succeed(subject)
    },
  })

  const storeLayer = MemoryControlPlaneStore.layer()
  const controlLayer = ControlPlane.layer({ previewDomain: "bwf-preview.local" }).pipe(Layer.provide(storeLayer))
  const fullLayer = Layer.mergeAll(
    storeLayer,
    controlLayer,
    openAuthLayer,
    GitHubApp.unconfiguredLayer,
    Braid.unconfiguredLayer,
  )

  const scope = Scope.makeUnsafe()
  const gateway = await Effect.runPromise(
    makeGateway({
      domains: {
        appDomain: "127.0.0.1",
        previewDomain: "bwf-preview.local",
      },
      targets: {
        forwardOpenCode: async (_tenantID, req) => {
          const memberChange = req.headers.get("x-bwf-member-change")
          return new Response(JSON.stringify({ ok: true, sessionID: "ses_e2e_coord", id: "ses_e2e_coord" }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              ...(memberChange ? { "x-bwf-member-change": memberChange } : null),
            },
          })
        },
        forwardPreview: async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        forwardSandbox: async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        forwardUserHub: async (userID, request) => {
          if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const wsState = wsContext.getStore()
            if (wsState) {
              const ok = wsState.server.upgrade(wsState.origReq, {
                data: { kind: "hub", userID },
              })
              if (ok) {
                wsState.upgraded = true
                return new Response(null, { status: 200 })
              }
            }
            return new Response("WebSocket upgrade failed", { status: 400 })
          }
          return getOrCreateHub(userID).instance.fetch(request)
        },
        forwardSocial: async (tenantID, request) => {
          if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const wsState = wsContext.getStore()
            if (wsState) {
              const userIDHeader = request.headers.get("x-bwf-user-id")
              const roleHeader = parseTenantRole(request.headers.get("x-bwf-tenant-role"))
              const rawName = request.headers.get("x-bwf-user-name") ?? "Member"
              let name: string
              try {
                name = decodeURIComponent(rawName)
              } catch {
                name = rawName
              }
              const ok = wsState.server.upgrade(wsState.origReq, {
                data: {
                  kind: "social",
                  tenantID,
                  userID: userIDHeader ? decodeUserID(userIDHeader) : E2E_USER_ALICE,
                  role: roleHeader,
                  name,
                },
              })
              if (ok) {
                wsState.upgraded = true
                return new Response(null, { status: 200 })
              }
            }
            return new Response("WebSocket upgrade failed", { status: 400 })
          }
          return getOrCreateSocial(tenantID).instance.fetch(request)
        },
      },
      triage: {
        baseURL: envVars.TRIAGE_API_BASE_URL,
        apiKey: envVars.TRIAGE_API_KEY,
        model: envVars.TRIAGE_MODEL,
      },
      stt: {
        baseURL: envVars.STT_API_BASE_URL,
        apiKey: envVars.STT_API_KEY,
        model: envVars.STT_MODEL,
      },
    }).pipe(Effect.provide(fullLayer), Effect.provideService(Scope.Scope, scope)),
  )

  const server = Bun.serve<WsSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const wsState: WsUpgradeState = { origReq: req, server: srv, upgraded: false }
        const res = await wsContext.run(wsState, () => gateway(req))
        if (wsState.upgraded) return undefined
        return res
      }
      return gateway(req)
    },
    websocket: {
      open(ws) {
        const data = ws.data
        if (data.kind === "hub") {
          const managed = getOrCreateHub(data.userID)
          const adapter: HubSocket = {
            send(message: string) {
              ws.send(message)
            },
            serializeAttachment(value: unknown) {
              data.attachment = value
            },
            deserializeAttachment() {
              return data.attachment
            },
          }
          data.adapter = adapter
          managed.sockets.add(adapter)
          greet(managed.instance.host, adapter)
          return
        }

        const managed = getOrCreateSocial(data.tenantID)
        const adapter: SocialSocket = {
          send(message: string) {
            ws.send(message)
          },
          close(code?: number, reason?: string) {
            ws.close(code, reason)
          },
          serializeAttachment(value: unknown) {
            data.attachment = value
          },
          deserializeAttachment() {
            return data.attachment
          },
        }
        data.adapter = adapter
        adapter.serializeAttachment({
          tenantID: data.tenantID,
          userID: data.userID,
          name: data.name,
          role: data.role,
        })
        managed.sockets.add(adapter)
        const unknownInstance: unknown = managed.instance
        if (hasHostFor(unknownInstance)) {
          sendInitialSnapshot(unknownInstance.hostFor(data.tenantID), adapter)
        }
      },
      message(ws, message) {
        const data = ws.data
        const text = typeof message === "string" ? message : new TextDecoder().decode(message)
        if (data.kind === "hub" && data.adapter) {
          const managed = getOrCreateHub(data.userID)
          managed.instance.webSocketMessage(data.adapter, text)
          return
        }
        if (data.kind === "social" && data.adapter) {
          const managed = getOrCreateSocial(data.tenantID)
          void managed.instance.webSocketMessage(data.adapter, text)
        }
      },
      close(ws) {
        const data = ws.data
        if (data.kind === "hub" && data.adapter) {
          getOrCreateHub(data.userID).sockets.delete(data.adapter)
          return
        }
        if (data.kind === "social" && data.adapter) {
          const managed = getOrCreateSocial(data.tenantID)
          managed.sockets.delete(data.adapter)
          void managed.instance.webSocketClose(data.adapter, 1000)
        }
      },
    },
  })

  const gatewayPort = server.port ?? 0
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`

  // Provision Alice, Bob, Viewer, spaces, memberships, project, and user-scoped agent token
  const apiRequest = async (token: string, method: string, reqPath: string, body?: unknown): Promise<string> => {
    const res = await fetch(`${gatewayUrl}${reqPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : null),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Bootstrap ${method} ${reqPath} failed (${res.status}): ${text.slice(0, 300)}`)
    }
    return text
  }

  // Register user profiles in ControlPlane
  await apiRequest(tokenAlice, "GET", "/api/tenants")
  await apiRequest(tokenBob, "GET", "/api/tenants")
  await apiRequest(tokenViewer, "GET", "/api/tenants")

  // Create Space A & Space B as Alice
  const spaceA = parseStringField(
    await apiRequest(tokenAlice, "POST", "/api/tenants", { name: "Space A", slug: "space-a" }),
    "id",
    "POST /api/tenants (Space A)",
  )
  const spaceB = parseStringField(
    await apiRequest(tokenAlice, "POST", "/api/tenants", { name: "Space B", slug: "space-b" }),
    "id",
    "POST /api/tenants (Space B)",
  )

  // Invite Bob (member) & Viewer (viewer) to Space A, and Bob (member) to Space B
  const invBobA = parseStringField(
    await apiRequest(tokenAlice, "POST", `/api/tenants/${spaceA}/invites`, { email: "bob@bwf.local", role: "member" }),
    "id",
    "POST /invites (Bob A)",
  )
  await apiRequest(tokenBob, "POST", `/api/invites/${invBobA}/accept`, {})

  const invViewerA = parseStringField(
    await apiRequest(tokenAlice, "POST", `/api/tenants/${spaceA}/invites`, {
      email: "viewer@bwf.local",
      role: "viewer",
    }),
    "id",
    "POST /invites (Viewer A)",
  )
  await apiRequest(tokenViewer, "POST", `/api/invites/${invViewerA}/accept`, {})

  const invBobB = parseStringField(
    await apiRequest(tokenAlice, "POST", `/api/tenants/${spaceB}/invites`, { email: "bob@bwf.local", role: "member" }),
    "id",
    "POST /invites (Bob B)",
  )
  await apiRequest(tokenBob, "POST", `/api/invites/${invBobB}/accept`, {})

  const projectA = parseStringField(
    await apiRequest(tokenAlice, "POST", `/api/tenants/${spaceA}/projects`, {
      name: "E2E Project A",
      slug: "e2e-project-a",
    }),
    "id",
    "POST /projects (A)",
  )
  const projectB = parseStringField(
    await apiRequest(tokenAlice, "POST", `/api/tenants/${spaceB}/projects`, {
      name: "E2E Project B",
      slug: "e2e-project-b",
    }),
    "id",
    "POST /projects (B)",
  )

  // Sync Alice, Bob, Viewer into TenantSocialDO social_member table
  await apiRequest(tokenAlice, "GET", `/t/${spaceA}/social/projects/${projectA}/cards`)
  await apiRequest(tokenBob, "GET", `/t/${spaceA}/social/projects/${projectA}/cards`)
  await apiRequest(tokenViewer, "GET", `/t/${spaceA}/social/projects/${projectA}/cards`)
  await apiRequest(tokenAlice, "GET", `/t/${spaceB}/social/projects/${projectB}/cards`)
  await apiRequest(tokenBob, "GET", `/t/${spaceB}/social/projects/${projectB}/cards`)

  // Mint user-scoped (tenant_id: null) external agent token owned by Alice
  const agentToken = parseStringField(
    await apiRequest(tokenAlice, "POST", "/api/mcp/tokens", { name: "e2e-agent" }),
    "token",
    "POST /api/mcp/tokens",
  )

  // Spawn real compiled packages/daemon/bwf-daemon
  const daemonBin = path.join(REPO_ROOT, "packages/daemon/bwf-daemon")
  const desktopBin = path.join(REPO_ROOT, "packages/desktop/app")
  const daemonPort = findFreePort()
  const daemonUrl = `http://127.0.0.1:${daemonPort}`
  const daemonDbPath = path.join(tempDir, "alice-daemon.sqlite")
  const memoryGateSock = path.join(tempDir, "bwf-memory-gate.sock")

  const daemonProc = Bun.spawn([daemonBin], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BWF_SERVER_URL: gatewayUrl,
      BWF_DAEMON_PORT: String(daemonPort),
      BWF_DAEMON_DB: daemonDbPath,
      BWF_ACCOUNT_ID: E2E_USER_ALICE,
      BWF_ACCESS_TOKEN: tokenAlice,
      BWF_MEMORY_GATE_SOCK: memoryGateSock,
    },
    stdout: "ignore",
    stderr: "pipe",
  })

  // Wait for daemon /health -> 200
  const healthDeadline = Date.now() + 10_000
  let healthy = false
  while (Date.now() < healthDeadline) {
    try {
      const res = await fetch(`${daemonUrl}/health`)
      if (res.ok) {
        healthy = true
        break
      }
    } catch {
      // Daemon still booting
    }
    await Bun.sleep(50)
  }
  if (!healthy) {
    daemonProc.kill("SIGKILL")
    await daemonProc.exited
    await server.stop(true)
    throw new Error(`bwf-daemon failed to become healthy at ${daemonUrl}/health`)
  }

  const catchupRes = await fetch(`${daemonUrl}/sync/catchup`, { method: "POST" })
  if (!catchupRes.ok) {
    const errText = await catchupRes.text()
    daemonProc.kill("SIGKILL")
    await daemonProc.exited
    await server.stop(true)
    throw new Error(`bwf-daemon initial /sync/catchup failed (${catchupRes.status}): ${errText}`)
  }

  const stop = async (): Promise<void> => {
    try {
      daemonProc.kill("SIGTERM")
      const exitPromise = daemonProc.exited
      const timeout = Bun.sleep(3_000).then(() => "timeout")
      const winner = await Promise.race([exitPromise, timeout])
      if (winner === "timeout") {
        daemonProc.kill("SIGKILL")
        await daemonProc.exited
      }
    } catch {
      // Already exited
    }
    try {
      await server.stop(true)
    } catch {
      // Ignore stop error
    }
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    } catch {
      // Ignore scope close error
    }
    try {
      doRegistry.closeAll()
    } catch {
      // Ignore close error
    }
  }

  return {
    config: {
      gatewayUrl,
      daemonUrl,
      authUrl: gatewayUrl,
      memoryGateSock,
      desktopBin,
      tokenAlice,
      tokenBob,
      tokenViewer,
      agentToken,
      userIdAlice: E2E_USER_ALICE,
      userIdBob: E2E_USER_BOB,
      spaceA,
      spaceB,
      projectA,
    },
    stop,
  }
}
