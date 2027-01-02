import { FractionalIndex } from "@bwf/core/issue/fractional-index"
import { ProjectStore } from "@bwf/core/project/store"
import { SearchEngine } from "@bwf/core/search/engine"
import { SocialEngine } from "@bwf/core/social/engine"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Issue } from "@bwf/schema/issue"
import type { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"

export interface StagingRouteHooks {
  readonly broadcastReset: () => void
  readonly broadcastIssuesChanged: (syncSeq: number) => void
  readonly broadcastProjectChanged: (projectID: string, resource: "memory" | "decisions") => void
}

const SeedLabelGroupInput = Schema.Struct({
  id: Schema.optional(Issue.LabelGroupID),
  name: Schema.String.check(Schema.isNonEmpty()),
  exclusive: Schema.optional(Schema.Boolean),
  createdAt: Schema.optional(Schema.Number),
})

const SeedLabelInput = Schema.Struct({
  id: Schema.optional(Issue.LabelID),
  name: Schema.String.check(Schema.isNonEmpty()),
  color: Schema.String.check(Schema.isNonEmpty()),
  groupID: Schema.optional(Schema.NullOr(Issue.LabelGroupID)),
  createdAt: Schema.optional(Schema.Number),
})

const SeedIssueInput = Schema.Struct({
  id: Schema.optional(Issue.ID),
  projectID: Schema.optional(Schema.NullOr(Schema.String)),
  key: Schema.String.check(Schema.isNonEmpty()),
  title: Schema.String.check(Schema.isNonEmpty()),
  description: Schema.optional(Schema.String),
  status: Issue.Status,
  priority: Issue.Priority,
  assigneeID: Schema.optional(Schema.NullOr(Schema.String)),
  labelIDs: Schema.optional(Schema.Array(Issue.LabelID)),
  parentIssueID: Schema.optional(Schema.NullOr(Issue.ID)),
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  prURL: Schema.optional(Schema.NullOr(Schema.String)),
  touchedScopes: Schema.optional(Schema.Array(Schema.String)),
  sortOrder: Schema.optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.optional(Schema.Number),
})

const SeedCommentInput = Schema.Struct({
  id: Schema.optional(Issue.CommentID),
  issueID: Issue.ID,
  authorID: Schema.String.check(Schema.isNonEmpty()),
  authorRole: Schema.optional(Schema.Literals(["user", "agent"])),
  authorName: Schema.optional(Schema.NullOr(Schema.String)),
  body: Schema.String.check(Schema.isNonEmpty()),
  createdAt: Schema.Number,
  updatedAt: Schema.optional(Schema.Number),
})

const SeedMessageInput = Schema.Struct({
  id: Schema.optional(Channel.MessageID),
  channelID: Channel.ID,
  authorUserID: Schema.String.check(Schema.isNonEmpty()),
  authorName: Schema.String.check(Schema.isNonEmpty()),
  authorAvatarURL: Schema.optional(Schema.NullOr(Schema.String)),
  body: Schema.String.check(Schema.isNonEmpty()),
  mentions: Schema.optional(Schema.Array(Channel.Mention)),
  references: Schema.optional(Schema.Array(Channel.Reference)),
  createdAt: Schema.Number,
  editedAt: Schema.optional(Schema.NullOr(Schema.Number)),
})

const SeedReactionInput = Schema.Struct({
  messageID: Channel.MessageID,
  channelID: Channel.ID,
  emoji: Schema.String.check(Schema.isNonEmpty()),
  userID: Schema.String.check(Schema.isNonEmpty()),
  createdAt: Schema.Number,
})

const SeedMemoryInput = Schema.Struct({
  projectID: Schema.String.check(Schema.isNonEmpty()),
  path: Schema.String.check(Schema.isNonEmpty()),
  content: Schema.String,
  updatedBy: Schema.String.check(Schema.isNonEmpty()),
  updatedAt: Schema.Number,
})

const SeedDecisionInput = Schema.Struct({
  projectID: Schema.String.check(Schema.isNonEmpty()),
  question: Schema.String.check(Schema.isNonEmpty()),
  options: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  optionID: Schema.optional(Schema.String),
  answerText: Schema.optional(Schema.String),
  answeredByID: Schema.optional(Schema.String),
  answeredByName: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.Number),
})

