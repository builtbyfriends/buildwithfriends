import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AgentError, assertToolAllowed, emitOutput, getCopyContext, REPO_ROOT } from "./config.ts"
import type { CopyContext } from "./config.ts"
import { asString, isJsonArray, isJsonObject, parseJson, parseJsonObject } from "./json.ts"
import type { JsonValue } from "./json.ts"

export interface CastMember {
  readonly id: string
  readonly name: string
  readonly email: string
  readonly role: string
  readonly space: string
  readonly token: string
  readonly userId: string
}

export interface CastWorld {
  readonly copy: string
  readonly seededAt: string
  readonly acmeTenantId: string
  readonly betaTenantId: string
  readonly generalChannelId: string
  readonly productChannelId: string
  readonly projectId: string
  readonly issueId: string
  readonly inviteId: string
  readonly inviteLinkToken: string
  readonly actors: Record<string, CastMember>
}

export interface ApiResult {
  readonly status: number
  readonly ok: boolean
  readonly text: string
  readonly json: JsonValue
}

export const CAST_SPEC = [
  { id: "owner", name: "Ada Owner", email: "ada@bwf.example", role: "owner", space: "Acme Labs" },
  { id: "admin", name: "Ben Admin", email: "ben@bwf.example", role: "admin", space: "Acme Labs" },
  { id: "member", name: "Cora Member", email: "cora@bwf.example", role: "member", space: "Acme Labs" },
  { id: "viewer", name: "Dan Viewer", email: "dan@bwf.example", role: "viewer", space: "Acme Labs" },
  { id: "invited", name: "Eva Invited", email: "eva@bwf.example", role: "invited", space: "Acme Labs (pending)" },
  { id: "removed", name: "Finn Removed", email: "finn@bwf.example", role: "removed", space: "none" },
  { id: "link_guest", name: "Ivan Guest", email: "ivan@bwf.example", role: "link_guest", space: "private link" },
  { id: "dual", name: "Hana Dual", email: "hana@bwf.example", role: "member", space: "Acme Labs + Beta Corp" },
  { id: "outsider", name: "Gus Outsider", email: "gus@bwf.example", role: "owner", space: "Beta Corp" },
  { id: "agent_bot", name: "Agent Bot", email: "", role: "mcp_agent", space: "Acme Labs (MCP)" },
  { id: "signed_out", name: "Signed Out", email: "", role: "signed_out", space: "none" },
] as const

const VALID_SIZES: Record<string, { w: number; h: number }> = {
  compact: { w: 900, h: 640 },
  default: { w: 1280, h: 800 },
  wide: { w: 1600, h: 960 },
}
const VALID_STATES = new Set(["empty", "seeded", "large", "messy", "offline", "online"])

function validLocales(): Set<string> {
  const parsed = parseJson(readFileSync(path.join(REPO_ROOT, "packages/i18n/locales.json"), "utf8"))
  const out = new Set<string>()
  if (isJsonArray(parsed)) {
    for (const item of parsed) {
      if (isJsonObject(item)) {
        const id = asString(item.id)
        if (id) out.add(id)
      }
    }
  }
  return out
}

export interface ParsedSituation {
  readonly theme: "dark" | "light"
  readonly lang: string
  readonly size: { w: number; h: number; name: string }
  readonly state: string
  readonly offline: boolean
}

