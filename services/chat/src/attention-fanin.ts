import { AttentionRank } from "@bwf/core/attention/rank"
import { Rbac } from "@bwf/core/policy/rbac"
import type { ProjectStore } from "@bwf/core/project/store"
import { SocialEngine } from "@bwf/core/social/engine"
import type { Issue } from "@bwf/schema/issue"
import type { Attention } from "@bwf/schema/attention"
import type { Channel } from "@bwf/schema/channel"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"

const TENANT_DEDUP_KINDS = new Set<string>(["decision", "board", "thread", "mention", "external", "handoff"])

export function isTenantScopedDedupKey(dedupKey: string, tenantID: Tenant.ID): boolean {
  const parts = dedupKey.split(":")
  if (parts.length < 3) return false
  if (!TENANT_DEDUP_KINDS.has(parts[0] ?? "")) return false
  if (parts[1] !== tenantID) return false
  return (parts[2]?.length ?? 0) > 0
}

export interface UserHubBinding {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): { fetch(request: Request): Promise<Response> }
}

function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (words.length <= maxWords) return words.join(" ")
  return `${words.slice(0, maxWords).join(" ")}…`
}

function parseChecklistSteps(markdown: string): Array<Attention.DoneStep> {
  const steps: Array<Attention.DoneStep> = []
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith("✓") || line.startsWith("- [x]") || line.startsWith("- [X]")) {
      const text = line.replace(/^(?:✓|- \[[xX]\])\s*/u, "").trim()
      if (text) steps.push({ text, state: "done" })
    } else if (line.startsWith("✱") || line.startsWith("* ")) {
      const text = line.replace(/^(?:✱|\*)\s*/u, "").trim()
      if (text) steps.push({ text, state: "active" })
    } else if (line.startsWith("○") || line.startsWith("- [ ]")) {
      const text = line.replace(/^(?:○|- \[ \])\s*/u, "").trim()
      if (text) steps.push({ text, state: "pending" })
    }
    if (steps.length >= 6) break
  }
  return steps
}

function extractChecklistTitle(markdown: string, fallback: string): string {
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith("✓") || line.startsWith("✱") || line.startsWith("○") || line.startsWith("- [")) continue
    return line.replace(/^#+\s*/u, "").trim() || fallback
  }
  return fallback
}

export async function pushAttentionToUsers(
  userHub: UserHubBinding | undefined,
  userIDs: ReadonlyArray<User.ID>,
  input: Attention.UpsertInput,
): Promise<void> {
  if (!userHub || userIDs.length === 0) return
  const uniqueIDs = [...new Set(userIDs)]
  const body = JSON.stringify(input)
  await Promise.allSettled(
    uniqueIDs.map((userID) =>
      userHub.get(userHub.idFromName(userID)).fetch(
        new Request("https://hub.internal/internal/attention/upsert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      ),
    ),
  )
}

/**
 * Pushes a tiny contentless poke to space members who do not currently hold an open Social socket
 * to this space, letting clients drop idle background sockets and still receive instant unreads.
 */
interface SpacePokePayload {
  tenantID: Tenant.ID
  channelID?: Channel.ID
  epoch?: string
  head?: number
  mention?: boolean
}

export async function fanInSpacePoke(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  input: {
    readonly channelID?: Channel.ID
    readonly epoch?: string
    readonly head?: number
    readonly authorUserID?: User.ID
    readonly mentionedUserIDs?: ReadonlySet<User.ID>
    readonly connectedUserIDs?: ReadonlySet<User.ID>
  },
): Promise<void> {
  if (!userHub) return
  const targets = SocialEngine.listMemberIDs(sql).filter(
    (userID) => userID !== input.authorUserID && !input.connectedUserIDs?.has(userID),
  )
  if (targets.length === 0) return
  await Promise.allSettled(
    targets.map((userID) => {
      const payload: SpacePokePayload = { tenantID }
      if (input.channelID !== undefined) payload.channelID = input.channelID
      if (input.epoch !== undefined) payload.epoch = input.epoch
      if (input.head !== undefined) payload.head = input.head
      if (input.mentionedUserIDs?.has(userID)) payload.mention = true
      return userHub.get(userHub.idFromName(userID)).fetch(
        new Request("https://hub.internal/internal/space/poke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
    }),
  )
}

export async function fanInDecision(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  decision: ProjectStore.ProjectDecision,
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  const isOpen = decision.status === "open"
  const summaryContext = isOpen
    ? truncateWords(decision.question, 45)
    : decision.status === "answered"
      ? truncateWords(
          `Answered by ${decision.approvedByName ?? "member"}: ${decision.resolution ?? decision.selectedOptionID ?? "resolved"}`,
          45,
        )
      : `Decision ${decision.status}.`

  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: decision.resolvedAt ?? decision.createdAt,
    item: {
      dedup_key: `decision:${tenantID}:${decision.projectID}:${decision.id}`,
      source_kind: "decision",
      source_provider: "coordinator",
      space_id: tenantID,
      project_id: decision.projectID,
      thread_id: decision.threadID ?? null,
      decision_id: decision.id,
      bucket: isOpen ? "needs_you" : "done",
      urgency: isOpen ? AttentionRank.URGENCY.high : AttentionRank.URGENCY.medium,
      title: decision.question,
      sender_name: "Coordinator",
      summary_context: summaryContext,
      summary_done_json: "[]",
      options_json: JSON.stringify(decision.options),
      expires_at: decision.expiresAt ?? null,
      updated_at: decision.resolvedAt ?? decision.createdAt,
    },
  })
}

function boardCardBucket(status: ProjectStore.CardStatus): Attention.Bucket {
  if (status === "needs_you" || status === "blocked") return "needs_you"
  if (status === "working") return "in_progress"
  if (status === "queued") return "later"
  return "done"
}

function boardCardUrgency(status: ProjectStore.CardStatus): Attention.UrgencyLevel {
  if (status === "blocked") return AttentionRank.URGENCY.high
  if (status === "needs_you" || status === "working") return AttentionRank.URGENCY.medium
  return AttentionRank.URGENCY.low
}

function issueBucket(status: Issue.Status): Attention.Bucket {
  if (status === "needs_you" || status === "blocked") return "needs_you"
  if (status === "working") return "in_progress"
  if (status === "done" || status === "canceled") return "done"
  return "later"
}

function issueUrgency(status: Issue.Status): Attention.UrgencyLevel {
  if (status === "blocked") return AttentionRank.URGENCY.high
  if (status === "needs_you" || status === "working") return AttentionRank.URGENCY.medium
  return AttentionRank.URGENCY.low
}

export async function fanInIssue(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  issue: Issue.Info,
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: issue.version,
    item: {
      dedup_key: `issue:${tenantID}:${issue.id}`,
      source_kind: "board",
      source_provider: "coordinator",
      space_id: tenantID,
      project_id: issue.projectID ?? null,
      thread_id: issue.linkedThreadID ?? null,
      decision_id: null,
      bucket: issueBucket(issue.status),
      urgency: issueUrgency(issue.status),
      title: `${issue.key}: ${issue.title}`,
      sender_name: "Issues",
      summary_context: truncateWords(issue.description || issue.title, 45),
      summary_done_json: "[]",
      options_json: "[]",
      updated_at: issue.updatedAt,
    },
  })
}

