#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { refreshAccessToken, signInWithEmailCode } from "./open-games-auth.js"
import type { TargetMode } from "./open-games-auth.js"
import {
  BASE_CHANNELS,
  EXTRA_CHANNELS,
  SIZE_PRESETS,
  STUDIO_PERSONAS,
  STUDIO_PROJECTS,
  generateOpenGamesSeed,
  pick,
} from "./open-games-data.js"
import type { GeneratedSeedData, PersonaRuntime, SeedSize, StudioPersona } from "./open-games-data.js"

const REPO_ROOT = resolve(dirname(import.meta.path), "../..")
const SPACE_SLUG = "open-games"
const SPACE_NAME = "Open Games"

const USAGE = `usage: bwf staging <verb> [args]
  setup     seed open-games space, personas, channels, projects & backdated history
  reset     wipe seeded messages, issues, labels, projects & channels (--drop-members)
  recreate  tear down and re-seed reproducibly in one step
  status    show space ID, invite link, personas & counts
  act       act as a persona for subagents & scripts (--as, send|react|typing|history|issues|issue-*|presence)
  simulate  connect live personas over WebSockets for presence, chat & reactive replies

flags: --local (default) · --prod · --size small|medium|large · --seed N · --owner-email EMAIL · --json
more:  bwf staging <verb> -h · docs/open-games-staging.md`

const VERB_HELP: Readonly<Record<string, string>> = {
  setup: `usage: bwf staging setup [--local|--prod] [--size small|medium|large] [--seed N] [--owner-email EMAIL] [--json]
  Creates or reuses the open-games space, provisions studio personas, channels, and projects,
  and seeds deterministic backdated messages, reactions, issues, comments, and search index.
  Prod requires QA_MAILBOX_TOKEN for qa-og-*@bwf.chat persona sign-in.`,
  reset: `usage: bwf staging reset [--local|--prod] [--drop-members] [--json]
  Wipes DO messages, reactions, issues, labels, memory, decisions, and deletes projects & non-general channels.
  Add --drop-members to also remove studio personas from the space.`,
  recreate: `usage: bwf staging recreate [--local|--prod] [--size small|medium|large] [--seed N] [--drop-members] [--json]
  Runs reset followed by setup with the given --size and --seed.`,
  status: `usage: bwf staging status [--local|--prod] [--json]
  Prints space ID, invite link, personas, channels, projects, and last seed metadata.`,
  act: `usage: bwf staging act --as <handle> <action> [args] [--local|--prod] [--json]
  send          --channel <slug> --body "..." [--typing-ms 1200]
  react         --channel <slug> --message <msg_id> --emoji "🔥"
  typing        --channel <slug> [--ms 3000]
  history       --channel <slug> [--limit 20]
  issues        [--status working] [--limit 30]
  issue-create  --project <slug> --title "..." [--description "..."] [--status queued] [--priority 2]
  issue-update  --id <iss_id> [--status working] [--priority 1] [--assignee <handle>]
  issue-comment --id <iss_id> --body "..."
  presence      --channel <slug> [--duration-s 30]`,
  simulate: `usage: bwf staging simulate [--local|--prod] [--personas 6] [--interval-ms 4500] [--duration-s 120] [--no-reactive]
  Connects N personas over live WebSockets for online presence, typing indicators, messages,
  reactions, and automatic reactive replies when humans or @mentions post in any channel.`,
}

interface SavedPersona extends PersonaRuntime {
  readonly accessToken: string
  readonly refreshToken?: string
}

interface StagingState {
  readonly mode: TargetMode
  readonly hostUrl: string
  readonly authUrl: string
  readonly tenantID: string
  readonly slug: string
  readonly inviteCode?: string
  readonly inviteUrl?: string
  readonly owner: {
    readonly email: string
    readonly userID: string
    readonly accessToken: string
    readonly refreshToken?: string
  }
  readonly personas: ReadonlyArray<SavedPersona>
  readonly channelsBySlug: Readonly<Record<string, string>>
  readonly projectsBySlug: Readonly<Record<string, { readonly id: string; readonly keyPrefix: string }>>
  readonly lastSeed?: {
    readonly size: SeedSize
    readonly seed: number
    readonly seededAt: string
    readonly counts: Readonly<Record<string, number>>
  }
}

interface TargetConfig {
  readonly mode: TargetMode
  readonly hostUrl: string
  readonly authUrl: string
  readonly devStateDir: string
  readonly stateFile: string
  readonly qaMailboxToken?: string
}

interface WsChatMessage {
  readonly id: string
  readonly channelID: string
  readonly body: string
  readonly clientMessageID?: string
  readonly authorID?: string
}

interface WsChatEvent {
  readonly type: string
  readonly message?: WsChatMessage
}

interface StagingSeedBatch {
  readonly labelGroups?: GeneratedSeedData["labelGroups"]
  readonly labels?: GeneratedSeedData["labels"]
  readonly issues?: GeneratedSeedData["issues"]
  readonly issueComments?: GeneratedSeedData["issueComments"]
  readonly messages?: GeneratedSeedData["messages"]
  readonly reactions?: GeneratedSeedData["reactions"]
  readonly projectMemory?: GeneratedSeedData["projectMemory"]
  readonly decisions?: GeneratedSeedData["decisions"]
  readonly drainSearch?: boolean
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function prop(obj: object, key: string): string | number | boolean | object | undefined {
  for (const [k, raw] of Object.entries(obj)) {
    if (k !== key) continue
    const v: unknown = raw
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v
    if (typeof v === "object" && v !== null) return v
    return undefined
  }
  return undefined
}

function str(obj: object, key: string): string | undefined {
  const value = prop(obj, key)
  return typeof value === "string" ? value : undefined
}

function num(obj: object, key: string): number | undefined {
  const value = prop(obj, key)
  return typeof value === "number" ? value : undefined
}

function parseSeedSize(value: unknown): SeedSize | undefined {
  if (value === "small" || value === "medium" || value === "large") return value
  return undefined
}

function parseTargetMode(value: unknown): TargetMode | undefined {
  if (value === "local" || value === "prod") return value
  return undefined
}

function parseStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function parseNumberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "number") out[k] = v
  }
  return out
}

