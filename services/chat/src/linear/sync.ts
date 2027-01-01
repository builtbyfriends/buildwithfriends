export * as LinearSync from "./sync.js"

import type { Issue } from "@bwf/schema/issue"
import type { Linear } from "@bwf/schema/linear"
import type { Project } from "@bwf/schema/project"
import type { Schema } from "effect"
import { FractionalIndex } from "@bwf/core/issue/fractional-index"
import { IssueStore } from "../issue/store.js"
import { ProjectIcon } from "@bwf/core/project/icon"
import type { SocialEngine } from "@bwf/core/social/engine"
import { LinearClient } from "./client.js"
import { LinearDocuments } from "./documents.js"
import { LinearMap } from "./map.js"
import { LinearRemote } from "./remote.js"
import { LinearStore } from "./store.js"

export interface Member {
  readonly id: string
  readonly email: string
  readonly name: string
}

/** The members and projects of the space, which live outside of its social database. */
export interface Directory {
  readonly members: () => Promise<ReadonlyArray<Member>>
  readonly projects: () => Promise<ReadonlyArray<Project.Info>>
  readonly createProject: (input: ProjectValues & WithIcon) => Promise<Project.Info>
  readonly updateProject: (id: string, input: ProjectValues & WithIcon) => Promise<void>
}

export interface ProjectValues {
  readonly name: string
  readonly status: Project.Status
  readonly summary: string
}

type WithIcon = { readonly icon: string }

export interface Host {
  readonly sql: SocialEngine.SqlStorageAdapter
  readonly endpoint: LinearClient.Endpoint
  readonly clientID: string | undefined
  readonly clientSecret?: string | undefined
  readonly directory: Directory
  /** Kept between syncs while the space is awake. */
  readonly memory: Memory
  /** Whether anyone has the space open. */
  readonly online: () => boolean
  readonly issuesChanged: () => void
  readonly projectsChanged: () => void
  readonly documentsChanged: (projectID: string) => void
  readonly statusChanged: () => void
}

export interface Memory {
  catalog?: Catalog | undefined
  documentsReadAt?: number | undefined
  running?: Promise<void> | undefined
  refreshing?: Promise<string> | undefined
  readonly openedAt: Map<string, number>
}

interface Catalog {
  readonly readAt: number
  readonly states: ReadonlyArray<LinearMap.State>
  readonly projectStatuses: ReadonlyArray<LinearMap.State>
}

interface Run {
  readonly host: Host
  readonly teamID: string
  readonly deadline: number
}

const MINUTE = 60_000
/** Work done before other alarms of the space get their turn. */
const SLICE = 5_000
const ONLINE_EVERY = 20_000
const OFFLINE_EVERY = 15 * MINUTE
const CATALOG_EVERY = MINUTE
const DOCUMENTS_EVERY = MINUTE
const MEMBERS_EVERY = 15 * MINUTE
const SAME_ISSUE_EVERY = 30_000
/** A comment this new may be missing from Linear's answer without having been deleted. */
const JUST_SENT = 10_000
/** How far back each look at Linear reaches, for changes that show up there late. */
const OVERLAP = MINUTE

const SIGNED_AS = " in Build with Friends:\n\n"

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

function live(sql: SocialEngine.SqlStorageAdapter): LinearStore.Connection {
  const connection = LinearStore.connection(sql)
  if (!connection) throw new Gone()
  return connection
}

/** The person disconnected while a sync was waiting for Linear. */
class Gone extends Error {
  readonly _tag = "LinearSyncGone"
}

function isGone(error: unknown): error is Gone {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "LinearSyncGone"
}

async function authorization(host: Host): Promise<string> {
  const connection = live(host.sql)
  if (!connection.refreshToken || !host.clientID) return connection.authorization
  if (connection.expiresAt === undefined || connection.expiresAt > Date.now() + 5 * MINUTE) {
    return connection.authorization
  }
  if (host.memory.refreshing) return host.memory.refreshing
  const refreshToken = connection.refreshToken
  const clientID = host.clientID
  const pending = (async () => {
    const tokens = await LinearClient.requestTokens(host.endpoint, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientID,
      ...(host.clientSecret ? { client_secret: host.clientSecret } : null),
    })
    LinearStore.patch(host.sql, { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken })
    return tokens.authorization
  })().finally(() => {
    if (host.memory.refreshing === pending) host.memory.refreshing = undefined
  })
  host.memory.refreshing = pending
  return pending
}

async function ask<S extends Schema.Top & { readonly DecodingServices: never }>(
  host: Host,
  question: { readonly document: string; readonly data: S },
  variables: Readonly<Record<string, LinearClient.GraphQLValue>> = {},
): Promise<S["Type"]> {
  const answer = await LinearClient.query(
    host.endpoint,
    await authorization(host),
    question.data,
    question.document,
    variables,
  )
  live(host.sql)
  return answer
}

export function account(host: Pick<Host, "endpoint">, credentials: string) {
  return LinearClient.query(host.endpoint, credentials, LinearRemote.account.data, LinearRemote.account.document)
}

/** Keeps the credentials after checking them. A space that was signed out of the same workspace goes on as before. */
export async function signIn(
  host: Host,
  credentials: LinearClient.Credentials,
  userID: string,
  now: number,
): Promise<void> {
  const found = await account(host, credentials.authorization)
  const isKey = !credentials.authorization.startsWith("Bearer ")
  const auth = {
    authorization: credentials.authorization,
    refreshToken: credentials.refreshToken,
    expiresAt: credentials.expiresAt,
    keyOwner: isKey ? userID : undefined,
    workspaceID: found.organization.id,
    workspace: found.organization.name,
    workspaceURL: `https://linear.app/${found.organization.urlKey}`,
    problem: undefined,
    failures: 0,
  }
  const current = LinearStore.connection(host.sql)
  if (current?.team && current.workspaceID === auth.workspaceID) {
    const importing = current.importAfter !== undefined || current.lastSyncedAt === undefined
    LinearStore.patch(host.sql, { ...auth, state: importing ? "importing" : "connected", nextAt: now })
    host.statusChanged()
    return
  }
  LinearStore.saveConnection(host.sql, {
    ...auth,
    state: "choosing_team",
    connectedAt: now,
    sendExisting: false,
    imported: 0,
    total: 0,
    pulledAt: 0,
    pushedSeq: 0,
    projectsChanged: true,
    membersReadAt: 0,
    opened: [],
  })
  host.statusChanged()
}

export async function teams(host: Host): Promise<ReadonlyArray<Linear.Team>> {
  const found = await ask(host, LinearRemote.account)
  return found.teams.nodes.toSorted((a, b) => b.issueCount - a.issueCount)
}

export async function chooseTeam(host: Host, teamID: string, now: number): Promise<boolean> {
  const team = (await teams(host)).find((item) => item.id === teamID)
  if (!team) return false
  LinearStore.keepLinksOf(host.sql, team.id)
  host.memory.catalog = undefined
  forgetDocuments(host)
  LinearStore.patch(host.sql, {
    state: "importing",
    team: { id: team.id, key: team.key, name: team.name },
    connectedAt: now,
    importAfter: undefined,
    importOrder: undefined,
    imported: 0,
    total: team.issueCount,
    pulledAt: now,
    pushedSeq: 0,
    projectsChanged: true,
    membersReadAt: 0,
    opened: [],
    lastSyncedAt: undefined,
    refused: undefined,
    problem: undefined,
    nextAt: now,
  })
  host.statusChanged()
  return true
}

/** The copies of Linear's documents go when nothing keeps them up to date any more. */
export function forgetDocuments(host: Host): void {
  host.memory.documentsReadAt = undefined
  for (const projectID of LinearDocuments.clear(host.sql)) host.documentsChanged(projectID)
}

/** Asks for a sync soon. Gives back whether there is anything to sync with. */
export function wake(sql: SocialEngine.SqlStorageAdapter, at: number): boolean {
  const connection = LinearStore.connection(sql)
  if (!connection?.team || connection.state === "signed_out") return false
  if (connection.nextAt !== undefined && connection.nextAt <= at) return true
  // A pause that Linear asked for, or that follows failures, is not cut short by every edit.
  if (connection.failures > 0) return true
  LinearStore.patch(sql, { nextAt: at })
  return true
}