const SeedReadStateInput = Schema.Struct({
  userID: Schema.String.check(Schema.isNonEmpty()),
  channelID: Channel.ID,
  lastReadSeq: Schema.Int,
  updatedAt: Schema.Number,
})

const StagingSeedPayload = Schema.Struct({
  labelGroups: Schema.optional(Schema.Array(SeedLabelGroupInput)),
  labels: Schema.optional(Schema.Array(SeedLabelInput)),
  issues: Schema.optional(Schema.Array(SeedIssueInput)),
  issueComments: Schema.optional(Schema.Array(SeedCommentInput)),
  messages: Schema.optional(Schema.Array(SeedMessageInput)),
  reactions: Schema.optional(Schema.Array(SeedReactionInput)),
  projectMemory: Schema.optional(Schema.Array(SeedMemoryInput)),
  decisions: Schema.optional(Schema.Array(SeedDecisionInput)),
  readStates: Schema.optional(Schema.Array(SeedReadStateInput)),
  drainSearch: Schema.optional(Schema.Boolean),
})

const decodeSeedPayload = Schema.decodeUnknownOption(Schema.fromJsonString(StagingSeedPayload))

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

function nextIssueSyncSeq(sql: SocialEngine.SqlStorageAdapter): number {
  sql.exec(
    `INSERT INTO issue_meta (key, value) VALUES ('sync_seq', 1)
     ON CONFLICT(key) DO UPDATE SET value = value + 1`,
  )
  const row = sql.exec<{ readonly value: number }>(`SELECT value FROM issue_meta WHERE key = 'sync_seq'`).toArray()[0]
  return row?.value ?? 1
}

function bumpIssueCounter(sql: SocialEngine.SqlStorageAdapter, key: string): void {
  const match = /^([A-Z0-9]+)-(\d+)$/u.exec(key)
  if (!match) return
  const prefix = match[1]
  const num = Number.parseInt(match[2], 10)
  if (!Number.isFinite(num) || num <= 0) return
  sql.exec(
    `INSERT INTO issue_counter (prefix, next_seq) VALUES (?, ?)
     ON CONFLICT(prefix) DO UPDATE SET next_seq = CASE WHEN next_seq < excluded.next_seq THEN excluded.next_seq ELSE next_seq END`,
    prefix,
    num,
  )
}