function parseState(raw: unknown): StagingState | undefined {
  if (!isObject(raw)) return undefined
  const mode = parseTargetMode(prop(raw, "mode"))
  const hostUrl = str(raw, "hostUrl")
  const authUrl = str(raw, "authUrl")
  const tenantID = str(raw, "tenantID")
  const slug = str(raw, "slug")
  const rawOwner = prop(raw, "owner")
  if (!mode || !hostUrl || !authUrl || !tenantID || !slug || !isObject(rawOwner)) return undefined
  const ownerEmail = str(rawOwner, "email")
  const ownerUserID = str(rawOwner, "userID")
  const ownerToken = str(rawOwner, "accessToken")
  if (!ownerEmail || !ownerUserID || !ownerToken) return undefined

  const personas: Array<SavedPersona> = []
  const rawPersonas = prop(raw, "personas")
  if (Array.isArray(rawPersonas)) {
    for (const item of rawPersonas) {
      if (!isObject(item)) continue
      const handle = str(item, "handle")
      const userID = str(item, "userID")
      const name = str(item, "name")
      const email = str(item, "email")
      const rawRole = prop(item, "role")
      const role = rawRole === "admin" || rawRole === "member" ? rawRole : undefined
      const accessToken = str(item, "accessToken")
      if (!handle || !userID || !name || !email || !role || !accessToken) continue
      personas.push({
        handle,
        userID,
        name,
        email,
        role,
        accessToken,
        refreshToken: str(item, "refreshToken"),
      })
    }
  }

  const projectsBySlug: Record<string, { readonly id: string; readonly keyPrefix: string }> = {}
  const rawProjects = prop(raw, "projectsBySlug")
  if (isObject(rawProjects)) {
    for (const [k, v] of Object.entries(rawProjects)) {
      if (!isObject(v)) continue
      const id = str(v, "id")
      const keyPrefix = str(v, "keyPrefix")
      if (id && keyPrefix) projectsBySlug[k] = { id, keyPrefix }
    }
  }

  let lastSeed: StagingState["lastSeed"]
  const rawLastSeed = prop(raw, "lastSeed")
  if (isObject(rawLastSeed)) {
    const size = parseSeedSize(prop(rawLastSeed, "size"))
    const seed = num(rawLastSeed, "seed")
    const seededAt = str(rawLastSeed, "seededAt")
    if (size && seed !== undefined && seededAt) {
      lastSeed = { size, seed, seededAt, counts: parseNumberRecord(prop(rawLastSeed, "counts")) }
    }
  }

  return {
    mode,
    hostUrl,
    authUrl,
    tenantID,
    slug,
    inviteCode: str(raw, "inviteCode"),
    inviteUrl: str(raw, "inviteUrl"),
    owner: {
      email: ownerEmail,
      userID: ownerUserID,
      accessToken: ownerToken,
      refreshToken: str(rawOwner, "refreshToken"),
    },
    personas,
    channelsBySlug: parseStringRecord(prop(raw, "channelsBySlug")),
    projectsBySlug,
    lastSeed,
  }
}

function parseWsEvent(text: string): WsChatEvent | undefined {
  const raw: unknown = JSON.parse(text)
  if (!isObject(raw)) return undefined
  const type = str(raw, "type")
  if (!type) return undefined
  const rawMsg = prop(raw, "message")
  if (!isObject(rawMsg)) return { type }
  const id = str(rawMsg, "id")
  const channelID = str(rawMsg, "channelID")
  const body = str(rawMsg, "body")
  if (!id || !channelID || body === undefined) return { type }
  const rawAuthor = prop(rawMsg, "author")
  const authorID = isObject(rawAuthor) ? str(rawAuthor, "id") : undefined
  return {
    type,
    message: {
      id,
      channelID,
      body,
      clientMessageID: str(rawMsg, "clientMessageID"),
      authorID,
    },
  }
}

function resolveTarget(mode: TargetMode): TargetConfig {
  const devStateDir = process.env.BWF_STATE_DIR ?? join(REPO_ROOT, ".cloudflare/dev-backend")
  const stateFile = join(REPO_ROOT, ".cloudflare/open-games", mode, "state.json")
  if (mode === "local") {
    const authPort = process.env.BWF_AUTH_PORT ?? "5173"
    const gatewayPort = process.env.BWF_GATEWAY_PORT ?? "8787"
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
    return {
      mode,
      hostUrl: process.env.BWF_HOST ?? `https://localhost:${gatewayPort}`,
      authUrl: process.env.BWF_AUTH_URL ?? `http://localhost:${authPort}`,
      devStateDir,
      stateFile,
    }
  }
  return {
    mode,
    hostUrl: process.env.BWF_HOST ?? "https://app.bwf.chat",
    authUrl: process.env.BWF_AUTH_URL ?? "https://auth.bwf.chat",
    devStateDir,
    stateFile,
    qaMailboxToken: process.env.QA_MAILBOX_TOKEN,
  }
}

function loadState(file: string): StagingState | undefined {
  if (!existsSync(file)) return undefined
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
  return parseState(raw)
}

function saveState(file: string, state: StagingState): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
}

async function apiJson(
  hostUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string; readonly data: unknown }> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` }
  if (body !== undefined) headers["content-type"] = "application/json"
  const res = await fetch(`${hostUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const data: unknown = text.length > 0 ? JSON.parse(text) : undefined
  return { status: res.status, ok: res.ok, text, data }
}