/** Asks for a fresh look at one issue that someone opened. */
export function opened(sql: SocialEngine.SqlStorageAdapter, memory: Memory, issueID: string, now: number): boolean {
  if (now - (memory.openedAt.get(issueID) ?? 0) < SAME_ISSUE_EVERY) return false
  const connection = LinearStore.connection(sql)
  if (connection?.state !== "connected" || connection.opened.includes(issueID)) return false
  if (!LinearStore.byLocal(sql, "issue", issueID)?.base) return false
  memory.openedAt.set(issueID, now)
  LinearStore.patch(sql, { opened: [...connection.opened.slice(-20), issueID] })
  return wake(sql, now)
}

/** Does one slice of work and sets when the next one is due. Two never run at once, and it never throws. */
export async function run(host: Host): Promise<void> {
  if (host.memory.running) return host.memory.running
  host.memory.running = slice(host).finally(() => {
    host.memory.running = undefined
  })
  return host.memory.running
}

async function slice(host: Host): Promise<void> {
  const connection = LinearStore.connection(host.sql)
  if (!connection?.team || connection.state === "signed_out") return
  const started = Date.now()
  if (connection.nextAt !== undefined && connection.nextAt > started) return
  const task: Run = { host, teamID: connection.team.id, deadline: started + SLICE }
  try {
    const finished = connection.state === "importing" ? await importIssues(task) : await exchange(task, started)
    const after = live(host.sql)
    const waiting =
      !finished || after.projectsChanged || after.opened.length > 0 || after.pushedSeq < IssueStore.getHeadSeq(host.sql)
    LinearStore.patch(host.sql, {
      failures: 0,
      problem: undefined,
      nextAt: Date.now() + (waiting ? 100 : host.online() ? ONLINE_EVERY : OFFLINE_EVERY),
      ...(finished ? { lastSyncedAt: Date.now() } : null),
    })
    if (
      after.state !== connection.state ||
      after.pushedSeq !== connection.pushedSeq ||
      connection.problem ||
      !finished
    ) {
      host.statusChanged()
    }
  } catch (error) {
    if (isGone(error) || !LinearStore.connection(host.sql)) return
    fail(host, error)
  }
}

function fail(host: Host, error: unknown): void {
  const known = LinearClient.isLinearError(error) ? error : undefined
  if (!known) console.error("Linear sync failed", error)
  if (known?.problem === "signed_out") {
    LinearStore.patch(host.sql, { state: "signed_out", problem: known.message, nextAt: undefined })
    host.statusChanged()
    return
  }
  const failures = live(host.sql).failures + 1
  const pause = Math.min(OFFLINE_EVERY, 5_000 * 2 ** Math.min(failures, 10))
  LinearStore.patch(host.sql, {
    failures,
    problem: known?.message ?? "The last sync stopped with an error. It will be tried again.",
    nextAt: Math.max(Date.now() + pause, known?.retryAt ?? 0),
  })
  host.statusChanged()
}

async function importIssues(run: Run): Promise<boolean> {
  const { host } = run
  await readCatalog(run)
  await pushProjects(run)
  while (Date.now() < run.deadline) {
    const { issues } = await ask(host, LinearRemote.importPage, {
      teamID: run.teamID,
      after: live(host.sql).importAfter ?? null,
    })
    await knowAll(run, issues.nodes)
    for (const node of issues.nodes) receiveIssue(run, node)
    for (const node of issues.nodes) await receiveAllComments(run, node)
    const imported = live(host.sql).imported + issues.nodes.length
    const importAfter = issues.pageInfo.hasNextPage ? (issues.pageInfo.endCursor ?? undefined) : undefined
    LinearStore.patch(host.sql, { imported, importAfter })
    host.issuesChanged()
    host.statusChanged()
    if (importAfter !== undefined) continue
    linkParents(host)
    host.issuesChanged()
    LinearStore.patch(host.sql, { state: "connected", total: imported, importOrder: undefined })
    return true
  }
  return false
}

/** Sends what changed here, then takes what changed there. */
async function exchange(run: Run, started: number): Promise<boolean> {
  const { host } = run
  if (!host.memory.catalog || started - host.memory.catalog.readAt > CATALOG_EVERY) await readCatalog(run)
  await pushProjects(run)
  if (!(await pushIssues(run))) return false

  const opened = live(host.sql).opened
  for (const id of opened) {
    await refreshIssue(run, id)
    LinearStore.patch(host.sql, { opened: live(host.sql).opened.filter((item) => item !== id) })
  }

  const since = new Date(live(host.sql).pulledAt - OVERLAP).toISOString()
  const before = IssueStore.getHeadSeq(host.sql)
  let after: string | null = null
  do {
    const page: (typeof LinearRemote.changes.data)["Type"] = await ask(host, LinearRemote.changes, {
      teamID: run.teamID,
      since,
      after,
    })
    await knowAll(run, page.issues.nodes)
    for (const node of page.issues.nodes) receiveIssue(run, node)
    after = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null
  } while (after !== null)
  linkParents(host)
  do {
    const page: (typeof LinearRemote.changedComments.data)["Type"] = await ask(host, LinearRemote.changedComments, {
      teamID: run.teamID,
      since,
      after,
    })
    for (const node of page.comments.nodes) receiveComment(host, node)
    after = page.comments.pageInfo.hasNextPage ? page.comments.pageInfo.endCursor : null
  } while (after !== null)
  LinearStore.patch(host.sql, { pulledAt: started })
  if (IssueStore.getHeadSeq(host.sql) > before) host.issuesChanged()
  if (started - (host.memory.documentsReadAt ?? 0) <= DOCUMENTS_EVERY) return true
  return readDocuments(run)
}

// What people wrote about the projects: their descriptions and updates, documents, and links. It is only read, and
// changes only in Linear.

const HEALTH: Readonly<Record<string, string>> = { onTrack: "On track", atRisk: "At risk", offTrack: "Off track" }

/** Linear writes a part that folds as `+++ Title`, which means nothing anywhere else. */
function unfolded(text: string): string {
  return text
    .replaceAll(/^\s*\+{3} +(.+)$/gmu, "\n**$1**\n")
    .replaceAll(/^\s*\+{3}\s*$/gmu, "")
    .trim()
}

function updateText(update: LinearRemote.Update): string {
  const day = new Date(update.createdAt).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" })
  const about = [day, HEALTH[update.health], update.user?.displayName]
  return `### ${about.filter(Boolean).join(" · ")}\n\n${unfolded(update.body)}`
}

function newest(times: ReadonlyArray<string>): number {
  return Math.max(...times.map((time) => Date.parse(time)))
}

function projectHeads(projectID: string, node: LinearRemote.ProjectTexts): ReadonlyArray<LinearDocuments.Head> {
  const overview = node.documentContent && {
    id: `overview-${node.id}`,
    projectID,
    kind: "overview" as const,
    title: "Project description",
    url: node.url,
    updatedAt: newest([node.documentContent.updatedAt]),
    version: node.documentContent.updatedAt,
  }
  const updates = node.projectUpdates.nodes.length > 0 && {
    id: `updates-${node.id}`,
    projectID,
    kind: "updates" as const,
    title: "Project updates",
    url: `${node.url}/updates`,
    updatedAt: newest(node.projectUpdates.nodes.map((update) => update.updatedAt)),
    version: JSON.stringify(node.projectUpdates.nodes),
  }
  const links = node.externalLinks.nodes.map((link) => ({
    id: link.id,
    projectID,
    kind: "link" as const,
    title: link.label,
    url: link.url,
    updatedAt: newest([link.updatedAt]),
    version: link.updatedAt,
  }))
  return [...(overview ? [overview] : []), ...(updates ? [updates] : []), ...links]
}