export function parseSituation(actor: string, raw?: string): ParsedSituation {
  const locales = validLocales()
  let theme: "dark" | "light" = "dark"
  let lang = "en"
  let sizeName = "default"
  const noSpaceActor = actor === "signed_out" || actor === "removed"
  let state = noSpaceActor ? "none" : "seeded"
  let offline = false
  let sawOnline = false

  if (raw) {
    for (const part of raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const [k, v] = part.includes("=") ? part.split("=", 2) : ["state", part]
      if (k === "theme") {
        if (v !== "dark" && v !== "light")
          throw new AgentError(`Invalid theme "${v ?? ""}"`, "Use theme=dark or theme=light")
        theme = v
      } else if (k === "lang") {
        if (!v || !locales.has(v)) {
          throw new AgentError(`Unknown locale "${v ?? ""}"`, `Use one of: ${[...locales].join(",")}`)
        }
        lang = v
      } else if (k === "size") {
        if (!v || !(v in VALID_SIZES)) {
          throw new AgentError(`Unknown size "${v ?? ""}"`, "Use size=compact | default | wide")
        }
        sizeName = v
      } else if (k === "state") {
        if (!v || (!VALID_STATES.has(v) && v !== "none")) {
          throw new AgentError(`Unknown state "${v ?? ""}"`, "Use empty, seeded, large, messy, offline, or online")
        }
        if (v === "offline") offline = true
        else if (v === "online") sawOnline = true
        else state = v
      } else {
        throw new AgentError(`Unknown situation key "${k ?? ""}"`, "Use theme=, lang=, size=, state=")
      }
    }
  }

  if (offline && sawOnline) {
    throw new AgentError("Contradictory situation: offline + online", "Pick either offline or online")
  }
  if (noSpaceActor && (state === "seeded" || state === "large" || state === "messy")) {
    throw new AgentError(
      `Invalid combination: ${actor} + ${state}`,
      `${actor} has no workspace data; omit state or pick a member actor`,
    )
  }
  const dims = VALID_SIZES[sizeName] ?? { w: 1280, h: 800 }
  return { theme, lang, size: { ...dims, name: sizeName }, state, offline }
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
  throw new AgentError(
    `Timed out waiting for 6-digit code in ${authLogPath}`,
    "Check auth service: bun run agent run status",
  )
}