async function requireApiParsed<T>(
  hostUrl: string,
  token: string,
  method: string,
  path: string,
  parse: (raw: unknown) => T | undefined,
  body?: unknown,
): Promise<T> {
  const res = await apiJson(hostUrl, token, method, path, body)
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${res.text}`)
  const parsed = parse(res.data)
  if (parsed === undefined) throw new Error(`${method} ${path} returned unexpected payload: ${res.text}`)
  return parsed
}

async function requireApiVoid(
  hostUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<string> {
  const res = await apiJson(hostUrl, token, method, path, body)
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${res.text}`)
  return res.text
}

function decodeJwtUserID(token: string): string | undefined {
  const payloadSegment = token.split(".")[1]
  if (!payloadSegment) return undefined
  const raw: unknown = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"))
  if (!isObject(raw)) return undefined
  const rawProps = prop(raw, "properties")
  if (isObject(rawProps)) {
    const uid = str(rawProps, "userID")
    if (uid) return uid
  }
  return str(raw, "sub")
}

async function ensureAuth(input: {
  readonly target: TargetConfig
  readonly email: string
  readonly name: string
  readonly existing?: { readonly accessToken: string; readonly refreshToken?: string }
}): Promise<{ readonly userID: string; readonly accessToken: string; readonly refreshToken?: string }> {
  const tryToken = async (token: string): Promise<string | undefined> => {
    const res = await apiJson(input.target.hostUrl, token, "GET", "/api/tenants")
    if (!res.ok) return undefined
    return decodeJwtUserID(token)
  }

  if (input.existing?.accessToken) {
    const userID = await tryToken(input.existing.accessToken)
    if (userID) return { userID, accessToken: input.existing.accessToken, refreshToken: input.existing.refreshToken }
    if (input.existing.refreshToken) {
      const refreshed = await refreshAccessToken({
        authUrl: input.target.authUrl,
        refreshToken: input.existing.refreshToken,
      })
      if (refreshed) {
        const refreshedID = await tryToken(refreshed.accessToken)
        if (refreshedID) {
          return { userID: refreshedID, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken }
        }
      }
    }
  }

  const fresh = await signInWithEmailCode({
    authUrl: input.target.authUrl,
    email: input.email,
    name: input.name,
    mode: input.target.mode,
    devStateDir: input.target.devStateDir,
    qaMailboxToken: input.target.qaMailboxToken,
  })
  const userID = await tryToken(fresh.accessToken)
  if (!userID) throw new Error(`Signed in ${input.email} but token verification failed`)
  return { userID, accessToken: fresh.accessToken, refreshToken: fresh.refreshToken }
}

function personaEmail(mode: TargetMode, handle: string): string {
  return mode === "local" ? `${handle}@open-games.bwf.example` : `qa-og-${handle}@bwf.chat`
}

function chunk<T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> {
  const out: Array<ReadonlyArray<T>> = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function parseSlugItem(raw: unknown): { readonly id: string; readonly slug: string } | undefined {
  if (!isObject(raw)) return undefined
  const id = str(raw, "id")
  const slug = str(raw, "slug")
  if (!id || !slug) return undefined
  return { id, slug }
}

function parseSlugList(raw: unknown): ReadonlyArray<{ readonly id: string; readonly slug: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .map(parseSlugItem)
    .filter((item): item is { readonly id: string; readonly slug: string } => item !== undefined)
}

function parseMembers(raw: unknown): ReadonlyArray<{ readonly userID: string; readonly role: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Array<{ readonly userID: string; readonly role: string }> = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const userID = str(item, "userID")
    const role = str(item, "role")
    if (userID && role) out.push({ userID, role })
  }
  return out
}