function documentHead(
  sql: SocialEngine.SqlStorageAdapter,
  node: LinearRemote.Document,
): LinearDocuments.Head | undefined {
  const owner = node.project || node.issue ? node : node.parentDocument
  const projectID = here(sql, "project", (owner?.project ?? owner?.issue?.project)?.id)
  if (!projectID) return undefined
  return {
    id: node.id,
    projectID,
    kind: "document",
    title: node.title.trim() || "Untitled",
    issueKey: owner?.issue?.identifier,
    url: node.url,
    updatedAt: newest([node.updatedAt]),
    version: node.updatedAt,
  }
}

async function documentHeads(run: Run): Promise<ReadonlyArray<LinearDocuments.Head>> {
  const { host, teamID } = run
  const heads: Array<LinearDocuments.Head> = []
  let after: string | null = null
  do {
    const { projects }: (typeof LinearRemote.projectTexts.data)["Type"] = await ask(host, LinearRemote.projectTexts, {
      teamID,
      after,
    })
    for (const node of projects.nodes) {
      const projectID = here(host.sql, "project", node.id)
      if (projectID) heads.push(...projectHeads(projectID, node))
    }
    after = projects.pageInfo.hasNextPage ? projects.pageInfo.endCursor : null
  } while (after !== null)
  do {
    const { documents }: (typeof LinearRemote.documents.data)["Type"] = await ask(host, LinearRemote.documents, {
      teamID,
      after,
    })
    heads.push(...documents.nodes.flatMap((node) => documentHead(host.sql, node) ?? []))
    after = documents.pageInfo.hasNextPage ? documents.pageInfo.endCursor : null
  } while (after !== null)
  return heads
}

/** Gives back whether everything was read. What is missing comes with the next slice of work. */
async function readDocuments(run: Run): Promise<boolean> {
  const { host } = run
  const heads = await documentHeads(run)
  const known = new Map(LinearDocuments.heads(host.sql).map((head) => [head.id, head]))
  const changed = heads.filter((head) => !same(known.get(head.id), head))
  const touched = new Set<string>()
  const save = (head: LinearDocuments.Head, text: string) => {
    LinearDocuments.save(host.sql, head, text)
    touched.add(head.projectID)
    const before = known.get(head.id)
    if (before) touched.add(before.projectID)
  }
  const gone = new Set(known.keys())
  for (const head of heads) gone.delete(head.id)
  for (const id of gone) {
    LinearDocuments.remove(host.sql, id)
    const prev = known.get(id)
    if (prev) touched.add(prev.projectID)
  }

  for (const head of changed) if (head.kind === "link") save(head, "")
  const documents = changed.filter((head) => head.kind === "document")
  const ofProjects = changed.filter((head) => head.kind === "overview" || head.kind === "updates")
  let finished = true
  for (let at = 0; at < documents.length; at += 20) {
    finished = Date.now() < run.deadline
    if (!finished) break
    const some = documents.slice(at, at + 20)
    const texts = await ask(host, LinearRemote.documentTexts, { ids: some.map((head) => head.id) })
    const byID = new Map(texts.documents.nodes.map((node) => [node.id, node.content ?? ""]))
    for (const head of some) save(head, unfolded(byID.get(head.id) ?? ""))
  }
  for (const head of ofProjects) {
    finished = finished && Date.now() < run.deadline
    if (!finished) break
    const { project } = await ask(host, LinearRemote.projectText, { id: head.id.slice(head.kind.length + 1) })
    const updates = project.projectUpdates.nodes.map(updateText).join("\n\n")
    save(head, head.kind === "overview" ? unfolded(project.content ?? "") : updates)
  }
  if (finished) host.memory.documentsReadAt = Date.now()
  for (const projectID of touched) host.documentsChanged(projectID)
  return finished
}

// Names that issues refer to: states, labels, projects and people.

async function readCatalog(run: Run): Promise<void> {
  const { host, teamID } = run
  const first = await ask(host, LinearRemote.catalog, { team: teamID, teamID })
  const labels = [...first.issueLabels.nodes]
  let labelPage = first.issueLabels.pageInfo
  while (labelPage.hasNextPage) {
    const more: (typeof LinearRemote.moreLabels.data)["Type"] = await ask(host, LinearRemote.moreLabels, {
      teamID,
      after: labelPage.endCursor,
    })
    labels.push(...more.issueLabels.nodes)
    labelPage = more.issueLabels.pageInfo
  }
  const projects = [...first.projects.nodes]
  let projectPage = first.projects.pageInfo
  while (projectPage.hasNextPage) {
    const more: (typeof LinearRemote.moreProjects.data)["Type"] = await ask(host, LinearRemote.moreProjects, {
      teamID,
      after: projectPage.endCursor,
    })
    projects.push(...more.projects.nodes)
    projectPage = more.projects.pageInfo
  }
  const users = [...first.users.nodes]
  let userPage = first.users.pageInfo
  while (userPage.hasNextPage) {
    const more: (typeof LinearRemote.moreUsers.data)["Type"] = await ask(host, LinearRemote.moreUsers, {
      after: userPage.endCursor,
    })
    users.push(...more.users.nodes)
    userPage = more.users.pageInfo
  }

  host.memory.catalog = {
    readAt: Date.now(),
    states: first.team.states.nodes,
    projectStatuses: first.projectStatuses.nodes,
  }
  const connection = live(host.sql)
  if (connection.team?.key !== first.team.key || connection.team.name !== first.team.name) {
    LinearStore.patch(host.sql, { team: { id: teamID, key: first.team.key, name: first.team.name } })
    host.statusChanged()
  }
  if (connection.state === "importing") {
    LinearStore.patch(host.sql, { total: Math.max(first.team.issueCount, connection.imported) })
  }
  const newest = first.newest.nodes[0]?.identifier.split("-").at(-1)
  IssueStore.reserveKeys(host.sql, first.team.key, Number(newest ?? 0))

  const before = IssueStore.getHeadSeq(host.sql)
  receiveLabels(host, labels)
  await receiveUsers(host, users)
  if (IssueStore.getHeadSeq(host.sql) > before) host.issuesChanged()
  await receiveProjects(run, projects)
}

/** Reads the names again when an issue refers to one that is newer than what is known. */
async function knowAll(run: Run, nodes: ReadonlyArray<LinearRemote.Issue>): Promise<void> {
  const { sql } = run.host
  const unknown = nodes.some(
    (node) =>
      node.labels.nodes.some((label) => !LinearStore.byRemote(sql, "label", label.id)) ||
      (node.project !== null && !LinearStore.byRemote(sql, "project", node.project.id)),
  )
  if (unknown && Date.now() - (run.host.memory.catalog?.readAt ?? 0) > 10_000) await readCatalog(run)
}

async function receiveUsers(host: Host, users: ReadonlyArray<LinearRemote.User>): Promise<void> {
  if (Date.now() - live(host.sql).membersReadAt < MEMBERS_EVERY) return
  const members = await host.directory.members()
  LinearStore.patch(host.sql, { membersReadAt: Date.now() })
  const byEmail = new Map(members.map((member) => [member.email.toLowerCase(), member]))
  const known = new Map(LinearStore.links(host.sql, "user").map((link) => [link.remoteID, link.localID]))
  for (const user of users) {
    const member = user.email ? byEmail.get(user.email.toLowerCase()) : undefined
    if (known.get(user.id) === member?.id) continue
    if (!member) {
      LinearStore.removeLink(host.sql, "user", user.id)
      continue
    }
    LinearStore.saveLink(host.sql, {
      kind: "user",
      remoteID: user.id,
      localID: member.id,
      base: { remote: user.name, local: member.name },
    })
    // Issues that came in before this person joined the space.
    for (const link of LinearStore.links(host.sql, "issue")) {
      if (link.deleted || link.base?.remote.assigneeID !== user.id || link.base.local.assigneeID !== null) continue
      const issue = IssueStore.getIssue(host.sql, link.localID)
      if (!issue || issue.assigneeID !== undefined) continue
      IssueStore.updateIssue(host.sql, issue.id, { assigneeID: member.id, now: issue.updatedAt })
      LinearStore.saveLink(host.sql, {
        ...link,
        base: { ...link.base, local: { ...link.base.local, assigneeID: member.id } },
      })
    }
  }
}

