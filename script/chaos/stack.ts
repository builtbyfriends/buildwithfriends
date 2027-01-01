import { AsyncLocalStorage } from "node:async_hooks"
import { mkdir } from "node:fs/promises"
import { OpenAuth } from "../../packages/db/src/auth/openauth.ts"
import { Braid } from "../../packages/core/src/changes/braid.ts"
import { MemoryControlPlaneStore } from "../../packages/db/src/control-plane/memory.ts"
import { ControlPlane } from "../../packages/db/src/control-plane/service.ts"
import { GitHubApp } from "../../packages/core/src/github/app.ts"
import { BwfError } from "../../packages/schema/src/error.ts"
import { Tenant } from "../../packages/schema/src/tenant.ts"
import { User } from "../../packages/schema/src/user.ts"
import { Effect, Exit, Layer, Schema, Scope } from "../../services/api/node_modules/effect/dist/index.js"
import { makeGateway } from "../../services/api/src/gateway.ts"
import { sendInitialSnapshot } from "../../services/chat/src/protocol.ts"
import type { SocialSocket } from "../../services/chat/src/protocol.ts"
import { greet } from "../../services/users/src/protocol.ts"
import type { HubSocket } from "../../services/users/src/protocol.ts"
import { createLocalDORegistry, ensureWebSocketPairGlobals } from "../lib/local-do.ts"

const decodeUserID = Schema.decodeSync(User.ID)

export interface ChaosActor {
  readonly userID: User.ID
  readonly email: string
  readonly name: string
  readonly token: string
}

export interface ChaosStackHandle {
  readonly gatewayUrl: string
  readonly authUrl: string
  readonly tenantID: Tenant.ID
  readonly tenantName: string
  readonly channelIDs: ReadonlyArray<string>
  readonly projectIDs: ReadonlyArray<string>
  readonly owner: ChaosActor
  readonly viewer: ChaosActor
  readonly outsider: ChaosActor
  readonly bots: ReadonlyArray<ChaosActor>
  readonly desktopActor: ChaosActor
  readonly stop: () => Promise<void>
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

function makeJwtToken(userID: string, name: string, email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ properties: { userID, name, email } })).toString("base64url")
  return `${header}.${payload}.chaos`
}

function makeActor(id: string, name: string, email: string): ChaosActor {
  return {
    userID: decodeUserID(id),
    name,
    email,
    token: makeJwtToken(id, name, email),
  }
}

function parseTenantRole(raw: string | null): Tenant.Role {
  if (raw === "owner" || raw === "admin" || raw === "member" || raw === "viewer") return raw
  return "member"
}

type SocialHostProvider = {
  hostFor: (id: Tenant.ID) => Parameters<typeof sendInitialSnapshot>[0]
}

function hasHostFor(instance: unknown): instance is SocialHostProvider {
  return (
    typeof instance === "object" && instance !== null && "hostFor" in instance && typeof instance.hostFor === "function"
  )
}

function parseId(text: string, label: string): string {
  const raw: unknown = text ? JSON.parse(text) : {}
  if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string") {
    throw new Error(`Chaos stack bootstrap ${label} response missing string id`)
  }
  return raw.id
}

function parseIdList(text: string): Array<string> {
  const raw: unknown = text ? JSON.parse(text) : []
  if (!Array.isArray(raw)) return []
  const ids: Array<string> = []
  for (const item of raw as readonly unknown[]) {
    if (typeof item === "object" && item !== null && "id" in item && typeof item.id === "string") {
      ids.push(item.id)
    }
  }
  return ids
}

/**
 * Starts the real BWF gateway + TenantSocialDO + UserHubDO in-process with N chaos actors,
 * a shared multiplayer space, and a local OAuth/email-code server compatible with `packages/desktop/src/bwf.blood`.
 */