async function runSetup(options: {
  readonly target: TargetConfig
  readonly size: SeedSize
  readonly seed: number
  readonly ownerEmail: string
  readonly json: boolean
}): Promise<StagingState> {
  const preset = SIZE_PRESETS[options.size]
  const prev = loadState(options.target.stateFile)
  if (options.target.mode === "prod" && !options.target.qaMailboxToken) {
    throw new Error(
      "Prod setup requires QA_MAILBOX_TOKEN in the environment so studio personas (qa-og-*@bwf.chat) can sign in automatically.",
    )
  }

  const log = (msg: string) => {
    if (!options.json) console.log(msg)
  }

  log(`[open-games] Authenticating space owner (${options.ownerEmail}) on ${options.target.hostUrl}...`)
  const owner = await ensureAuth({
    target: options.target,
    email: options.ownerEmail,
    name: "Open Games Admin",
    existing: prev?.owner.email === options.ownerEmail ? prev.owner : undefined,
  })

  const tenants = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    "/api/tenants",
    parseSlugList,
  )
  let tenant = tenants.find((t) => t.slug === SPACE_SLUG)
  if (!tenant) {
    log(`[open-games] Creating space "${SPACE_NAME}" (${SPACE_SLUG})...`)
    tenant = await requireApiParsed(options.target.hostUrl, owner.accessToken, "POST", "/api/tenants", parseSlugItem, {
      name: SPACE_NAME,
      slug: SPACE_SLUG,
    })
  } else {
    log(`[open-games] Reusing existing space ${tenant.slug} (${tenant.id})`)
  }

  const invite = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "POST",
    `/api/tenants/${tenant.id}/invite-links`,
    (raw) => (isObject(raw) && str(raw, "code") ? { code: str(raw, "code") ?? "" } : undefined),
    { role: "member", maxUses: 100 },
  )
  const inviteUrl = `${options.target.hostUrl}/i/${invite.code}`

  const existingMembers = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    `/api/tenants/${tenant.id}/members`,
    parseMembers,
  )
  const memberRoleByID = new Map(existingMembers.map((m) => [m.userID, m.role]))

  const personaSpecs = STUDIO_PERSONAS.slice(0, preset.personaCount)
  const savedPersonas: Array<SavedPersona> = []
  log(`[open-games] Provisioning ${personaSpecs.length} studio personas...`)
  for (const spec of personaSpecs) {
    const email = personaEmail(options.target.mode, spec.handle)
    const prevPersona = prev?.personas.find((p) => p.handle === spec.handle && p.email === email)
    const auth = await ensureAuth({
      target: options.target,
      email,
      name: spec.name,
      existing: prevPersona,
    })
    await apiJson(options.target.hostUrl, auth.accessToken, "PATCH", "/api/account/profile", {
      name: spec.name,
      about: spec.about,
      hue: spec.hue,
    })
    if (!memberRoleByID.has(auth.userID)) {
      await requireApiVoid(options.target.hostUrl, auth.accessToken, "POST", `/api/invite-links/${invite.code}/join`)
    }
    if (spec.role === "admin" && memberRoleByID.get(auth.userID) !== "admin") {
      await apiJson(
        options.target.hostUrl,
        owner.accessToken,
        "PATCH",
        `/api/tenants/${tenant.id}/members/${auth.userID}`,
        {
          role: "admin",
        },
      )
    }
    savedPersonas.push({
      handle: spec.handle,
      userID: auth.userID,
      name: spec.name,
      email,
      role: spec.role,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
    })
  }

  const desiredChannels = (preset.extraChannels ? [...BASE_CHANNELS, ...EXTRA_CHANNELS] : [...BASE_CHANNELS]).slice(
    0,
    preset.channelLimit,
  )
  const existingChannels = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    `/api/tenants/${tenant.id}/channels`,
    parseSlugList,
  )
  const channelsBySlug: Record<string, string> = {}
  for (const ch of existingChannels) channelsBySlug[ch.slug] = ch.id

  log(`[open-games] Ensuring ${desiredChannels.length} channels...`)
  for (const ch of desiredChannels) {
    if (channelsBySlug[ch.slug]) continue
    const created = await requireApiParsed(
      options.target.hostUrl,
      owner.accessToken,
      "POST",
      `/api/tenants/${tenant.id}/channels`,
      parseSlugItem,
      { name: ch.name, slug: ch.slug, kind: ch.kind },
    )
    channelsBySlug[created.slug] = created.id
  }

  const desiredProjects = STUDIO_PROJECTS.slice(0, preset.projectLimit)
  const existingProjects = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    `/api/tenants/${tenant.id}/projects`,
    parseSlugList,
  )
  const existingProjectBySlug = new Map(existingProjects.map((p) => [p.slug, p.id]))
  const projectsBySlug: Record<string, { readonly id: string; readonly keyPrefix: string }> = {}

  log(`[open-games] Ensuring ${desiredProjects.length} projects...`)
  for (const proj of desiredProjects) {
    const existingID = existingProjectBySlug.get(proj.slug)
    if (existingID) {
      projectsBySlug[proj.slug] = { id: existingID, keyPrefix: proj.keyPrefix }
      continue
    }
    const created = await requireApiParsed(
      options.target.hostUrl,
      owner.accessToken,
      "POST",
      `/api/tenants/${tenant.id}/projects`,
      parseSlugItem,
      {
        name: proj.name,
        slug: proj.slug,
        status: proj.status,
        summary: proj.summary,
        instructions: proj.instructions,
      },
    )
    projectsBySlug[created.slug] = { id: created.id, keyPrefix: proj.keyPrefix }
  }

  const generated = generateOpenGamesSeed({
    size: options.size,
    seed: options.seed,
    now: Date.now(),
    personas: savedPersonas,
    channelsBySlug: new Map(Object.entries(channelsBySlug)),
    projectsBySlug: new Map(Object.entries(projectsBySlug)),
  })

  log(
    `[open-games] Seeding ${generated.issues.length} issues, ${generated.issueComments.length} comments, ${generated.messages.length} messages, ${generated.reactions.length} reactions...`,
  )

  const totals: Record<string, number> = {
    labelGroups: 0,
    labels: 0,
    issues: 0,
    issueComments: 0,
    messages: 0,
    reactions: 0,
    projectMemory: 0,
    decisions: 0,
  }

  const postBatch = async (payload: StagingSeedBatch) => {
    const res = await requireApiParsed(
      options.target.hostUrl,
      owner.accessToken,
      "POST",
      `/t/${tenant.id}/social/staging/seed`,
      (raw) => (isObject(raw) ? parseNumberRecord(prop(raw, "counts")) : undefined),
      payload,
    )
    for (const [k, v] of Object.entries(res)) totals[k] = (totals[k] ?? 0) + v
  }

  await postBatch({
    labelGroups: generated.labelGroups,
    labels: generated.labels,
    projectMemory: generated.projectMemory,
    decisions: generated.decisions,
    drainSearch: false,
  })
  for (const batch of chunk(generated.issues, 150)) {
    await postBatch({ issues: batch, drainSearch: false })
  }
  for (const batch of chunk(generated.issueComments, 250)) {
    await postBatch({ issueComments: batch, drainSearch: false })
  }
  for (const batch of chunk(generated.messages, 300)) {
    await postBatch({ messages: batch, drainSearch: false })
  }
  for (const batch of chunk(generated.reactions, 500)) {
    await postBatch({ reactions: batch, drainSearch: false })
  }
  await postBatch({ drainSearch: true })

  const nextState: StagingState = {
    mode: options.target.mode,
    hostUrl: options.target.hostUrl,
    authUrl: options.target.authUrl,
    tenantID: tenant.id,
    slug: tenant.slug,
    inviteCode: invite.code,
    inviteUrl,
    owner: {
      email: options.ownerEmail,
      userID: owner.userID,
      accessToken: owner.accessToken,
      refreshToken: owner.refreshToken,
    },
    personas: savedPersonas,
    channelsBySlug,
    projectsBySlug,
    lastSeed: {
      size: options.size,
      seed: options.seed,
      seededAt: new Date().toISOString(),
      counts: totals,
    },
  }
  saveState(options.target.stateFile, nextState)

  if (options.json) {
    console.log(
      JSON.stringify({ ok: true, tenantID: tenant.id, slug: tenant.slug, inviteUrl, counts: totals }, null, 2),
    )
  } else {
    console.log(`\nReady: ${SPACE_NAME} (${tenant.id}) on ${options.target.hostUrl}`)
    console.log(`  Invite link : ${inviteUrl}`)
    console.log(`  Personas    : ${savedPersonas.map((p) => p.handle).join(", ")}`)
    console.log(`  Channels    : ${Object.keys(channelsBySlug).length}`)
    console.log(`  Projects    : ${Object.keys(projectsBySlug).length}`)
    console.log(
      `  Seeded      : ${totals.issues} issues, ${totals.issueComments} comments, ${totals.messages} messages, ${totals.reactions} reactions`,
    )
    console.log(`  State saved : ${options.target.stateFile}`)
  }
  return nextState
}