function receiveLabels(host: Host, all: ReadonlyArray<LinearRemote.Label>): void {
  const { sql } = host
  const usable = all.filter((label) => label.retiredBy === null)
  for (const node of usable.filter((label) => label.isGroup)) {
    const link = LinearStore.byRemote(sql, "label_group", node.id)
    if (link) continue
    const existing = IssueStore.listLabelGroups(sql).find(
      (group) => group.name.toLowerCase() === node.name.toLowerCase(),
    )
    const createdGroup = existing ? undefined : IssueStore.createLabelGroup(sql, { name: node.name, exclusive: true })
    const group = existing ?? (createdGroup?.ok ? createdGroup.group : undefined)
    if (!group) continue
    LinearStore.saveLink(sql, {
      kind: "label_group",
      remoteID: node.id,
      localID: group.id,
      base: { remote: node.name, local: group.name },
    })
  }

  for (const node of usable.filter((label) => !label.isGroup)) receiveLabel(host, node)

  const present = new Set(usable.map((label) => label.id))
  for (const link of LinearStore.links(sql, "label")) {
    if (link.deleted || present.has(link.remoteID)) continue
    LinearStore.markDeleted(sql, "label", link.remoteID, Date.now())
    if (LinearStore.byLocal(sql, "label", link.localID)?.deleted) IssueStore.deleteLabel(sql, link.localID)
  }
  for (const link of LinearStore.links(sql, "label_group")) {
    if (link.deleted || present.has(link.remoteID)) continue
    LinearStore.markDeleted(sql, "label_group", link.remoteID, Date.now())
    IssueStore.deleteLabelGroup(sql, link.localID)
  }
}

function receiveLabel(host: Host, node: LinearRemote.Label): void {
  const { sql } = host
  const link = LinearStore.byRemote(sql, "label", node.id)
  const remote = { name: node.name, color: node.color, groupID: node.parent?.id ?? null }
  const group = node.parent ? LinearStore.byRemote(sql, "label_group", node.parent.id) : undefined
  const groupID = group && !group.deleted ? group.localID : null
  if (link?.deleted) return
  const labels = IssueStore.listLabels(sql)
  if (link?.base) {
    if (same(link.base.remote, remote)) return
    const current = labels.find((label) => label.id === link.localID)
    // It was deleted here, which is on its way to Linear.
    if (!current) return
    const taken = labels.some(
      (label) => label.id !== current.id && label.name.toLowerCase() === node.name.toLowerCase(),
    )
    IssueStore.updateLabel(sql, current.id, {
      ...(link.base.remote.name === remote.name || taken ? null : { name: remote.name }),
      ...(link.base.remote.color === remote.color ? null : { color: remote.color }),
      ...(link.base.remote.groupID === remote.groupID ? null : { groupID }),
    })
    saveLabel(sql, node, current.id)
    return
  }
  const match = labels.find((label) => label.name.toLowerCase() === node.name.toLowerCase())
  // Groups in Linear can hold labels of the same name, and names are unique here.
  const elsewhere = match && LinearStore.byLocal(sql, "label", match.id)
  const clash = match && elsewhere && !elsewhere.deleted && (match.groupID ?? null) !== groupID
  if (match && !clash) {
    saveLabel(sql, node, match.id)
    return
  }
  const groupName = IssueStore.listLabelGroups(sql).find((item) => item.id === groupID)?.name
  const made = IssueStore.createLabel(sql, {
    name: clash ? `${groupName ?? "Other"}: ${node.name}` : node.name,
    color: node.color,
    groupID,
  })
  if (made.ok) saveLabel(sql, node, made.label.id)
}

function saveLabel(sql: SocialEngine.SqlStorageAdapter, node: LinearRemote.Label, localID: string): void {
  const label = IssueStore.listLabels(sql).find((item) => item.id === localID)
  if (!label) return
  LinearStore.saveLink(sql, {
    kind: "label",
    remoteID: node.id,
    localID,
    base: {
      remote: { name: node.name, color: node.color, groupID: node.parent?.id ?? null },
      local: { name: label.name, color: label.color, groupID: label.groupID ?? null },
      ownedByTeam: node.team !== null,
    },
  })
}

function projectValues(project: Project.Info): ProjectValues {
  return { name: project.name, status: project.status ?? "in_progress", summary: project.summary ?? "" }
}

async function receiveProjects(run: Run, nodes: ReadonlyArray<LinearRemote.Project>): Promise<void> {
  const { host } = run
  const { sql } = host
  const changed = nodes.filter((node) => {
    const link = LinearStore.byRemote(sql, "project", node.id)
    return !link?.deleted && !same(link?.base?.remote, remoteProject(node))
  })
  if (changed.length === 0) return
  const projects = await host.directory.projects()
  const linked = new Set(LinearStore.links(sql, "project").map((link) => link.localID))
  const icons = [...projects.map((project) => project.icon), ...nodes.map((node) => LinearMap.projectIcon(node.icon))]
  const randomIcon = () => {
    const icon = ProjectIcon.random(icons)
    icons.push(icon)
    return icon
  }
  for (const node of changed) {
    const link = LinearStore.byRemote(sql, "project", node.id)
    const remote = remoteProject(node)
    if (!link?.base) {
      const match = projects.find(
        (project) =>
          !linked.has(project.id) &&
          project.coordinatorSessionID !== undefined &&
          project.name.trim().toLowerCase() === node.name.trim().toLowerCase(),
      )
      const project =
        match ??
        (await host.directory.createProject({
          name: node.name,
          status: LinearMap.projectStatus(node.status.type),
          summary: node.description,
          icon: LinearMap.projectIcon(node.icon) ?? randomIcon(),
        }))
      const icon = LinearMap.projectIcon(node.icon) ?? project.icon ?? randomIcon()
      if (icon !== project.icon) {
        await host.directory.updateProject(project.id, { ...projectValues(project), icon })
        host.projectsChanged()
      }
      linked.add(project.id)
      saveProject(sql, node, projectValues(project), project.id)
      if (!match) host.projectsChanged()
      continue
    }
    const current = projects.find((project) => project.id === link.localID)
    if (!current) continue
    const local = projectValues(current)
    const before = link.base.remote
    const next: ProjectValues = {
      name: before.name === remote.name ? local.name : remote.name,
      status: before.status === remote.status ? local.status : LinearMap.projectStatus(node.status.type),
      summary: before.summary === remote.summary ? local.summary : remote.summary,
    }
    // A random icon stays until Linear has one that matches, and a matching one goes when Linear no longer has it.
    const kept = before.icon !== undefined && !LinearMap.projectIcon(before.icon) ? current.icon : undefined
    const icon =
      before.icon === remote.icon && current.icon
        ? current.icon
        : (LinearMap.projectIcon(remote.icon) ?? kept ?? randomIcon())
    if (!same(next, local) || icon !== current.icon) {
      await host.directory.updateProject(current.id, { ...next, icon })
      host.projectsChanged()
    }
    // What was not taken from Linear may be a change made here that still has to be sent.
    const base = link.base.local
    saveProject(
      sql,
      node,
      {
        name: before.name === remote.name ? base.name : next.name,
        status: before.status === remote.status ? base.status : next.status,
        summary: before.summary === remote.summary ? base.summary : next.summary,
      },
      current.id,
    )
  }
}

function remoteProject(node: LinearRemote.Project) {
  return { name: node.name, status: node.status.id, summary: node.description, icon: node.icon }
}

function saveProject(
  sql: SocialEngine.SqlStorageAdapter,
  node: LinearRemote.Project,
  local: { readonly name: string; readonly status: string; readonly summary: string },
  localID: string,
): void {
  LinearStore.saveLink(sql, {
    kind: "project",
    remoteID: node.id,
    localID,
    base: { remote: remoteProject(node), local },
  })
}