export async function signInViaEmailCode(
  ctx: CopyContext,
  email: string,
  name: string,
  overrideCode?: string,
): Promise<{ token: string; userId: string; code: string }> {
  const authLogPath = path.join(ctx.stateDir, "auth.log")
  const secret = randomBytes(32).toString("base64url")
  const state = randomBytes(24).toString("base64url")
  const challenge = createHash("sha256").update(secret).digest("base64url")
  const redirectUri = "http://127.0.0.1/callback"
  const clientId = "bwf-desktop"

  const cookies = new Map<string, string>()
  const mergeCookies = (res: Response) => {
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(";")[0]
      if (!pair) continue
      const eq = pair.indexOf("=")
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")

  const q = new URLSearchParams({
    provider: "email",
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const initRes = await fetch(`${ctx.authUrl}/authorize?${q}`, { redirect: "manual" })
  mergeCookies(initRes)

  const logOffset = existsSync(authLogPath) ? (await Bun.file(authLogPath).text()).length : 0
  const ipHash = createHash("sha1").update(email).digest()
  const b0 = ipHash[0] ?? 1
  const b1 = ipHash[1] ?? 1
  const b2 = ipHash[2] ?? 1
  const syntheticIp = `10.${b0}.${b1}.${(b2 % 250) + 1}`
  const codeReq = await fetch(`${ctx.authUrl}/email/code`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader(), "cf-connecting-ip": syntheticIp },
    body: JSON.stringify({ email }),
    redirect: "manual",
  })
  mergeCookies(codeReq)
  if (!codeReq.ok) {
    throw new AgentError(`/email/code failed (${codeReq.status}) for ${email}`, "Check bun run agent run status")
  }

  const code = overrideCode ?? (await readCodeFromAuthLog(authLogPath, logOffset))
  const verifyRes = await fetch(`${ctx.authUrl}/email/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader() },
    body: JSON.stringify({ code, name }),
    redirect: "manual",
  })
  mergeCookies(verifyRes)

  const loc = verifyRes.headers.get("location") ?? ""
  if (!loc) {
    throw new AgentError(`/email/verify rejected (${verifyRes.status})`, "Check code validity")
  }
  const authCode = new URL(loc).searchParams.get("code")
  if (!authCode) throw new AgentError("Missing OAuth code in verify redirect", "Check services/auth")

  const tokenRes = await fetch(`${ctx.authUrl}/token`, {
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
  if (!tokenRes.ok) throw new AgentError(`/token failed (${tokenRes.status})`, "Check services/auth")
  const rawToken = parseJsonObject(await tokenRes.text())
  const accessToken = asString(rawToken.access_token)
  if (!accessToken) throw new AgentError("No access_token returned", "Check services/auth")
  const payload = parseJsonObject(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8"))
  const props = isJsonObject(payload.properties) ? payload.properties : {}
  return { token: accessToken, userId: asString(props.userID, "usr_unknown"), code }
}

export async function apiCall(
  ctx: CopyContext,
  token: string,
  method: string,
  reqPath: string,
  body?: JsonValue,
  traceId?: string,
): Promise<ApiResult> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers["content-type"] = "application/json"
  if (traceId) headers["x-bwf-trace-id"] = traceId
  const res = await fetch(`${ctx.gatewayUrl}${reqPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: JsonValue = null
  if (text) {
    try {
      json = parseJson(text)
    } catch {
      json = text
    }
  }
  return { status: res.status, ok: res.ok, text, json }
}

function requireId(res: ApiResult, label: string): string {
  if (!res.ok)
    throw new AgentError(`${label} failed (${res.status}): ${res.text.slice(0, 160)}`, "Check bun run agent log recent")
  const id = isJsonObject(res.json) ? asString(res.json.id) : ""
  if (!id) throw new AgentError(`${label} missing id`, "Inspect API response")
  return id
}

export function getActor(world: CastWorld, id: string): CastMember {
  const m = world.actors[id]
  if (!m) throw new AgentError(`Unknown actor "${id}"`, "Run: bun run agent cast list")
  return m
}

export async function seedCast(ctx: CopyContext, opts: { reuseTokens?: boolean } = {}): Promise<CastWorld> {
  assertToolAllowed(ctx.env, "cast")
  const stamp = Date.now().toString(36)
  const existing = opts.reuseTokens && existsSync(ctx.castPath) ? loadCast(ctx) : null
  const actors: Record<string, CastMember> = {}

  for (const spec of CAST_SPEC) {
    if (spec.id === "signed_out" || spec.id === "agent_bot") {
      actors[spec.id] = { ...spec, token: "", userId: "" }
      continue
    }
    const prev = existing?.actors[spec.id]
    if (prev?.token && prev.userId) {
      actors[spec.id] = prev
      continue
    }
    const auth = await signInViaEmailCode(ctx, spec.email, spec.name)
    actors[spec.id] = { ...spec, token: auth.token, userId: auth.userId }
  }

  const owner = actors.owner
  const outsider = actors.outsider
  const removed = actors.removed
  const invited = actors.invited
  if (!owner || !outsider || !removed || !invited) {
    throw new AgentError("Seed cast missing required base actors", "Retry cast seed")
  }

  const acmeTenantId = requireId(
    await apiCall(ctx, owner.token, "POST", "/api/tenants", { name: "Acme Labs", slug: `acme-${stamp}` }),
    "create Acme Labs",
  )
  const betaTenantId = requireId(
    await apiCall(ctx, outsider.token, "POST", "/api/tenants", { name: "Beta Corp", slug: `beta-${stamp}` }),
    "create Beta Corp",
  )

  const addRole = async (actorId: string, role: string, tenantId: string, inviterToken: string) => {
    const a = actors[actorId]
    if (!a) throw new AgentError(`Missing actor ${actorId}`, "Retry cast seed")
    const inv = requireId(
      await apiCall(ctx, inviterToken, "POST", `/api/tenants/${tenantId}/invites`, { email: a.email, role }),
      `invite ${actorId}`,
    )
    const acc = await apiCall(ctx, a.token, "POST", `/api/invites/${inv}/accept`)
    if (!acc.ok) throw new AgentError(`accept ${actorId} failed (${acc.status})`, "Check services/api")
    return inv
  }

  await addRole("admin", "admin", acmeTenantId, owner.token)
  await addRole("member", "member", acmeTenantId, owner.token)
  await addRole("viewer", "viewer", acmeTenantId, owner.token)
  await addRole("dual", "member", acmeTenantId, owner.token)
  await addRole("dual", "member", betaTenantId, outsider.token)

  await addRole("removed", "member", acmeTenantId, owner.token)
  await apiCall(ctx, owner.token, "DELETE", `/api/tenants/${acmeTenantId}/members/${removed.userId}`)

  const inviteId = requireId(
    await apiCall(ctx, owner.token, "POST", `/api/tenants/${acmeTenantId}/invites`, {
      email: invited.email,
      role: "member",
    }),
    "pending invite",
  )

  const linkRes = await apiCall(ctx, owner.token, "POST", `/api/tenants/${acmeTenantId}/invite-links`, {
    role: "member",
  })
  const linkObj = isJsonObject(linkRes.json) ? linkRes.json : {}
  const inviteLinkToken = asString(linkObj.token) || asString(linkObj.code) || asString(linkObj.id)

  const chRes = await apiCall(ctx, owner.token, "GET", `/api/tenants/${acmeTenantId}/channels`)
  let generalChannelId = ""
  if (isJsonArray(chRes.json) && chRes.json.length > 0 && isJsonObject(chRes.json[0])) {
    generalChannelId = asString(chRes.json[0].id)
  }
  const productChannelId = requireId(
    await apiCall(ctx, owner.token, "POST", `/api/tenants/${acmeTenantId}/channels`, {
      name: "product",
      slug: "product",
      kind: "text",
    }),
    "create product channel",
  )
  const projectId = requireId(
    await apiCall(ctx, owner.token, "POST", `/api/tenants/${acmeTenantId}/projects`, {
      name: "Launchpad",
      slug: `launchpad-${stamp}`,
    }),
    "create project",
  )
  const issueRes = await apiCall(ctx, owner.token, "POST", `/t/${acmeTenantId}/social/issues`, {
    title: "Seeded onboarding checklist",
    projectID: projectId,
    priority: 2,
  })
  const issueId = isJsonObject(issueRes.json) ? asString(issueRes.json.id) : ""

  // Mint real scoped MCP agent token (bwf_agent_*) for agent_bot
  const mcpTokRes = await apiCall(ctx, owner.token, "POST", "/api/mcp/tokens", {
    name: `agent-bot-${stamp}`,
    tenantID: acmeTenantId,
  })
  const mcpTokObj = isJsonObject(mcpTokRes.json) ? mcpTokRes.json : {}
  const mcpToken = asString(mcpTokObj.token)
  actors.agent_bot = {
    id: "agent_bot",
    name: "Agent Bot",
    email: "",
    role: "mcp_agent",
    space: "Acme Labs (MCP)",
    token: mcpToken,
    userId: owner.userId,
  }

  const world: CastWorld = {
    copy: ctx.copy,
    seededAt: new Date().toISOString(),
    acmeTenantId,
    betaTenantId,
    generalChannelId,
    productChannelId,
    projectId,
    issueId,
    inviteId,
    inviteLinkToken,
    actors,
  }
  writeFileSync(ctx.castPath, JSON.stringify(world, null, 2), { mode: 0o600 })
  return world
}

export function loadCast(ctx: CopyContext): CastWorld {
  if (!existsSync(ctx.castPath)) {
    throw new AgentError(`No seeded cast for copy "${ctx.copy}"`, `Run: bun run agent run start --copy ${ctx.copy}`)
  }
  const raw = parseJsonObject(readFileSync(ctx.castPath, "utf8"))
  const actorsRaw = isJsonObject(raw.actors) ? raw.actors : {}
  const actors: Record<string, CastMember> = {}
  for (const [k, v] of Object.entries(actorsRaw)) {
    if (!isJsonObject(v)) continue
    actors[k] = {
      id: asString(v.id, k),
      name: asString(v.name),
      email: asString(v.email),
      role: asString(v.role),
      space: asString(v.space),
      token: asString(v.token),
      userId: asString(v.userId),
    }
  }
  return {
    copy: asString(raw.copy, ctx.copy),
    seededAt: asString(raw.seededAt),
    acmeTenantId: asString(raw.acmeTenantId),
    betaTenantId: asString(raw.betaTenantId),
    generalChannelId: asString(raw.generalChannelId),
    productChannelId: asString(raw.productChannelId),
    projectId: asString(raw.projectId),
    issueId: asString(raw.issueId),
    inviteId: asString(raw.inviteId),
    inviteLinkToken: asString(raw.inviteLinkToken),
    actors,
  }
}

export async function runAuthTests(ctx: CopyContext): Promise<{
  ok: boolean
  checks: Array<{ name: string; pass: boolean; detail: string }>
}> {
  const checks: Array<{ name: string; pass: boolean; detail: string }> = []

  try {
    const res = await signInViaEmailCode(ctx, `auth-ok-${Date.now()}@bwf.example`, "Auth Test")
    checks.push({ name: "valid_email_code", pass: Boolean(res.token), detail: `userId=${res.userId}` })
  } catch (e) {
    checks.push({ name: "valid_email_code", pass: false, detail: String(e) })
  }

  try {
    await signInViaEmailCode(ctx, `auth-bad-${Date.now()}@bwf.example`, "Bad Code", "000000")
    checks.push({ name: "wrong_code_rejected", pass: false, detail: "accepted wrong code" })
  } catch {
    checks.push({ name: "wrong_code_rejected", pass: true, detail: "rejected as expected" })
  }

  const unauth = await apiCall(ctx, "", "GET", "/api/tenants")
  checks.push({ name: "signed_out_401", pass: unauth.status === 401, detail: `status=${unauth.status}` })

  const world = existsSync(ctx.castPath) ? loadCast(ctx) : null
  if (world) {
    const badInv = await apiCall(
      ctx,
      getActor(world, "outsider").token,
      "POST",
      "/api/invites/inv_nonexistent_expired/accept",
    )
    checks.push({
      name: "expired_or_invalid_invite",
      pass: badInv.status >= 400 && badInv.status < 500,
      detail: `status=${badInv.status}`,
    })
  }

  return { ok: checks.every((c) => c.pass), checks }
}

export async function handleCastCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "cast: manage named users and situations",
        "  list                         show named cast",
        "  seed                         seed fresh world in running copy",
        "  reset                        re-seed fresh world",
        "  token <actor>                print session token for actor",
        "  situation <actor> <spec>     validate situation combo (theme=,lang=,size=,state=)",
        "  auth-test                    test real sign-in, wrong code, 401, bad invite",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, sub === "reset" ? "reset" : "cast")

  if (sub === "list") {
    const seeded = existsSync(ctx.castPath) ? loadCast(ctx) : null
    const rows = CAST_SPEC.map((c) => ({
      id: c.id,
      role: c.role,
      space: c.space,
      email: c.email || "-",
      seeded: Boolean(seeded?.actors[c.id]),
    }))
    emitOutput(
      rows,
      opts.json,
      rows.map((r) => `${r.id.padEnd(11)} ${r.role.padEnd(11)} ${r.space.padEnd(22)} ${r.email}`),
    )
    return
  }

  if (sub === "seed" || sub === "reset") {
    const world = await seedCast(ctx, { reuseTokens: sub === "reset" })
    emitOutput(
      {
        copy: world.copy,
        acmeTenantId: world.acmeTenantId,
        betaTenantId: world.betaTenantId,
        actors: Object.keys(world.actors),
      },
      opts.json,
      [`seeded copy=${world.copy} acme=${world.acmeTenantId} actors=${Object.keys(world.actors).length}`],
    )
    return
  }

  if (sub === "token") {
    const actor = args[1]
    if (!actor) throw new AgentError("Missing actor", "Run: bun run agent cast list")
    const world = loadCast(ctx)
    const m = getActor(world, actor)
    emitOutput({ actor, userId: m.userId, token: m.token }, opts.json, [m.token])
    return
  }

  if (sub === "situation") {
    const actor = args[1] ?? "owner"
    const spec = args[2] ?? ""
    const parsed = parseSituation(actor, spec)
    emitOutput({ actor, ...parsed }, opts.json, [
      `ok actor=${actor} theme=${parsed.theme} lang=${parsed.lang} size=${parsed.size.name} state=${parsed.state} offline=${parsed.offline}`,
    ])
    return
  }

  if (sub === "auth-test") {
    const res = await runAuthTests(ctx)
    emitOutput(
      res,
      opts.json,
      res.checks.map((c) => `${c.pass ? "PASS" : "FAIL"} ${c.name} (${c.detail})`),
    )
    if (!res.ok) process.exit(1)
    return
  }

  throw new AgentError(`Unknown cast subcommand "${sub}"`, "Run: bun run agent cast")
}