async function runReset(options: {
  readonly target: TargetConfig
  readonly dropMembers: boolean
  readonly json: boolean
}): Promise<void> {
  const state = loadState(options.target.stateFile)
  if (!state) {
    throw new Error(`No saved staging state at ${options.target.stateFile}. Run setup first.`)
  }
  const owner = await ensureAuth({
    target: options.target,
    email: state.owner.email,
    name: "Open Games Admin",
    existing: state.owner,
  })

  if (!options.json) console.log(`[open-games] Resetting DO state for ${state.tenantID}...`)
  await requireApiVoid(options.target.hostUrl, owner.accessToken, "POST", `/t/${state.tenantID}/social/staging/reset`)

  const projects = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    `/api/tenants/${state.tenantID}/projects`,
    parseSlugList,
  )
  for (const proj of projects) {
    await apiJson(
      options.target.hostUrl,
      owner.accessToken,
      "DELETE",
      `/api/tenants/${state.tenantID}/projects/${proj.id}`,
    )
  }

  const channels = await requireApiParsed(
    options.target.hostUrl,
    owner.accessToken,
    "GET",
    `/api/tenants/${state.tenantID}/channels`,
    parseSlugList,
  )
  for (const ch of channels) {
    if (ch.slug === "general") continue
    await apiJson(
      options.target.hostUrl,
      owner.accessToken,
      "DELETE",
      `/api/tenants/${state.tenantID}/channels/${ch.id}`,
    )
  }

  if (options.dropMembers) {
    for (const p of state.personas) {
      await apiJson(
        options.target.hostUrl,
        owner.accessToken,
        "DELETE",
        `/api/tenants/${state.tenantID}/members/${p.userID}`,
      )
    }
  }

  const generalChannel = channels.find((c) => c.slug === "general")
  const updated: StagingState = {
    ...state,
    owner: { ...state.owner, accessToken: owner.accessToken, refreshToken: owner.refreshToken },
    channelsBySlug: generalChannel ? { general: generalChannel.id } : {},
    projectsBySlug: {},
    lastSeed: undefined,
  }
  saveState(options.target.stateFile, updated)

  if (options.json) {
    console.log(JSON.stringify({ ok: true, reset: true, tenantID: state.tenantID }, null, 2))
  } else {
    console.log(`[open-games] Reset complete for ${state.tenantID}.`)
  }
}