export async function fanInBoardCard(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  card: ProjectStore.BoardCard,
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: card.version,
    item: {
      dedup_key: `board:${tenantID}:${card.projectID}:${card.id}`,
      source_kind: "board",
      source_provider: "coordinator",
      space_id: tenantID,
      project_id: card.projectID,
      thread_id: card.linkedThreadID ?? null,
      decision_id: null,
      bucket: boardCardBucket(card.status),
      urgency: boardCardUrgency(card.status),
      title: `${card.key}: ${card.title}`,
      sender_name: "Threads",
      summary_context: truncateWords(card.description || card.title, 45),
      summary_done_json: "[]",
      options_json: "[]",
      updated_at: card.updatedAt,
    },
  })
}

function threadStatusBucket(status: ProjectStore.RoomStatusKind): Attention.Bucket {
  if (status === "waiting_on_user" || status === "blocked") return "needs_you"
  if (status === "completed") return "done"
  if (status === "snoozed") return "later"
  return "in_progress"
}

function threadStatusUrgency(status: ProjectStore.RoomStatusKind): Attention.UrgencyLevel {
  if (status === "blocked") return AttentionRank.URGENCY.high
  if (status === "waiting_on_user" || status === "active") return AttentionRank.URGENCY.medium
  return AttentionRank.URGENCY.low
}

export async function fanInThreadChecklist(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  checklist: ProjectStore.ThreadChecklist,
  status: ProjectStore.RoomStatusKind = "active",
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  const steps = parseChecklistSteps(checklist.checklist)
  const title = extractChecklistTitle(checklist.checklist, checklist.threadID)
  const activeStep = steps.find((step) => step.state === "active")?.text ?? steps.at(-1)?.text ?? title

  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: checklist.updatedAt,
    item: {
      dedup_key: `thread:${tenantID}:${checklist.projectID}:${checklist.threadID}`,
      source_kind: "thread",
      source_provider: "thread",
      space_id: tenantID,
      project_id: checklist.projectID,
      thread_id: checklist.threadID,
      decision_id: null,
      bucket: threadStatusBucket(status),
      urgency: threadStatusUrgency(status),
      title,
      sender_name: "Thread agent",
      summary_context: truncateWords(activeStep, 45),
      summary_done_json: JSON.stringify(steps),
      options_json: "[]",
      updated_at: checklist.updatedAt,
    },
  })
}