function deleteIfTableExists(sql: SocialEngine.SqlStorageAdapter, table: string): void {
  const exists = sql
    .exec<{ readonly name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`, table)
    .toArray()[0]
  if (!exists) return
  sql.exec(`DELETE FROM ${table}`)
}

export async function handleStagingRoute(
  sql: SocialEngine.SqlStorageAdapter,
  tenantID: Tenant.ID,
  request: Request,
  pathname: string,
  actorRole: Option.Option<Tenant.Role>,
  hooks: StagingRouteHooks,
): Promise<Response | undefined> {
  if (pathname !== "/staging/reset" && pathname !== "/staging/seed") return undefined
  if (request.method !== "POST") {
    return json(405, new BwfError.InvalidRequestError({ message: "Use POST." }))
  }
  if (Option.isNone(actorRole) || actorRole.value !== "owner") {
    return json(403, new BwfError.ForbiddenError({ message: "Only space owners may run staging seed or reset." }))
  }

  if (pathname === "/staging/reset") {
    SocialEngine.runSqlTransaction(sql, () => {
      const tables = [
        "social_message_reaction",
        "social_message",
        "social_message_tombstone",
        "social_channel_sync",
        "social_channel_read",
        "social_session_dispatch",
        "issue_comment",
        "issue_label_link",
        "issue",
        "issue_key_alias",
        "issue_tombstone",
        "issue_label",
        "issue_label_group",
        "issue_counter",
        "issue_meta",
        "project_memory",
        "project_decision",
        "project_room_message",
        "project_room_status",
        "project_thread_checklist",
        "search_dirty",
        "search_meta",
        "search_fts",
        "search_trigram",
      ]
      for (const table of tables) deleteIfTableExists(sql, table)
    })
    hooks.broadcastReset()
    return json(200, { ok: true, reset: true })
  }

  const parsed = decodeSeedPayload(await request.text())
  if (Option.isNone(parsed)) {
    return json(400, new BwfError.InvalidRequestError({ message: "Invalid staging seed payload." }))
  }
  const input = parsed.value
  const now = Date.now()
  let lastIssueSeq = 0
  const touchedMemoryProjects = new Set<string>()
  const touchedDecisionProjects = new Set<string>()

  const counts = {
    labelGroups: 0,
    labels: 0,
    issues: 0,
    issueComments: 0,
    messages: 0,
    reactions: 0,
    projectMemory: 0,
    decisions: 0,
    readStates: 0,
  }

  SocialEngine.runSqlTransaction(sql, () => {
    for (const group of input.labelGroups ?? []) {
      const id = group.id ?? Issue.LabelGroupID.create()
      sql.exec(
        `INSERT OR REPLACE INTO issue_label_group (id, name, exclusive, created_at) VALUES (?, ?, ?, ?)`,
        id,
        group.name,
        group.exclusive === false ? 0 : 1,
        group.createdAt ?? now,
      )
      counts.labelGroups += 1
    }

    for (const label of input.labels ?? []) {
      const id = label.id ?? Issue.LabelID.create()
      sql.exec(
        `INSERT OR REPLACE INTO issue_label (id, name, color, group_id, created_at) VALUES (?, ?, ?, ?, ?)`,
        id,
        label.name,
        label.color,
        label.groupID ?? null,
        label.createdAt ?? now,
      )
      counts.labels += 1
    }

    let lastSortOrder: string | null =
      sql
        .exec<{ readonly sort_order: string }>(`SELECT sort_order FROM issue ORDER BY sort_order DESC LIMIT 1`)
        .toArray()[0]?.sort_order ?? null

    for (const issue of input.issues ?? []) {
      const id = issue.id ?? Issue.ID.create()
      const syncSeq = nextIssueSyncSeq(sql)
      lastIssueSeq = syncSeq
      bumpIssueCounter(sql, issue.key)
      const sortOrder = FractionalIndex.generateKeyBetween(lastSortOrder, null)
      lastSortOrder = sortOrder
      sql.exec(
        `INSERT OR REPLACE INTO issue (
          id, project_id, key, title, description, status, priority,
          assignee_id, parent_issue_id, linked_thread_id, branch, pr_url,
          touched_scopes, sort_order, version, sync_seq, archived_at,
          created_at, updated_at, linear_url, field_versions
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, ?, NULL, ?, ?, NULL, '{}')`,
        id,
        issue.projectID ?? null,
        issue.key,
        issue.title,
        issue.description ?? "",
        issue.status,
        issue.priority,
        issue.assigneeID ?? null,
        issue.parentIssueID ?? null,
        issue.branch ?? null,
        issue.prURL ?? null,
        JSON.stringify(issue.touchedScopes ?? []),
        sortOrder,
        syncSeq,
        issue.createdAt,
        issue.updatedAt ?? issue.createdAt,
      )
      sql.exec(`DELETE FROM issue_label_link WHERE issue_id = ?`, id)
      for (const labelID of issue.labelIDs ?? []) {
        sql.exec(`INSERT OR IGNORE INTO issue_label_link (issue_id, label_id) VALUES (?, ?)`, id, labelID)
      }
      counts.issues += 1
    }

    for (const comment of input.issueComments ?? []) {
      const id = comment.id ?? Issue.CommentID.create()
      sql.exec(
        `INSERT OR REPLACE INTO issue_comment (
          id, issue_id, author_id, author_role, author_name, body, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        comment.issueID,
        comment.authorID,
        comment.authorRole ?? "user",
        comment.authorName ?? null,
        comment.body,
        comment.createdAt,
        comment.updatedAt ?? comment.createdAt,
      )
      counts.issueComments += 1
    }

    for (const msg of input.messages ?? []) {
      const id = msg.id ?? Channel.MessageID.create()
      sql.exec(
        `INSERT OR REPLACE INTO social_message (
          id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url,
          body, mentions, references_json, client_message_id, opencode_message_id,
          agent_dispatched, created_at, edited_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)`,
        id,
        msg.channelID,
        tenantID,
        msg.authorUserID,
        msg.authorName,
        msg.authorAvatarURL ?? null,
        msg.body,
        msg.mentions && msg.mentions.length > 0 ? JSON.stringify(msg.mentions) : null,
        msg.references && msg.references.length > 0 ? JSON.stringify(msg.references) : null,
        msg.createdAt,
        msg.editedAt ?? null,
      )
      counts.messages += 1
    }

    for (const reaction of input.reactions ?? []) {
      sql.exec(
        `INSERT OR IGNORE INTO social_message_reaction (message_id, channel_id, emoji, user_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        reaction.messageID,
        reaction.channelID,
        reaction.emoji,
        reaction.userID,
        reaction.createdAt,
      )
      counts.reactions += 1
    }

    for (const mem of input.projectMemory ?? []) {
      const existing = ProjectStore.readMemory(sql, mem.projectID, mem.path)
      ProjectStore.updateMemory(sql, {
        projectID: mem.projectID,
        path: mem.path,
        content: mem.content,
        expectedVersion: existing?.version ?? 0,
        updatedBy: mem.updatedBy,
        now: mem.updatedAt,
      })
      touchedMemoryProjects.add(mem.projectID)
      counts.projectMemory += 1
    }

    for (const dec of input.decisions ?? []) {
      const createdAt = dec.createdAt ?? now
      const created = ProjectStore.createDecision(sql, {
        projectID: dec.projectID,
        sessionID: `ses_staging_${dec.projectID}`,
        question: dec.question,
        options: dec.options.map((opt) => ({ id: opt.id, label: opt.label })),
        now: createdAt,
      })
      if (dec.answeredByID && dec.answeredByName && (dec.optionID || dec.answerText)) {
        ProjectStore.answerDecision(sql, {
          projectID: dec.projectID,
          decisionID: created.id,
          optionID: dec.optionID,
          text: dec.answerText,
          userID: dec.answeredByID,
          userName: dec.answeredByName,
          now: createdAt + 180_000,
        })
      }
      touchedDecisionProjects.add(dec.projectID)
      counts.decisions += 1
    }

    for (const read of input.readStates ?? []) {
      sql.exec(
        `INSERT INTO social_channel_read (user_id, channel_id, last_read_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_seq = excluded.last_read_seq, updated_at = excluded.updated_at`,
        read.userID,
        read.channelID,
        read.lastReadSeq,
        read.updatedAt,
      )
      counts.readStates += 1
    }
  })

  if (input.drainSearch !== false) {
    SearchEngine.drainDirtyQueue(sql, "social", 512)
  }
  if (lastIssueSeq > 0) hooks.broadcastIssuesChanged(lastIssueSeq)
  for (const projectID of touchedMemoryProjects) hooks.broadcastProjectChanged(projectID, "memory")
  for (const projectID of touchedDecisionProjects) hooks.broadcastProjectChanged(projectID, "decisions")

  return json(200, { ok: true, counts })
}