function connectPersonaSocket(input: {
  readonly hostUrl: string
  readonly tenantID: string
  readonly token: string
  readonly mode: TargetMode
  readonly onMessage?: (event: WsChatEvent) => void
}): Promise<WebSocket> {
  const wsUrl = input.hostUrl.replace(/^http/u, "ws") + `/t/${input.tenantID}/social/ws`
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${input.token}` },
      ...(input.mode === "local" ? { tls: { rejectUnauthorized: false } } : null),
    })
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error("WebSocket connect timeout"))
    }, 10_000)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolvePromise(ws)
    })
    ws.addEventListener("error", (err) => {
      clearTimeout(timer)
      reject(new Error(`WebSocket connection error: ${String(err)}`))
    })
    if (input.onMessage) {
      ws.addEventListener("message", (evt) => {
        if (typeof evt.data !== "string") return
        const parsed = parseWsEvent(evt.data)
        if (parsed) input.onMessage?.(parsed)
      })
    }
  })
}

async function resolvePersonaAuth(target: TargetConfig, state: StagingState, handle: string): Promise<SavedPersona> {
  const found = state.personas.find((p) => p.handle === handle)
  if (!found) {
    throw new Error(`Unknown persona "${handle}". Available: ${state.personas.map((p) => p.handle).join(", ")}`)
  }
  const fresh = await ensureAuth({
    target,
    email: found.email,
    name: found.name,
    existing: found,
  })
  return { ...found, accessToken: fresh.accessToken, refreshToken: fresh.refreshToken }
}

async function runAct(target: TargetConfig, args: ReadonlyArray<string>, json: boolean): Promise<void> {
  const state = loadState(target.stateFile)
  if (!state) throw new Error(`No staging state found at ${target.stateFile}. Run setup first.`)

  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      as: { type: "string" },
      channel: { type: "string" },
      body: { type: "string" },
      message: { type: "string" },
      emoji: { type: "string" },
      "typing-ms": { type: "string" },
      ms: { type: "string" },
      "duration-s": { type: "string" },
      limit: { type: "string" },
      status: { type: "string" },
      project: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      priority: { type: "string" },
      id: { type: "string" },
      assignee: { type: "string" },
      local: { type: "boolean" },
      prod: { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const action = positionals[0]
  if (!action || !values.as) {
    throw new Error(
      "Usage: act --as <handle> <send|react|typing|history|issues|issue-create|issue-update|issue-comment|presence> ...",
    )
  }
  const persona = await resolvePersonaAuth(target, state, values.as)

  const resolveChannel = (slug?: string): string => {
    if (!slug) throw new Error("Missing --channel <slug>")
    const id = state.channelsBySlug[slug]
    if (!id) throw new Error(`Unknown channel "${slug}". Available: ${Object.keys(state.channelsBySlug).join(", ")}`)
    return id
  }

  if (action === "send") {
    const channelID = resolveChannel(values.channel)
    if (!values.body) throw new Error("Missing --body")
    const typingMs = Number(values["typing-ms"] ?? "0") || 0
    const clientMessageID = `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let acked: WsChatMessage | undefined
    const ws = await connectPersonaSocket({
      hostUrl: state.hostUrl,
      tenantID: state.tenantID,
      token: persona.accessToken,
      mode: target.mode,
      onMessage: (evt) => {
        if (evt.type === "chat.message" && evt.message?.clientMessageID === clientMessageID) {
          acked = evt.message
        }
      },
    })
    if (typingMs > 0) {
      ws.send(JSON.stringify({ type: "typing.set", channelID, typing: true }))
      await Bun.sleep(typingMs)
    }
    ws.send(JSON.stringify({ type: "chat.send", channelID, body: values.body, clientMessageID }))
    const deadline = Date.now() + 8000
    while (!acked && Date.now() < deadline) await Bun.sleep(50)
    ws.close()
    if (json)
      console.log(JSON.stringify({ ok: true, as: persona.handle, message: acked ?? { clientMessageID } }, null, 2))
    else console.log(`[${persona.handle} -> #${values.channel}] ${values.body}`)
    return
  }

  if (action === "react") {
    const channelID = resolveChannel(values.channel)
    if (!values.message || !values.emoji) throw new Error("Missing --message and --emoji")
    const ws = await connectPersonaSocket({
      hostUrl: state.hostUrl,
      tenantID: state.tenantID,
      token: persona.accessToken,
      mode: target.mode,
    })
    ws.send(JSON.stringify({ type: "chat.react", channelID, messageID: values.message, emoji: values.emoji }))
    await Bun.sleep(300)
    ws.close()
    if (json)
      console.log(JSON.stringify({ ok: true, as: persona.handle, messageID: values.message, emoji: values.emoji }))
    else console.log(`[${persona.handle}] reacted ${values.emoji} on ${values.message}`)
    return
  }

  if (action === "typing") {
    const channelID = resolveChannel(values.channel)
    const ms = Number(values.ms ?? "3000") || 3000
    const ws = await connectPersonaSocket({
      hostUrl: state.hostUrl,
      tenantID: state.tenantID,
      token: persona.accessToken,
      mode: target.mode,
    })
    ws.send(JSON.stringify({ type: "typing.set", channelID, typing: true }))
    await Bun.sleep(ms)
    ws.send(JSON.stringify({ type: "typing.set", channelID, typing: false }))
    ws.close()
    if (json) console.log(JSON.stringify({ ok: true, as: persona.handle, channelID, ms }))
    return
  }

  if (action === "presence") {
    const channelID = resolveChannel(values.channel)
    const durationS = Number(values["duration-s"] ?? "30") || 30
    const ws = await connectPersonaSocket({
      hostUrl: state.hostUrl,
      tenantID: state.tenantID,
      token: persona.accessToken,
      mode: target.mode,
    })
    if (!json) console.log(`[${persona.handle}] online in #${values.channel} for ${durationS}s...`)
    ws.send(JSON.stringify({ type: "cursor.page", page: `channel:${channelID}` }))
    await Bun.sleep(durationS * 1000)
    ws.close()
    return
  }

  if (action === "history") {
    const channelID = resolveChannel(values.channel)
    const limit = Number(values.limit ?? "20") || 20
    const data = await requireApiParsed(
      state.hostUrl,
      persona.accessToken,
      "GET",
      `/t/${state.tenantID}/social/messages/${channelID}?limit=${limit}`,
      (raw) => {
        if (!Array.isArray(raw)) return undefined
        const out: Array<{
          readonly id: string
          readonly authorName: string
          readonly body: string
          readonly createdAt: number
        }> = []
        for (const item of raw) {
          if (!isObject(item)) continue
          const id = str(item, "id")
          const body = str(item, "body")
          const createdAt = num(item, "createdAt")
          const rawAuthor = prop(item, "author")
          const authorName = isObject(rawAuthor) ? str(rawAuthor, "name") : undefined
          if (id && body !== undefined && createdAt !== undefined && authorName) {
            out.push({ id, authorName, body, createdAt })
          }
        }
        return out
      },
    )
    if (json) console.log(JSON.stringify(data, null, 2))
    else {
      for (const m of data) {
        console.log(`${new Date(m.createdAt).toISOString()} [${m.id}] ${m.authorName}: ${m.body}`)
      }
    }
    return
  }

  if (action === "issues") {
    const query = new URLSearchParams()
    if (values.status) query.set("status", values.status)
    if (values.limit) query.set("limit", values.limit)
    const data = await requireApiParsed(
      state.hostUrl,
      persona.accessToken,
      "GET",
      `/t/${state.tenantID}/social/issues?${query.toString()}`,
      (raw) => {
        if (!isObject(raw)) return undefined
        const rawIssues = prop(raw, "issues")
        if (!Array.isArray(rawIssues)) return undefined
        const out: Array<{
          readonly id: string
          readonly key: string
          readonly status: string
          readonly title: string
        }> = []
        for (const item of rawIssues) {
          if (!isObject(item)) continue
          const id = str(item, "id")
          const key = str(item, "key")
          const status = str(item, "status")
          const title = str(item, "title")
          if (id && key && status && title) out.push({ id, key, status, title })
        }
        return out
      },
    )
    if (json) console.log(JSON.stringify(data, null, 2))
    else {
      for (const iss of data) console.log(`${iss.key} [${iss.status}] (${iss.id}) ${iss.title}`)
    }
    return
  }

  if (action === "issue-create") {
    if (!values.title) throw new Error("Missing --title")
    const proj = values.project ? state.projectsBySlug[values.project] : undefined
    const text = await requireApiVoid(
      state.hostUrl,
      persona.accessToken,
      "POST",
      `/t/${state.tenantID}/social/issues`,
      {
        projectID: proj?.id ?? null,
        keyPrefix: proj?.keyPrefix,
        title: values.title,
        description: values.description ?? "",
        status: values.status ?? "queued",
        priority: values.priority ? Number(values.priority) : 3,
        assigneeID: persona.userID,
      },
    )
    console.log(text)
    return
  }

  if (action === "issue-update") {
    if (!values.id) throw new Error("Missing --id <issueID>")
    const assignee = values.assignee ? state.personas.find((p) => p.handle === values.assignee)?.userID : undefined
    const text = await requireApiVoid(
      state.hostUrl,
      persona.accessToken,
      "PATCH",
      `/t/${state.tenantID}/social/issues/${values.id}`,
      {
        ...(values.status ? { status: values.status } : null),
        ...(values.priority ? { priority: Number(values.priority) } : null),
        ...(assignee ? { assigneeID: assignee } : null),
      },
    )
    console.log(text)
    return
  }

  if (action === "issue-comment") {
    if (!values.id || !values.body) throw new Error("Missing --id and --body")
    const text = await requireApiVoid(
      state.hostUrl,
      persona.accessToken,
      "POST",
      `/t/${state.tenantID}/social/issues/${values.id}/comments`,
      { body: values.body },
    )
    console.log(text)
    return
  }

  throw new Error(`Unknown act subcommand: ${action}`)
}