export async function fanInRoomStatus(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  roomStatus: ProjectStore.RoomStatus,
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: roomStatus.updatedAt,
    item: {
      dedup_key: `thread:${tenantID}:${roomStatus.projectID}:${roomStatus.sessionID}`,
      source_kind: "thread",
      source_provider: "coordinator",
      space_id: tenantID,
      project_id: roomStatus.projectID,
      thread_id: roomStatus.sessionID,
      decision_id: null,
      bucket: threadStatusBucket(roomStatus.status),
      urgency: threadStatusUrgency(roomStatus.status),
      title: truncateWords(roomStatus.summary, 12),
      sender_name: "Coordinator",
      summary_context: truncateWords(roomStatus.summary, 45),
      summary_done_json: "[]",
      options_json: "[]",
      updated_at: roomStatus.updatedAt,
    },
  })
}

export async function fanInThreadStatus(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  input: {
    readonly projectID: string
    readonly threadID: string
    readonly title: string
    readonly status: ProjectStore.RoomStatusKind
    readonly summary: string
    readonly updatedAt?: number
  },
): Promise<void> {
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return

  const updatedAt = input.updatedAt ?? Date.now()
  await pushAttentionToUsers(userHub, members, {
    actor: "agent",
    epoch: updatedAt,
    item: {
      dedup_key: `thread:${tenantID}:${input.projectID}:${input.threadID}`,
      source_kind: "thread",
      source_provider: "thread",
      space_id: tenantID,
      project_id: input.projectID,
      thread_id: input.threadID,
      decision_id: null,
      bucket: threadStatusBucket(input.status),
      urgency: threadStatusUrgency(input.status),
      title: input.title,
      sender_name: "Thread agent",
      summary_context: truncateWords(input.summary, 45),
      summary_done_json: "[]",
      options_json: "[]",
      updated_at: updatedAt,
    },
  })
}

export async function fanInMention(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  channelID: Channel.ID,
  message: Channel.Message,
  mentionedUserID: User.ID,
): Promise<void> {
  if (!SocialEngine.isMember(sql, mentionedUserID)) return
  await pushAttentionToUsers(userHub, [mentionedUserID], {
    actor: "agent",
    epoch: message.createdAt,
    teammate_boost: true,
    item: {
      dedup_key: `mention:${tenantID}:${channelID}:${message.id}:${mentionedUserID}`,
      source_kind: "mention",
      source_provider: "teammate",
      space_id: tenantID,
      project_id: null,
      thread_id: channelID,
      decision_id: null,
      bucket: "needs_you",
      urgency: AttentionRank.URGENCY.medium,
      title: `${message.author.name} mentioned you`,
      sender_name: message.author.name,
      summary_context: truncateWords(message.body, 45),
      summary_done_json: "[]",
      options_json: "[]",
      updated_at: message.createdAt,
    },
  })
}

export async function fanInClaimUpdate(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  input: {
    readonly dedupKey: string
    readonly claimed: boolean
    readonly actorUserID: User.ID
    readonly actorName: string
    readonly actorRole: Tenant.Role
    readonly now?: number
    readonly verifiedSpaceOwnership?: boolean
  },
): Promise<boolean> {
  if (!Rbac.allows(input.actorRole, "channel.write")) return false
  if (!input.verifiedSpaceOwnership && !isTenantScopedDedupKey(input.dedupKey, tenantID)) return false

  const members = SocialEngine.listMemberIDs(sql)
  const now = input.now ?? Date.now()

  if (input.claimed) {
    SocialEngine.upsertAttentionClaim(sql, {
      dedup_key: input.dedupKey,
      user_id: input.actorUserID,
      user_name: input.actorName,
      now,
    })
  } else {
    const existing = SocialEngine.getAttentionClaim(sql, input.dedupKey)
    if (existing) {
      const canClear =
        existing.user_id === input.actorUserID || input.actorRole === "admin" || input.actorRole === "owner"
      if (!canClear) return false
    }
    SocialEngine.clearAttentionClaim(sql, input.dedupKey)
  }

  if (members.length === 0) return true

  await pushAttentionToUsers(userHub, members, {
    actor: "human",
    item: {
      dedup_key: input.dedupKey,
      space_id: tenantID,
      claimed_by_user_id: input.claimed ? input.actorUserID : null,
      claimed_by_name: input.claimed ? input.actorName : null,
      updated_at: now,
    },
  })
  return true
}

export async function fanInClearUserClaims(
  userHub: UserHubBinding | undefined,
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  userID: User.ID,
): Promise<void> {
  const cleared = SocialEngine.clearUserAttentionClaims(sql, userID)
  if (cleared.length === 0) return
  const members = SocialEngine.listMemberIDs(sql)
  if (members.length === 0) return
  const now = Date.now()

  await Promise.allSettled(
    cleared.map((claim) =>
      pushAttentionToUsers(userHub, members, {
        actor: "human",
        item: {
          dedup_key: claim.dedup_key,
          space_id: tenantID,
          claimed_by_user_id: null,
          claimed_by_name: null,
          updated_at: now,
        },
      }),
    ),
  )
}