async function pushProjects(run: Run): Promise<void> {
  const { host } = run
  const { sql } = host
  const connection = live(sql)
  if (!connection.projectsChanged) return
  LinearStore.patch(sql, { projectsChanged: false })
  try {
    const projects = await host.directory.projects()
    const present = new Set<string>(projects.map((project) => project.id))
    for (const link of LinearStore.links(sql, "project")) {
      // Deleting a project here leaves it in Linear, with its issues in it.
      if (!link.deleted && !present.has(link.localID))
        LinearStore.markDeleted(sql, "project", link.remoteID, Date.now())
    }
    for (const project of projects) {
      const link = LinearStore.byLocal(sql, "project", project.id)
      if (!link) {
        if (project.createdAt >= connection.connectedAt || connection.sendExisting) await sendNewProject(run, project)
        continue
      }
      if (link.deleted || !link.base) continue
      const local = projectValues(project)
      if (same(local, link.base.local)) continue
      const statuses = host.memory.catalog?.projectStatuses ?? []
      const current = statuses.find((item) => item.id === link.base?.remote.status)
      const next =
        local.status === link.base.local.status
          ? undefined
          : LinearMap.projectStatusFor(statuses, local.status, current)
      await attempt(host, project.id, project.name, async () => {
        const { result } = await ask(host, LinearRemote.updateProject, {
          id: link.remoteID,
          input: {
            ...(local.name === link.base?.local.name ? null : { name: local.name }),
            ...(local.summary === link.base?.local.summary ? null : { description: local.summary.slice(0, 255) }),
            ...(next ? { statusId: next.id } : null),
          },
        })
        LinearStore.saveLink(sql, {
          ...link,
          base: { remote: { ...remoteProject(result.project), icon: link.base?.remote.icon }, local },
        })
      })
    }
  } catch (error) {
    if (LinearStore.connection(sql)) LinearStore.patch(sql, { projectsChanged: true })
    throw error
  }
}

async function sendNewProject(run: Run, project: Project.Info): Promise<void> {
  const { host } = run
  const local = projectValues(project)
  const status = LinearMap.projectStatusFor(host.memory.catalog?.projectStatuses ?? [], local.status, undefined)
  await attempt(host, project.id, project.name, async () => {
    const { result } = await ask(host, LinearRemote.createProject, {
      input: {
        name: local.name,
        description: local.summary.slice(0, 255),
        teamIds: [run.teamID],
        ...(status ? { statusId: status.id } : null),
      },
    })
    saveProject(host.sql, result.project, local, project.id)
  })
}

// Issues and comments coming in.

type Fields = LinearStore.IssueBase["local"]
type Field = keyof Fields
const FIELDS: ReadonlyArray<Field> = [
  "title",
  "description",
  "status",
  "priority",
  "assigneeID",
  "parentID",
  "projectID",
  "labelIDs",
  "prURL",
  "archived",
]

function localFields(issue: Issue.Info): Fields {
  return {
    title: issue.title,
    description: issue.description,
    status: issue.status,
    priority: issue.priority,
    assigneeID: issue.assigneeID ?? null,
    parentID: issue.parentIssueID ?? null,
    projectID: issue.projectID ?? null,
    labelIDs: issue.labelIDs.toSorted(),
    prURL: issue.prURL ?? null,
    archived: issue.archivedAt !== undefined,
  }
}

function remoteFields(node: LinearRemote.Issue, teamID: string): LinearStore.IssueBase["remote"] {
  return {
    title: node.title,
    description: node.description ?? "",
    status: node.state.id,
    priority: node.priority,
    assigneeID: node.assignee?.id ?? null,
    parentID: node.parent?.id ?? null,
    projectID: node.project?.id ?? null,
    labelIDs: node.labels.nodes.map((label) => label.id).toSorted(),
    prURL: LinearMap.pullRequest(node.attachments.nodes.map((item) => item.url)) ?? null,
    // An issue that moved to another team is out of sight too.
    archived: node.archivedAt !== null || node.trashed === true || node.team.id !== teamID,
  }
}

function here(
  sql: SocialEngine.SqlStorageAdapter,
  kind: LinearStore.Kind,
  remoteID: string | undefined,
): string | null {
  if (remoteID === undefined) return null
  const link = LinearStore.byRemote(sql, kind, remoteID)
  return link && !link.deleted ? link.localID : null
}

/** An issue of Linear as it would be here. */
function translated(sql: SocialEngine.SqlStorageAdapter, node: LinearRemote.Issue, teamID: string): Fields {
  const remote = remoteFields(node, teamID)
  return {
    title: node.title,
    description: remote.description,
    status: LinearMap.issueStatus(node.state),
    priority: IssueStore.normalizePriority(node.priority) ?? 0,
    assigneeID: here(sql, "user", node.assignee?.id),
    parentID: here(sql, "issue", node.parent?.id),
    projectID: here(sql, "project", node.project?.id),
    labelIDs: [...new Set(remote.labelIDs.flatMap((id) => here(sql, "label", id) ?? []))].toSorted(),
    prURL: remote.prURL,
    archived: remote.archived,
  }
}

function toUpdate(fields: Partial<Fields>, node: LinearRemote.Issue) {
  const { parentID, archived, ...rest } = fields
  return {
    ...rest,
    ...(parentID === undefined ? null : { parentIssueID: parentID }),
    ...(archived === undefined
      ? null
      : { archivedAt: archived ? Date.parse(node.archivedAt ?? node.updatedAt) : null }),
    now: Date.parse(node.updatedAt),
  }
}

/**
 * Takes an issue as Linear has it now. `sent` names the fields that were just written there, with what was sent, so
 * that they count as agreed on although Linear may write them in its own way.
 */
function receiveIssue(
  run: Run,
  node: LinearRemote.Issue,
  sent?: { readonly fields: ReadonlyArray<Field>; readonly values: Fields },
): void {
  const { sql } = run.host
  const remote = remoteFields(node, run.teamID)
  const incoming = translated(sql, node, run.teamID)
  const link = LinearStore.byRemote(sql, "issue", node.id)
  if (link?.deleted) return
  if (!link) {
    if (!remote.archived) addIssue(run, node)
    return
  }
  const issue = IssueStore.getIssue(sql, link.localID)
  // It was deleted here, which is on its way to Linear.
  if (!issue) return
  const current = localFields(issue)
  const base = link.base ?? { remote, local: sent?.values ?? current }
  const isSent = (field: Field) => sent?.fields.includes(field) ?? false
  // Where both sides changed the same field, the change made here goes out next and wins.
  const taken = FIELDS.filter(
    (field) => !isSent(field) && !same(remote[field], base.remote[field]) && same(current[field], base.local[field]),
  )
  const patch: Partial<Fields> = Object.fromEntries(
    taken.flatMap((field) => {
      const value = field === "labelIDs" ? mergedLabels(sql, base, remote, current) : incoming[field]
      return same(value, current[field]) ? [] : [[field, value]]
    }),
  )
  if (Object.keys(patch).length > 0) {
    const update = toUpdate(patch, node)
    const result = IssueStore.updateIssue(sql, issue.id, update)
    if (!result.ok) IssueStore.updateIssue(sql, issue.id, { ...update, parentIssueID: undefined })
  }
  IssueStore.setLinearKey(sql, issue.id, { key: node.identifier, linearURL: node.url })
  const after = localFields(IssueStore.getIssue(sql, issue.id) ?? issue)
  const choose = <T extends Fields | LinearStore.IssueBase["remote"], K extends Field>(
    field: K,
    before: T,
    taking: T,
    sending: T,
  ): T[K] => (isSent(field) ? sending[field] : taken.includes(field) ? taking[field] : before[field])
  const nextRemote: LinearStore.IssueBase["remote"] = {
    title: choose("title", base.remote, remote, remote),
    description: choose("description", base.remote, remote, remote),
    status: choose("status", base.remote, remote, remote),
    priority: choose("priority", base.remote, remote, remote),
    assigneeID: choose("assigneeID", base.remote, remote, remote),
    parentID: choose("parentID", base.remote, remote, remote),
    projectID: choose("projectID", base.remote, remote, remote),
    labelIDs: choose("labelIDs", base.remote, remote, remote),
    prURL: choose("prURL", base.remote, remote, remote),
    archived: choose("archived", base.remote, remote, remote),
  }
  const sentLocal = sent?.values ?? base.local
  const nextLocal: Fields = {
    title: choose("title", base.local, after, sentLocal),
    description: choose("description", base.local, after, sentLocal),
    status: choose("status", base.local, after, sentLocal),
    priority: choose("priority", base.local, after, sentLocal),
    assigneeID: choose("assigneeID", base.local, after, sentLocal),
    parentID: choose("parentID", base.local, after, sentLocal),
    projectID: choose("projectID", base.local, after, sentLocal),
    labelIDs: choose("labelIDs", base.local, after, sentLocal),
    prURL: choose("prURL", base.local, after, sentLocal),
    archived: choose("archived", base.local, after, sentLocal),
  }
  LinearStore.saveLink(sql, {
    kind: "issue",
    remoteID: node.id,
    localID: issue.id,
    base: {
      remote: nextRemote,
      local: nextLocal,
    },
  })
}