export async function startChaosStack(botCount: number, tempDir: string): Promise<ChaosStackHandle> {
  ensureWebSocketPairGlobals()
  await mkdir(tempDir, { recursive: true })

  const owner = makeActor("usr_chaosowner", "Chaos Owner", "owner@chaos.example")
  const viewer = makeActor("usr_chaosviewer", "Chaos Viewer", "viewer@chaos.example")
  const outsider = makeActor("usr_chaosoutsider", "Chaos Outsider", "outsider@chaos.example")
  const desktopActor = makeActor("usr_chaosdesktop", "Chaos Desktop", "desktop@chaos.example")
  const bots = Array.from({ length: Math.max(1, botCount) }, (_, idx) =>
    makeActor(`usr_chaosbot${idx}`, `ChaosBot ${idx}`, `bot${idx}@chaos.example`),
  )

  const allActors: ReadonlyArray<ChaosActor> = [owner, viewer, outsider, desktopActor, ...bots]
  const actorsByEmail = new Map<string, ChaosActor>(allActors.map((a) => [a.email.toLowerCase(), a]))
  const subjectsByToken = new Map<string, OpenAuth.VerifiedSubject>(
    allActors.map((actor) => [actor.token, { userID: actor.userID, email: actor.email, name: actor.name }]),
  )

  // Local auth server implementing the exact 4-step flow in packages/desktop/src/bwf.blood
  const pendingAuthByCookie = new Map<string, { state: string; email: string }>()
  const authCodeToActor = new Map<string, ChaosActor>()
  let authSessionSeq = 1
  const authServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const cookieHeader = req.headers.get("cookie") ?? ""
      const sidMatch = cookieHeader.match(/chaos_sid=([^;]+)/u)
      const sid = sidMatch?.[1] ?? ""

      if (url.pathname === "/authorize") {
        const state = url.searchParams.get("state") ?? ""
        const newSid = `s_${authSessionSeq++}`
        pendingAuthByCookie.set(newSid, { state, email: desktopActor.email })
        return new Response(null, {
          status: 302,
          headers: {
            location: "/email/code",
            "set-cookie": `chaos_sid=${newSid}; Path=/`,
          },
        })
      }

      if (url.pathname === "/email/code" && req.method === "POST") {
        const bodyText = await req.text()
        const emailMatch = bodyText.match(/"email"\s*:\s*"([^"]+)"/u)
        const email = (emailMatch?.[1] ?? desktopActor.email).toLowerCase()
        const session = pendingAuthByCookie.get(sid)
        if (session) session.email = email
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }

      if (url.pathname === "/email/verify" && req.method === "POST") {
        const session = pendingAuthByCookie.get(sid)
        const actor = actorsByEmail.get(session?.email ?? "") ?? desktopActor
        const code = `chaos_code_${authSessionSeq++}`
        authCodeToActor.set(code, actor)
        const state = session?.state ?? ""
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
          },
        })
      }

      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text())
        const code = form.get("code") ?? ""
        const actor = authCodeToActor.get(code) ?? desktopActor
        return new Response(
          JSON.stringify({
            access_token: actor.token,
            refresh_token: `refresh_${actor.userID}`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }

      return new Response("Not Found", { status: 404 })
    },
  })
  const authUrl = `http://127.0.0.1:${authServer.port ?? 0}`

  const doRegistry = createLocalDORegistry(tempDir)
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
      voice: {
        url: "ws://127.0.0.1:7880",
        signingSecret: "chaos-voice-secret",
      },
      targets: {
        forwardOpenCode: async (_tenantID, req) => {
          const memberChange = req.headers.get("x-bwf-member-change")
          return new Response(JSON.stringify({ ok: true, sessionID: "ses_chaos", id: "ses_chaos" }), {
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
          return doRegistry.getOrCreateHub(userID).instance.fetch(request)
        },
        forwardSocial: async (tenantID, request) => {
          if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const wsState = wsContext.getStore()
            if (wsState) {
              const userIDHeader = request.headers.get("x-bwf-user-id")
              const roleHeader = parseTenantRole(request.headers.get("x-bwf-tenant-role"))
              const rawName = request.headers.get("x-bwf-user-name") ?? "Member"
              const name = safeDecode(rawName)
              const ok = wsState.server.upgrade(wsState.origReq, {
                data: {
                  kind: "social",
                  tenantID,
                  userID: userIDHeader ? decodeUserID(userIDHeader) : owner.userID,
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
          return doRegistry.getOrCreateSocial(tenantID).instance.fetch(request)
        },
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
          const managed = doRegistry.getOrCreateHub(data.userID)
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

        const managed = doRegistry.getOrCreateSocial(data.tenantID)
        const adapter: SocialSocket = {
          get readyState() {
            return ws.readyState
          },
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
          doRegistry.getOrCreateHub(data.userID).instance.webSocketMessage(data.adapter, text)
          return
        }
        if (data.kind === "social" && data.adapter) {
          const managed = doRegistry.getOrCreateSocial(data.tenantID)
          void managed.instance.webSocketMessage(data.adapter, text)
        }
      },
      close(ws) {
        const data = ws.data
        if (data.kind === "hub" && data.adapter) {
          doRegistry.getOrCreateHub(data.userID).sockets.delete(data.adapter)
          return
        }
        if (data.kind === "social" && data.adapter) {
          const managed = doRegistry.getOrCreateSocial(data.tenantID)
          managed.sockets.delete(data.adapter)
          void managed.instance.webSocketClose(data.adapter, 1000)
        }
      },
    },
  })

  const gatewayUrl = `http://127.0.0.1:${server.port ?? 0}`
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
      throw new Error(`Chaos stack bootstrap ${method} ${reqPath} failed (${res.status}): ${text.slice(0, 300)}`)
    }
    return text
  }

  const tenantName = "Chaos Arena"
  const tenantID = Tenant.ID.make(
    parseId(
      await apiRequest(owner.token, "POST", "/api/tenants", {
        name: tenantName,
        slug: "chaos-arena",
      }),
      "POST /api/tenants",
    ),
  )

  const viewerInviteId = parseId(
    await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/invites`, {
      email: viewer.email,
      role: "viewer",
    }),
    "POST /invites (viewer)",
  )
  await apiRequest(viewer.token, "POST", `/api/invites/${viewerInviteId}/accept`)

  for (const actor of [desktopActor, ...bots]) {
    const inviteId = parseId(
      await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/invites`, {
        email: actor.email,
        role: "member",
      }),
      "POST /invites",
    )
    await apiRequest(actor.token, "POST", `/api/invites/${inviteId}/accept`)
  }

  const channelIDs = parseIdList(await apiRequest(owner.token, "GET", `/api/tenants/${tenantID}/channels`))

  for (const name of ["chaos-lab", "voice-lounge"]) {
    const chId = parseId(
      await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/channels`, {
        name,
        slug: name,
        kind: name === "voice-lounge" ? "voice" : "text",
      }),
      `POST /channels (${name})`,
    )
    channelIDs.push(chId)
  }

  const projectId = parseId(
    await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/projects`, {
      name: "Chaos Project",
      slug: "chaos-project",
    }),
    "POST /projects",
  )

  return {
    gatewayUrl,
    authUrl,
    tenantID,
    tenantName,
    channelIDs,
    projectIDs: [projectId],
    owner,
    viewer,
    outsider,
    bots,
    desktopActor,
    async stop() {
      await server.stop(true)
      await authServer.stop(true)
      doRegistry.closeAll()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
