import { createHash, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { Option, Schema } from "../../services/api/node_modules/effect/dist/index.js"
import { Tenant } from "../../packages/schema/src/tenant.ts"
import { User } from "../../packages/schema/src/user.ts"
import type { ChaosActor } from "./stack.ts"

const JwtClaimsSchema = Schema.fromJsonString(
  Schema.Struct({
    properties: Schema.optional(Schema.Struct({ userID: Schema.optional(Schema.String) })),
  }),
)
const decodeJwtClaims = Schema.decodeUnknownOption(JwtClaimsSchema)

const REPO_ROOT = path.resolve(import.meta.dir, "../..")

export interface DevBackendHandle {
  readonly gatewayUrl: string
  readonly authUrl: string
  readonly caCertPath?: string
  readonly stateDir: string
  readonly tenantID: Tenant.ID
  readonly tenantName: string
  readonly channelIDs: ReadonlyArray<string>
  readonly projectIDs: ReadonlyArray<string>
  readonly owner: ChaosActor
  readonly viewer: ChaosActor
  readonly outsider: ChaosActor
  readonly bots: ReadonlyArray<ChaosActor>
  readonly desktopActor: ChaosActor
  readonly readLatestAuthCode: (afterOffset: number) => Promise<string>
  readonly authLogLength: () => Promise<number>
  readonly snapshotLogOffsets: () => Promise<ReadonlyMap<string, number>>
  readonly scanLogErrors: (
    offsets: ReadonlyMap<string, number>,
  ) => Promise<ReadonlyArray<{ readonly service: string; readonly line: string }>>
}

function findDevBackendStateDir(): string {
  const dir = path.join(REPO_ROOT, ".cloudflare/dev-backend")
  if (existsSync(path.join(dir, "auth.log"))) return dir
  throw new Error("dev-backend state not found (.cloudflare/dev-backend/auth.log). Start script/dev-backend.sh first.")
}

async function readCodeFromAuthLog(authLogPath: string, afterOffset: number, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const content = await Bun.file(authLogPath).text()
    const fresh = content.slice(afterOffset)
    const mailMatches = [...fresh.matchAll(/(\/[^\s]+\.txt)/gu)]
    const lastMail = mailMatches.at(-1)?.[1]
    if (lastMail && existsSync(lastMail)) {
      const mailText = await Bun.file(lastMail).text()
      const codeMatch = mailText.match(/\b([0-9]{6})\b/u)
      if (codeMatch?.[1]) return codeMatch[1]
    }
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for 6-digit sign-in code in ${authLogPath}`)
}

/**
 * Signs in a real account via `services/auth` running in `script/dev-backend.sh`,
 * using the exact PKCE email-code flow from `packages/desktop/src/bwf.blood`.
 */
async function signInDevBackendUser(
  authUrl: string,
  authLogPath: string,
  email: string,
  name: string,
): Promise<ChaosActor> {
  const secret = randomBytes(32).toString("base64url")
  const state = randomBytes(24).toString("base64url")
  const challenge = createHash("sha256").update(secret).digest("base64url")
  const redirectUri = "http://127.0.0.1/callback"
  const clientId = "bwf-desktop"

  const cookies = new Map<string, string>()
  const mergeCookies = (res: Response) => {
    const setCookies = res.headers.getSetCookie?.() ?? []
    for (const raw of setCookies) {
      const pair = raw.split(";")[0]
      if (!pair) continue
      const eq = pair.indexOf("=")
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")

  const authQuery = new URLSearchParams({
    provider: "email",
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const initRes = await fetch(`${authUrl}/authorize?${authQuery.toString()}`, { redirect: "manual" })
  mergeCookies(initRes)

  const logOffset = (await Bun.file(authLogPath).text()).length
  const codeReq = await fetch(`${authUrl}/email/code`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader() },
    body: JSON.stringify({ email }),
    redirect: "manual",
  })
  mergeCookies(codeReq)
  if (!codeReq.ok) throw new Error(`dev-backend /email/code failed (${codeReq.status}) for ${email}`)

  const code = await readCodeFromAuthLog(authLogPath, logOffset)
  const verifyRes = await fetch(`${authUrl}/email/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader() },
    body: JSON.stringify({ code, name }),
    redirect: "manual",
  })
  mergeCookies(verifyRes)

  const loc = verifyRes.headers.get("location") ?? ""
  const locUrl = new URL(loc)
  const authCode = locUrl.searchParams.get("code")
  if (!authCode) throw new Error(`dev-backend /email/verify missing code in location: ${loc}`)

  const tokenRes = await fetch(`${authUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookieHeader() },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code: authCode,
      code_verifier: secret,
    }),
  })
  if (!tokenRes.ok) throw new Error(`dev-backend /token failed (${tokenRes.status})`)
  const rawToken: unknown = await tokenRes.json()
  if (
    typeof rawToken !== "object" ||
    rawToken === null ||
    !("access_token" in rawToken) ||
    typeof rawToken.access_token !== "string"
  ) {
    throw new Error("dev-backend /token response missing access_token")
  }
  const payloadB64 = rawToken.access_token.split(".")[1] ?? ""
  const decoded = decodeJwtClaims(Buffer.from(payloadB64, "base64url").toString("utf8"))
  const userID = (Option.isSome(decoded) ? decoded.value.properties?.userID : undefined) ?? "usr_dev"
  return { userID: User.ID.make(userID), email, name, token: rawToken.access_token }
}

function parseId(text: string, label: string): string {
  const raw: unknown = text ? JSON.parse(text) : {}
  if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string") {
    throw new Error(`dev-backend ${label} response missing string id`)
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
 * Bootstraps real accounts + a Chaos Arena space against a live `script/dev-backend.sh`
 * (real Postgres + real Cloudflare Workers + real Blood voice signaling/SFU) with zero manual tokens.
 */
export async function connectDevBackend(botCount: number): Promise<DevBackendHandle> {
  const stateDir = findDevBackendStateDir()
  const authLogPath = path.join(stateDir, "auth.log")
  const caCertPath = existsSync(path.join(stateDir, "tls.crt")) ? path.join(stateDir, "tls.crt") : undefined
  const authUrl = (process.env.BWF_AUTH_URL ?? "http://localhost:5173").replace(/\/+$/u, "")
  const gatewayUrl = (process.env.BWF_GATEWAY_URL ?? "https://localhost:8787").replace(/\/+$/u, "")

  // Allow self-signed localhost cert from dev-backend.sh in Bun fetch
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"

  const stamp = Date.now().toString(36)
  const owner = await signInDevBackendUser(authUrl, authLogPath, `owner-${stamp}@chaos.example`, "Chaos Owner")
  const viewer = await signInDevBackendUser(authUrl, authLogPath, `viewer-${stamp}@chaos.example`, "Chaos Viewer")
  const outsider = await signInDevBackendUser(authUrl, authLogPath, `outsider-${stamp}@chaos.example`, "Chaos Outsider")
  const desktopActor = await signInDevBackendUser(
    authUrl,
    authLogPath,
    `desktop-${stamp}@chaos.example`,
    "Chaos Desktop",
  )

  const bots: Array<ChaosActor> = []
  for (let i = 0; i < Math.max(1, botCount); i += 1) {
    bots.push(await signInDevBackendUser(authUrl, authLogPath, `bot${i}-${stamp}@chaos.example`, `ChaosBot ${i}`))
  }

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
    if (!res.ok) throw new Error(`dev-backend ${method} ${reqPath} failed (${res.status}): ${text.slice(0, 200)}`)
    return text
  }

  const tenantName = "Chaos Arena"
  const tenantID = Tenant.ID.make(
    parseId(
      await apiRequest(owner.token, "POST", "/api/tenants", {
        name: tenantName,
        slug: `chaos-arena-${stamp}`,
      }),
      "POST /api/tenants",
    ),
  )

  const viewerInvId = parseId(
    await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/invites`, {
      email: viewer.email,
      role: "viewer",
    }),
    "POST /invites (viewer)",
  )
  await apiRequest(viewer.token, "POST", `/api/invites/${viewerInvId}/accept`)

  for (const actor of [desktopActor, ...bots]) {
    const invId = parseId(
      await apiRequest(owner.token, "POST", `/api/tenants/${tenantID}/invites`, {
        email: actor.email,
        role: "member",
      }),
      "POST /invites",
    )
    await apiRequest(actor.token, "POST", `/api/invites/${invId}/accept`)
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
      slug: `chaos-project-${stamp}`,
    }),
    "POST /projects",
  )

  const logFiles = ["auth.log", "users.log", "chat.log", "api.log", "voice-signaling.log", "voice-audio.log"]

  return {
    gatewayUrl,
    authUrl,
    caCertPath,
    stateDir,
    tenantID,
    tenantName,
    channelIDs,
    projectIDs: [projectId],
    owner,
    viewer,
    outsider,
    bots,
    desktopActor,
    readLatestAuthCode: (afterOffset) => readCodeFromAuthLog(authLogPath, afterOffset),
    authLogLength: async () => (await Bun.file(authLogPath).text()).length,
    async snapshotLogOffsets() {
      const offsets = new Map<string, number>()
      for (const file of logFiles) {
        const full = path.join(stateDir, file)
        if (!existsSync(full)) continue
        offsets.set(file, (await Bun.file(full).text()).length)
      }
      return offsets
    },
    async scanLogErrors(offsets) {
      const hits: Array<{ readonly service: string; readonly line: string }> = []
      const errorPattern = /(blood trap:|UnhandledPromiseRejection|Uncaught\s+\w*Error|panic:|FATAL:)/iu
      for (const file of logFiles) {
        const full = path.join(stateDir, file)
        if (!existsSync(full)) continue
        const text = await Bun.file(full).text()
        const fresh = text.slice(offsets.get(file) ?? 0)
        for (const line of fresh.split("\n")) {
          if (errorPattern.test(line)) {
            hits.push({ service: file.replace(/\.log$/u, ""), line: line.trim().slice(0, 220) })
          }
        }
      }
      return hits
    },
  }
}