/** Labels that Linear cannot hold, or that are hidden here, stay out of what it changes. */
function mergedLabels(
  sql: SocialEngine.SqlStorageAdapter,
  base: LinearStore.IssueBase,
  remote: LinearStore.IssueBase["remote"],
  current: Fields,
): ReadonlyArray<string> {
  const local = (ids: ReadonlyArray<string>) => new Set(ids.flatMap((id) => here(sql, "label", id) ?? []))
  const before = local(base.remote.labelIDs)
  const after = local(remote.labelIDs)
  return [
    ...new Set([
      ...current.labelIDs.filter((id) => after.has(id) || !before.has(id)),
      ...[...after].filter((id) => !before.has(id)),
    ]),
  ].toSorted()
}

function addIssue(run: Run, node: LinearRemote.Issue): void {
  const { sql } = run.host
  const { parentID, archived: _, ...fields } = translated(sql, node, run.teamID)
  const connection = live(sql)
  const importing = connection.state === "importing"
  const sortOrder = importing
    ? FractionalIndex.generateKeyBetween(connection.importOrder ?? lastOrder(sql), null)
    : undefined
  if (importing) LinearStore.patch(sql, { importOrder: sortOrder })
  IssueStore.releaseKey(sql, node.identifier)
  const result = IssueStore.createIssue(sql, {
    ...fields,
    title: node.title.trim() || node.identifier,
    parentIssueID: parentID,
    key: node.identifier,
    linearURL: node.url,
    createdAt: Date.parse(node.createdAt),
    now: Date.parse(node.updatedAt),
    ...(sortOrder === undefined ? null : { sortOrder }),
  })
  if (!result.ok) throw new Error(result.status === 409 ? result.conflict.message : result.message)
  LinearStore.saveLink(sql, {
    kind: "issue",
    remoteID: node.id,
    localID: result.issue.id,
    base: { remote: remoteFields(node, run.teamID), local: localFields(result.issue) },
  })
}

function lastOrder(sql: SocialEngine.SqlStorageAdapter): string | null {
  return (
    sql
      .exec<{ readonly sort_order: string }>(`SELECT sort_order FROM issue ORDER BY sort_order DESC, id DESC LIMIT 1`)
      .toArray()[0]?.sort_order ?? null
  )
}

/** A sub-issue can arrive before its parent. */
function linkParents(host: Host): void {
  const { sql } = host
  const waiting = sql
    .exec<{ readonly remote_id: string; readonly parent: string }>(
      `SELECT child.remote_id AS remote_id, parent.local_id AS parent
       FROM linear_link AS child
       JOIN linear_link AS parent
         ON parent.kind = 'issue' AND parent.remote_id = json_extract(child.base, '$.remote.parentID')
       WHERE child.kind = 'issue' AND child.deleted_at IS NULL AND parent.deleted_at IS NULL
         AND json_extract(child.base, '$.local.parentID') IS NULL`,
    )
    .toArray()
  for (const row of waiting) {
    const link = LinearStore.byRemote(sql, "issue", row.remote_id)
    const issue = link && IssueStore.getIssue(sql, link.localID)
    if (!link?.base || !issue || issue.parentIssueID !== undefined) continue
    const result = IssueStore.updateIssue(sql, issue.id, { parentIssueID: row.parent, now: issue.updatedAt })
    if (!result.ok) continue
    LinearStore.saveLink(sql, { ...link, base: { ...link.base, local: { ...link.base.local, parentID: row.parent } } })
  }
}

async function receiveAllComments(run: Run, node: LinearRemote.IssueWithComments): Promise<ReadonlyArray<string>> {
  const { host } = run
  const all = [...node.comments.nodes]
  let page = node.comments.pageInfo
  while (page.hasNextPage) {
    const more: (typeof LinearRemote.issueComments.data)["Type"] = await ask(host, LinearRemote.issueComments, {
      issueID: node.id,
      after: page.endCursor,
    })
    all.push(...more.comments.nodes)
    page = more.comments.pageInfo
  }
  for (const comment of all.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) receiveComment(host, comment)
  return all.map((comment) => comment.id)
}

function receiveComment(host: Host, node: LinearRemote.Comment): void {
  const { sql } = host
  const link = LinearStore.byRemote(sql, "comment", node.id)
  if (link?.deleted) return
  if (link) {
    if (!link.base || link.base.remote === node.body) return
    const current = comment(sql, link.localID)
    if (!current || current.deleted_at !== null || current.body !== link.base.local) return
    const body = withoutSignature(node.body)
    IssueStore.updateComment(sql, link.localID, { body, now: Date.parse(node.updatedAt) })
    LinearStore.saveLink(sql, { ...link, base: { remote: node.body, local: body.trim() } })
    return
  }
  const issueID = here(sql, "issue", node.issue?.id)
  if (!issueID || !node.body.trim()) return
  const member = node.user ? here(sql, "user", node.user.id) : null
  const outside = node.user ?? node.externalUser
  const result = IssueStore.createComment(sql, issueID, {
    authorID: member ?? `linear:${outside?.id ?? "app"}`,
    authorRole: outside ? "user" : "agent",
    ...(member
      ? null
      : { authorName: outside?.name ?? node.botActor?.userDisplayName ?? node.botActor?.name ?? "Linear" }),
    body: node.body,
    createdAt: Date.parse(node.createdAt),
    now: Date.parse(node.updatedAt),
  })
  if (!result.ok) return
  LinearStore.saveLink(sql, {
    kind: "comment",
    remoteID: node.id,
    localID: result.comment.id,
    base: { remote: node.body, local: result.comment.body },
  })
}

function withoutSignature(body: string): string {
  const end = body.indexOf(SIGNED_AS)
  return body.startsWith("**") && end > 0 && !body.slice(0, end).includes("\n")
    ? body.slice(end + SIGNED_AS.length)
    : body
}

/** Comments that were deleted in Linear leave no trace in its changes, so an issue that is opened is read in full. */
async function refreshIssue(run: Run, localID: string): Promise<void> {
  const { host } = run
  const link = LinearStore.byLocal(host.sql, "issue", localID)
  if (!link || link.deleted) return
  const { issues } = await ask(host, LinearRemote.issue, { id: link.remoteID })
  const node = issues.nodes[0]
  if (!node) return
  const before = IssueStore.getHeadSeq(host.sql)
  const asked = Date.now()
  await knowAll(run, [node])
  receiveIssue(run, node)
  const present = new Set(await receiveAllComments(run, node))
  const localComments = commentsOf(host.sql, localID)
  if (localComments.length > 0) {
    const linkRows = host.sql
      .exec<{
        readonly remote_id: string
        readonly local_id: string
        readonly base: string | null
        readonly deleted_at: number | null
      }>(
        `SELECT remote_id, local_id, base, deleted_at
         FROM linear_link
         WHERE kind = 'comment' AND local_id IN (SELECT value FROM json_each(?))
         ORDER BY deleted_at IS NOT NULL`,
        JSON.stringify(localComments.map((row) => row.id)),
      )
      .toArray()
    const linksByLocal = new Map<string, (typeof linkRows)[number]>()
    for (const row of linkRows) {
      if (!linksByLocal.has(row.local_id)) linksByLocal.set(row.local_id, row)
    }
    for (const row of localComments) {
      const known = linksByLocal.get(row.id)
      if (
        !known ||
        known.base === null ||
        known.deleted_at !== null ||
        present.has(known.remote_id) ||
        row.created_at > asked - JUST_SENT
      ) {
        continue
      }
      LinearStore.markDeleted(host.sql, "comment", known.remote_id, asked)
      IssueStore.deleteComment(host.sql, row.id, asked)
    }
  }
  if (IssueStore.getHeadSeq(host.sql) > before) host.issuesChanged()
}