async function runSimulate(input: {
  readonly target: TargetConfig
  readonly count: number
  readonly intervalMs: number
  readonly durationS: number
  readonly reactive: boolean
}): Promise<void> {
  const state = loadState(input.target.stateFile)
  if (!state) throw new Error(`No staging state found at ${input.target.stateFile}. Run setup first.`)

  const activePersonas = state.personas.slice(0, Math.max(1, Math.min(input.count, state.personas.length)))
  const specByHandle = new Map<string, StudioPersona>(STUDIO_PERSONAS.map((p) => [p.handle, p]))
  const personaIDSet = new Set(activePersonas.map((p) => p.userID))
  const channelSlugByID = new Map(Object.entries(state.channelsBySlug).map(([slug, id]) => [id, slug]))
  const textChannelSlugs = Object.keys(state.channelsBySlug).filter(
    (s) => !["lounge", "playtest-voice", "daily-standup"].includes(s),
  )

  const sockets = new Map<string, WebSocket>()
  const recentMessagesByChannel = new Map<string, Array<string>>()
  const handledHumanMessages = new Set<string>()

  const scheduleReactiveReply = (channelID: string, body: string) => {
    const channelSlug = channelSlugByID.get(channelID) ?? "general"
    const mentioned = activePersonas.filter((p) => body.toLowerCase().includes(`@${p.handle}`))
    const focused = activePersonas.filter((p) => specByHandle.get(p.handle)?.focusChannels.includes(channelSlug))
    const responder = mentioned[0] ?? (focused.length > 0 ? pick(Math.random, focused) : activePersonas[0])
    if (!responder) return
    const spec = specByHandle.get(responder.handle)
    const ws = sockets.get(responder.handle)
    if (!spec || !ws || ws.readyState !== WebSocket.OPEN) return

    const delayMs = 900 + Math.floor(Math.random() * 1400)
    const typingMs = 1200 + Math.floor(Math.random() * 1800)
    setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ type: "typing.set", channelID, typing: true }))
      setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        const reply = pick(Math.random, spec.reactiveReplies)
        ws.send(
          JSON.stringify({
            type: "chat.send",
            channelID,
            body: reply,
            clientMessageID: `sim-reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          }),
        )
        console.log(`[reactive] ${responder.name} replied in #${channelSlug}: ${reply}`)
      }, typingMs)
    }, delayMs)
  }

  console.log(`[simulate] Connecting ${activePersonas.length} live studio personas to ${state.hostUrl}...`)
  for (let i = 0; i < activePersonas.length; i += 1) {
    const p = activePersonas[i]
    if (!p) continue
    const authed = await resolvePersonaAuth(input.target, state, p.handle)
    const isListener = i === 0
    const ws = await connectPersonaSocket({
      hostUrl: state.hostUrl,
      tenantID: state.tenantID,
      token: authed.accessToken,
      mode: input.target.mode,
      onMessage: isListener
        ? (evt) => {
            if (evt.type !== "chat.message" || !evt.message) return
            const msg = evt.message
            const list = recentMessagesByChannel.get(msg.channelID) ?? []
            list.push(msg.id)
            if (list.length > 20) list.shift()
            recentMessagesByChannel.set(msg.channelID, list)

            if (
              input.reactive &&
              msg.authorID &&
              !personaIDSet.has(msg.authorID) &&
              !handledHumanMessages.has(msg.id)
            ) {
              handledHumanMessages.add(msg.id)
              scheduleReactiveReply(msg.channelID, msg.body)
            }
          }
        : undefined,
    })
    sockets.set(p.handle, ws)
    const initialChannel = state.channelsBySlug["general"]
    if (initialChannel) ws.send(JSON.stringify({ type: "cursor.page", page: `channel:${initialChannel}` }))
  }
  console.log(
    `[simulate] ${sockets.size} personas online! (reactive=${input.reactive}, interval=${input.intervalMs}ms, duration=${input.durationS === 0 ? "forever" : `${input.durationS}s`})`,
  )

  const emojis = ["🔥", "👀", "🚀", "👍", "✨", "✅"]
  let running = true
  process.on("SIGINT", () => {
    running = false
  })

  const endAt = input.durationS > 0 ? Date.now() + input.durationS * 1000 : Number.POSITIVE_INFINITY
  while (running && Date.now() < endAt) {
    await Bun.sleep(input.intervalMs)
    if (!running) break
    const actor = pick(Math.random, activePersonas)
    const spec = specByHandle.get(actor.handle)
    const ws = sockets.get(actor.handle)
    if (!spec || !ws || ws.readyState !== WebSocket.OPEN) continue

    const preferred = spec.focusChannels.filter((slug) => state.channelsBySlug[slug])
    const channelSlug = preferred.length > 0 ? pick(Math.random, preferred) : pick(Math.random, textChannelSlugs)
    const channelID = state.channelsBySlug[channelSlug]
    if (!channelID) continue
    const recent = recentMessagesByChannel.get(channelID) ?? []

    if (recent.length > 0 && Math.random() < 0.3) {
      const msgID = pick(Math.random, recent)
      const emoji = pick(Math.random, emojis)
      ws.send(JSON.stringify({ type: "chat.react", channelID, messageID: msgID, emoji }))
      console.log(`[simulate] ${actor.name} reacted ${emoji} in #${channelSlug}`)
      continue
    }

    ws.send(JSON.stringify({ type: "typing.set", channelID, typing: true }))
    await Bun.sleep(1000 + Math.floor(Math.random() * 1400))
    if (!running || ws.readyState !== WebSocket.OPEN) break
    const body = pick(Math.random, spec.reactiveReplies)
    ws.send(
      JSON.stringify({
        type: "chat.send",
        channelID,
        body,
        clientMessageID: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      }),
    )
    console.log(`[simulate] ${actor.name} -> #${channelSlug}: ${body}`)
  }

  for (const ws of sockets.values()) ws.close()
  console.log("[simulate] Disconnected all personas.")
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2)
  const command = rawArgs[0]
  if (!command || command === "-h" || command === "--help" || command === "help") {
    console.log(USAGE)
    return
  }
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    console.log(VERB_HELP[command] ?? USAGE)
    return
  }

  const isProd = rawArgs.includes("--prod")
  const mode: TargetMode = isProd ? "prod" : "local"
  const target = resolveTarget(mode)
  const json = rawArgs.includes("--json")

  if (command === "act") {
    await runAct(target, rawArgs.slice(1), json)
    return
  }

  const { values } = parseArgs({
    args: rawArgs.slice(1),
    allowPositionals: true,
    options: {
      local: { type: "boolean" },
      prod: { type: "boolean" },
      size: { type: "string" },
      seed: { type: "string" },
      "owner-email": { type: "string" },
      "drop-members": { type: "boolean" },
      personas: { type: "string" },
      "interval-ms": { type: "string" },
      "duration-s": { type: "string" },
      "no-reactive": { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const size = parseSeedSize(values.size ?? "medium")
  if (!size) {
    throw new Error(`Invalid --size "${values.size}". Expected small, medium, or large.`)
  }
  const seed = Number(values.seed ?? "42") || 42
  const ownerEmail =
    values["owner-email"] ??
    process.env.BWF_OWNER_EMAIL ??
    (mode === "local" ? "owner@open-games.bwf.example" : "qa-og-owner@bwf.chat")

  if (command === "setup") {
    await runSetup({ target, size, seed, ownerEmail, json })
    return
  }
  if (command === "reset") {
    await runReset({ target, dropMembers: Boolean(values["drop-members"]), json })
    return
  }
  if (command === "recreate") {
    if (existsSync(target.stateFile)) {
      await runReset({ target, dropMembers: Boolean(values["drop-members"]), json: false })
    }
    await runSetup({ target, size, seed, ownerEmail, json })
    return
  }
  if (command === "status") {
    const state = loadState(target.stateFile)
    if (!state) {
      console.log(json ? JSON.stringify({ configured: false, mode }) : `No open-games staging state for ${mode}.`)
      return
    }
    if (json) {
      console.log(
        JSON.stringify(
          {
            configured: true,
            mode: state.mode,
            hostUrl: state.hostUrl,
            tenantID: state.tenantID,
            slug: state.slug,
            inviteUrl: state.inviteUrl,
            personas: state.personas.map((p) => ({ handle: p.handle, name: p.name, email: p.email, userID: p.userID })),
            channels: Object.keys(state.channelsBySlug),
            projects: Object.keys(state.projectsBySlug),
            lastSeed: state.lastSeed,
          },
          null,
          2,
        ),
      )
      return
    }
    console.log(`Space    : ${state.slug} (${state.tenantID}) on ${state.hostUrl}`)
    console.log(`Invite   : ${state.inviteUrl ?? "(none)"}`)
    console.log(`Personas : ${state.personas.map((p) => `${p.handle} <${p.email}>`).join(", ")}`)
    console.log(`Channels : ${Object.keys(state.channelsBySlug).join(", ")}`)
    console.log(`Projects : ${Object.keys(state.projectsBySlug).join(", ")}`)
    if (state.lastSeed) {
      console.log(`LastSeed : size=${state.lastSeed.size} seed=${state.lastSeed.seed} at ${state.lastSeed.seededAt}`)
    }
    return
  }
  if (command === "simulate") {
    await runSimulate({
      target,
      count: Number(values.personas ?? "6") || 6,
      intervalMs: Number(values["interval-ms"] ?? "4500") || 4500,
      durationS: values["duration-s"] !== undefined ? Number(values["duration-s"]) : 120,
      reactive: !values["no-reactive"],
    })
    return
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