interface CommentRow extends Record<string, unknown> {
  readonly id: string
  readonly author_id: string
  readonly author_role: string
  readonly body: string
  readonly created_at: number
  readonly deleted_at: number | null
}

function comment(sql: SocialEngine.SqlStorageAdapter, id: string): CommentRow | undefined {
  return sql.exec<CommentRow>(`SELECT * FROM issue_comment WHERE id = ?`, id).toArray()[0]
}

function commentsOf(sql: SocialEngine.SqlStorageAdapter, issueID: string): ReadonlyArray<CommentRow> {
  return sql
    .exec<CommentRow>(`SELECT * FROM issue_comment WHERE issue_id = ? ORDER BY created_at, id`, issueID)
    .toArray()
}

// Changes going out.

/** Sends one change. A refusal by Linear is kept to be shown and does not hold up the rest. */
async function attempt(host: Host, id: string, name: string, send: () => Promise<void>): Promise<boolean> {
  try {
    await send()
    if (LinearStore.connection(host.sql)?.refused?.id === id) {
      LinearStore.patch(host.sql, { refused: undefined })
      host.statusChanged()
    }
    return true
  } catch (error) {
    if (!LinearClient.isLinearError(error) || error.problem !== "refused") throw error
    LinearStore.patch(host.sql, {
      refused: { id, message: `Linear didn't take a change to ${name}: ${error.message}` },
    })
    host.statusChanged()
    return false
  }
}

async function pushIssues(run: Run): Promise<boolean> {
  const { host } = run
  const { sql } = host
  while (live(sql).pushedSeq < IssueStore.getHeadSeq(sql)) {
    if (Date.now() > run.deadline) return false
    const from = live(sql).pushedSeq
    const rows = sql
      .exec<{ readonly id: string; readonly sync_seq: number; readonly gone: number }>(
        `SELECT id, sync_seq, 0 AS gone FROM issue WHERE sync_seq > ?
         UNION ALL SELECT issue_id AS id, sync_seq, 1 AS gone FROM issue_tombstone WHERE sync_seq > ?
         ORDER BY sync_seq ASC LIMIT 200`,
        from,
        from,
      )
      .toArray()
    if (rows.length === 0) {
      const head = IssueStore.getHeadSeq(sql)
      await pushLabels(run)
      LinearStore.patch(sql, { pushedSeq: head })
      continue
    }
    await pushLabels(run)
    for (const row of rows) {
      if (Date.now() > run.deadline) return false
      if (row.gone === 1) await sendDeletion(run, row.id)
      if (row.gone === 0) await sendIssue(run, row.id)
      LinearStore.patch(sql, { pushedSeq: row.sync_seq })
    }
  }
  return true
}

function isNew(sql: SocialEngine.SqlStorageAdapter, createdAt: number): boolean {
  const connection = live(sql)
  return connection.sendExisting || createdAt >= connection.connectedAt
}

async function pushLabels(run: Run): Promise<void> {
  const { host } = run
  const { sql } = host
  const groups = IssueStore.listLabelGroups(sql)
  const labels = IssueStore.listLabels(sql)
  for (const link of LinearStore.links(sql, "label")) {
    if (link.deleted || labels.some((label) => label.id === link.localID)) continue
    LinearStore.markDeleted(sql, "label", link.remoteID, Date.now())
    // Other teams use the labels of the workspace, so those only go away here.
    if (!link.base?.ownedByTeam) continue
    await attempt(host, link.localID, link.base.local.name, async () => {
      await ask(host, LinearRemote.retireLabel, { id: link.remoteID })
    })
  }
  for (const link of LinearStore.links(sql, "label_group")) {
    if (link.deleted || groups.some((group) => group.id === link.localID)) continue
    LinearStore.markDeleted(sql, "label_group", link.remoteID, Date.now())
  }
  for (const group of groups) {
    if (isNew(sql, group.createdAt)) await sentGroup(run, group.id)
  }
  for (const label of labels) {
    if (!LinearStore.byLocal(sql, "label", label.id) && !isNew(sql, label.createdAt)) continue
    await sentLabel(run, label.id)
  }
}

/** The id in Linear of a label group, which is made there if need be. */
async function sentGroup(run: Run, id: string): Promise<string | undefined> {
  const { sql } = run.host
  const link = LinearStore.byLocal(sql, "label_group", id)
  if (link) return link.deleted ? undefined : link.remoteID
  const group = IssueStore.listLabelGroups(sql).find((item) => item.id === id)
  if (!group) return undefined
  await attempt(run.host, id, group.name, async () => {
    const { result } = await ask(run.host, LinearRemote.createLabel, {
      input: { name: group.name, isGroup: true, teamId: run.teamID },
    })
    LinearStore.saveLink(sql, {
      kind: "label_group",
      remoteID: result.issueLabel.id,
      localID: id,
      base: { remote: result.issueLabel.name, local: group.name },
    })
  })
  return LinearStore.byLocal(sql, "label_group", id)?.remoteID
}

/** The id in Linear of a label, which is made or brought up to date there if need be. */
async function sentLabel(run: Run, id: string): Promise<string | undefined> {
  const { host } = run
  const { sql } = host
  const label = IssueStore.listLabels(sql).find((item) => item.id === id)
  const link = LinearStore.byLocal(sql, "label", id)
  if (!label || link?.deleted) return undefined
  const local = { name: label.name, color: label.color, groupID: label.groupID ?? null }
  if (link?.base && same(local, link.base.local)) return link.remoteID
  const base = link?.base?.local
  const parentId = label.groupID ? ((await sentGroup(run, label.groupID)) ?? null) : null
  const input = {
    ...(local.name === base?.name ? null : { name: local.name }),
    ...(local.color === base?.color ? null : { color: local.color }),
    ...(local.groupID === (base?.groupID ?? null) ? null : { parentId }),
  }
  await attempt(host, id, `the label ${label.name}`, async () => {
    const { result } = link
      ? await ask(host, LinearRemote.updateLabel, { id: link.remoteID, input })
      : await ask(host, LinearRemote.createLabel, { input: { ...input, teamId: run.teamID } })
    const node = result.issueLabel
    LinearStore.saveLink(sql, {
      kind: "label",
      remoteID: node.id,
      localID: id,
      base: {
        remote: { name: node.name, color: node.color, groupID: node.parent?.id ?? null },
        local,
        ownedByTeam: node.team !== null,
      },
    })
  })
  return LinearStore.byLocal(sql, "label", id)?.remoteID
}

/** The id in Linear of a project, which is made there when an issue needs it. */
async function sentProject(run: Run, id: string): Promise<string | undefined> {
  const { host } = run
  const link = LinearStore.byLocal(host.sql, "project", id)
  if (link) return link.deleted ? undefined : link.remoteID
  const project = (await host.directory.projects()).find((item) => item.id === id)
  if (!project) return undefined
  await sendNewProject(run, project)
  return LinearStore.byLocal(host.sql, "project", id)?.remoteID
}

async function sendDeletion(run: Run, localID: string): Promise<void> {
  const { host } = run
  const link = LinearStore.byLocal(host.sql, "issue", localID)
  if (!link || link.deleted) return
  await attempt(host, localID, link.base?.local.title ?? "an issue", async () => {
    await ask(host, LinearRemote.deleteIssue, { id: link.remoteID })
  })
  LinearStore.markDeleted(host.sql, "issue", link.remoteID, Date.now())
}

/** The id in Linear of an issue, which is made or brought up to date there if need be. */
async function sendIssue(run: Run, localID: string): Promise<string | undefined> {
  const { host } = run
  const { sql } = host
  const issue = IssueStore.getIssue(sql, localID)
  const link = LinearStore.byLocal(sql, "issue", localID)
  if (!issue || link?.deleted) return undefined
  if (!link && (issue.archivedAt !== undefined || !isNew(sql, issue.createdAt))) return undefined
  const values = localFields(issue)
  const base = link?.base
  const fields = base ? FIELDS.filter((field) => !same(values[field], base.local[field])) : FIELDS
  // The id is kept before asking, so that a try that was cut off never makes the issue twice.
  const remoteID = link?.remoteID ?? crypto.randomUUID()
  if (!link) LinearStore.saveLink(sql, { kind: "issue", remoteID, localID, base: undefined })

  if (fields.length > 0) {
    await attempt(host, localID, issue.key, async () => {
      const input = await issueInput(run, values, base, fields)
      const node = await writeIssue(run, remoteID, input, base === undefined)
      if (
        values.prURL &&
        fields.includes("prURL") &&
        !node?.attachments.nodes.some((item) => item.url === values.prURL)
      ) {
        await ask(host, LinearRemote.linkURL, { issueID: remoteID, url: values.prURL })
      }
      if (base && fields.includes("archived")) {
        await ask(host, values.archived ? LinearRemote.archiveIssue : LinearRemote.unarchiveIssue, { id: remoteID })
      }
      const latest = node ?? (await ask(host, LinearRemote.issue, { id: remoteID })).issues.nodes[0]
      if (!latest) throw new LinearClient.LinearError("refused", "the issue is no longer in Linear.")
      const written = fields.includes("prURL")
        ? { ...latest, attachments: { nodes: withURL(latest, values.prURL) } }
        : latest
      const settled = fields.includes("archived")
        ? { ...written, archivedAt: values.archived ? (written.archivedAt ?? written.updatedAt) : null, trashed: null }
        : written
      const before = IssueStore.getHeadSeq(sql)
      receiveIssue(run, settled, { fields, values })
      if (IssueStore.getHeadSeq(sql) > before) host.issuesChanged()
    })
  }
  if (LinearStore.byLocal(sql, "issue", localID)?.base) await sendComments(run, issue, remoteID, link === undefined)
  return LinearStore.byLocal(sql, "issue", localID)?.base ? remoteID : undefined
}

function withURL(node: LinearRemote.Issue, url: string | null): ReadonlyArray<{ readonly url: string }> {
  return url ? [{ url }, ...node.attachments.nodes.filter((item) => item.url !== url)] : node.attachments.nodes
}

async function writeIssue(
  run: Run,
  id: string,
  input: Record<string, LinearClient.GraphQLValue>,
  isNewThere: boolean,
): Promise<LinearRemote.Issue | undefined> {
  const { host } = run
  if (!isNewThere) {
    if (Object.keys(input).length === 0) return undefined
    return (await ask(host, LinearRemote.updateIssue, { id, input })).result.issue
  }
  const made = (await ask(host, LinearRemote.issue, { id })).issues.nodes[0]
  if (made) return made
  return (await ask(host, LinearRemote.createIssue, { input: { ...input, id, teamId: run.teamID } })).result.issue
}

/** Only what Linear can hold. A member who is not in Linear, for one, leaves its assignee as it is. */
async function issueInput(
  run: Run,
  values: Fields,
  base: LinearStore.IssueBase | undefined,
  fields: ReadonlyArray<Field>,
): Promise<Record<string, LinearClient.GraphQLValue>> {
  const { host } = run
  const { sql } = host
  const states = host.memory.catalog?.states ?? []
  const input: Record<string, LinearClient.GraphQLValue> = {}
  if (fields.includes("title")) input.title = values.title
  if (fields.includes("description")) input.description = values.description
  if (fields.includes("priority")) input.priority = values.priority
  if (fields.includes("status")) {
    const state = LinearMap.stateFor(
      states,
      values.status,
      states.find((item) => item.id === base?.remote.status),
    )
    if (state) input.stateId = state.id
  }
  if (fields.includes("assigneeID")) {
    const user = values.assigneeID ? LinearStore.byLocal(sql, "user", values.assigneeID)?.remoteID : null
    if (user !== undefined) input.assigneeId = user
  }
  if (fields.includes("projectID")) {
    const left = base?.local.projectID
    if (values.projectID) {
      const project = await sentProject(run, values.projectID)
      if (project) input.projectId = project
    }
    // Issues lose their project when it is deleted here, and keep it in Linear.
    if (!values.projectID && left && (await host.directory.projects()).some((project) => project.id === left)) {
      input.projectId = null
    }
  }
  if (fields.includes("parentID")) {
    const parent = values.parentID ? await sendIssue(run, values.parentID) : null
    if (parent !== undefined) input.parentId = parent
  }
  if (fields.includes("labelIDs")) {
    const added = values.labelIDs.filter((id) => !base?.local.labelIDs.includes(id))
    const addedIDs: Array<string> = []
    for (const id of added) {
      const label = await sentLabel(run, id)
      if (label) addedIDs.push(label)
    }
    const removed = base?.local.labelIDs.filter((id) => !values.labelIDs.includes(id)) ?? []
    const removedIDs = (base?.remote.labelIDs ?? []).filter((id) => removed.includes(here(sql, "label", id) ?? ""))
    if (!base) input.labelIds = addedIDs
    if (base && addedIDs.length > 0) input.addedLabelIds = addedIDs
    if (base && removedIDs.length > 0) input.removedLabelIds = removedIDs
  }
  return input
}

async function sendComments(run: Run, issue: Issue.Info, issueID: string, isFirst: boolean): Promise<void> {
  const { host } = run
  const { sql } = host
  for (const row of commentsOf(sql, issue.id)) {
    const link = LinearStore.byLocal(sql, "comment", row.id)
    if (link?.deleted) continue
    if (row.deleted_at !== null) {
      if (!link) continue
      await attempt(host, row.id, `a comment on ${issue.key}`, async () => {
        await ask(host, LinearRemote.deleteComment, { id: link.remoteID })
      })
      LinearStore.markDeleted(sql, "comment", link.remoteID, Date.now())
      continue
    }
    if (link?.base) {
      if (row.body === link.base.local) continue
      await attempt(host, row.id, `a comment on ${issue.key}`, async () => {
        const { body } = await signature(host, row)
        const { result } = await ask(host, LinearRemote.updateComment, { id: link.remoteID, input: { body } })
        LinearStore.saveLink(sql, { ...link, base: { remote: result.comment.body, local: row.body } })
      })
      continue
    }
    if (!isFirst && !link && !isNew(sql, row.created_at)) continue
    const remoteID = link?.remoteID ?? crypto.randomUUID()
    if (!link) LinearStore.saveLink(sql, { kind: "comment", remoteID, localID: row.id, base: undefined })
    await attempt(host, row.id, `a comment on ${issue.key}`, async () => {
      const made = link
        ? (await ask(host, LinearRemote.issueComments, { issueID, after: null })).comments.nodes.find(
            (item) => item.id === remoteID,
          )
        : undefined
      const { body, author } = await signature(host, row)
      const saved =
        made ??
        (
          await ask(host, LinearRemote.createComment, {
            input: { id: remoteID, issueId: issueID, body, ...(author ? { createAsUser: author } : null) },
          })
        ).result.comment
      LinearStore.saveLink(sql, {
        kind: "comment",
        remoteID,
        localID: row.id,
        base: { remote: saved.body, local: row.body },
      })
    })
  }
}

/** Says in Linear who wrote a comment: by name where the app speaks, in the text where a person's own key does. */
async function signature(host: Host, row: CommentRow): Promise<{ readonly body: string; readonly author?: string }> {
  const { keyOwner } = live(host.sql)
  if (row.author_role === "user" && row.author_id === keyOwner) return { body: row.body }
  const name =
    row.author_role === "agent"
      ? "A bot"
      : ((await host.directory.members()).find((member) => member.id === row.author_id)?.name ?? "Someone")
  if (keyOwner === undefined) return { body: row.body, author: name }
  return { body: `**${name}**${SIGNED_AS}${row.body}` }
}
