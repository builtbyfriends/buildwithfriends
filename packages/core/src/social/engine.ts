export * as SocialEngine from "./engine.js"

import { Option, Schema } from "effect"
import { Channel } from "@bwf/schema/channel"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"

/** Per-connection metadata persisted via Cloudflare Durable Object WebSocket `serializeAttachment`. */
export interface ConnectionAttachment {
  readonly userID: User.ID
  readonly name: string
  readonly avatarURL?: string
  readonly role: Tenant.Role
  readonly voiceChannelID?: Channel.ID
  readonly place?: string
  readonly placeAt?: number
  readonly awaySince?: number
}

export type SqlStorageValue = ArrayBuffer | string | number | null

export type SqlRows<Row> = { readonly toArray: () => Array<Row>; readonly [Symbol.iterator]?: () => Iterator<Row> }

/** Synchronous SQLite interface compatible with Cloudflare Durable Object `ctx.storage.sql`. */
export interface SqlStorageAdapter {
  readonly exec: <Row extends Record<string, unknown> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ) => SqlRows<Row>
  readonly transactionSync?: <T>(fn: () => T) => T
}

export function runSqlTransaction<T>(sql: SqlStorageAdapter, fn: () => T): T {
  return sql.transactionSync ? sql.transactionSync(fn) : fn()
}

export interface AgentDispatchInput {
  readonly tenantID: Tenant.ID
  readonly channelID: Channel.ID
  readonly openCodeSessionID: string
  readonly promptID?: string
  readonly author: User.Author
  readonly prompt: string
  readonly references?: ReadonlyArray<Channel.Reference>
  readonly attachments?: ReadonlyArray<Channel.Attachment>
  readonly recentMessages: ReadonlyArray<Channel.Message>
}

export interface MediaRecord extends Record<string, unknown> {
  readonly id: string
  readonly tenant_id: string
  readonly channel_id: string | null
  readonly uploader_user_id: string
  readonly filename: string
  readonly mime_type: string
  readonly kind: Channel.AttachmentKind
  readonly size_bytes: number
  readonly blob_hash: string
  readonly width: number | null
  readonly height: number | null
  readonly duration_ms: number | null
  readonly created_at: number
}

export interface SocialMessageRow extends Record<string, unknown> {
  readonly id: string
  readonly channel_id: string
  readonly tenant_id: string
  readonly author_user_id: string
  readonly author_name: string
  readonly author_avatar_url: string | null
  readonly body: string
  /** `Channel.Mention[]` as JSON; null when the message names nobody. */
  readonly mentions: string | null
  /** `Channel.Reference[]` as JSON; null when the message carries no structured references. */
  readonly references?: string | null
  /** `Channel.Attachment[]` as JSON; null when the message has no attachments. */
  readonly attachments?: string | null
  readonly client_message_id: string | null
  readonly opencode_message_id: string | null
  readonly agent_dispatched: number
  readonly created_at: number
  readonly edited_at?: number | null
}

interface ReactionRow extends Record<string, unknown> {
  readonly message_id: string
  readonly emoji: string
  readonly user_id: string
}

export interface ChannelBindingRow extends Record<string, unknown> {
  readonly channel_id: string
  readonly opencode_session_id: string
  readonly updated_at: number
}

export interface VoiceRoomRow extends Record<string, unknown> {
  readonly channel_id: string
  readonly epoch: number
  readonly floor_state: string
  readonly floor_holder_user_id: string | null
  readonly floor_holder_ssrc: number
  readonly ai_raised_hand: number
  readonly ai_raised_topic: string | null
  readonly dave_epoch: number
  readonly sfu_id: string | null
  readonly sfu_endpoint: string | null
  readonly migration_id: number
  readonly updated_at: number
}

export interface VoiceMemberRow extends Record<string, unknown> {
  readonly channel_id: string
  readonly user_id: string
  readonly name: string
  readonly avatar_url: string | null
  readonly role: string
  readonly ssrc: number
  readonly is_ai: number
  readonly model: string | null
  readonly resume_token: string | null
  readonly home_node_id: string | null
  readonly joined_epoch: number
  readonly push_to_address: number
  readonly muted: number
  readonly deafened: number
  readonly connected: number
  readonly last_seen_at: number
}

export interface VoiceMemberSnapshot {
  readonly channelID: Channel.ID
  readonly userID: string
  readonly name: string
  readonly avatarURL?: string
  readonly role: string
  readonly ssrc: number
  readonly isAI: boolean
  readonly model?: string
  readonly resumeToken?: string
  readonly homeNodeID?: string
  readonly joinedEpoch: number
  readonly pushToAddress: boolean
  readonly muted: boolean
  readonly deafened: boolean
  readonly connected: boolean
  readonly lastSeenAt: number
}

export interface VoiceRoomSnapshot {
  readonly channelID: Channel.ID
  readonly epoch: number
  readonly floorState: string
  readonly floorHolderUserID?: string
  readonly floorHolderSSRC: number
  readonly aiRaisedHand: boolean
  readonly aiRaisedTopic?: string
  readonly aiInvited: boolean
  readonly daveEpoch: number
  readonly sfuID?: string
  readonly sfuEndpoint?: string
  readonly migrationID: number
  readonly updatedAt: number
  readonly members: ReadonlyArray<VoiceMemberSnapshot>
}

export type VoiceMutationResult =
  | {
      readonly conflict: false
      readonly epoch: number
      readonly state: VoiceRoomSnapshot
      readonly member?: VoiceMemberSnapshot
    }
  | {
      readonly conflict: true
      readonly currentEpoch: number
      readonly state: VoiceRoomSnapshot | undefined
    }

export type VoiceLeaveResult =
  | {
      readonly conflict: false
      readonly epoch: number
      readonly state: VoiceRoomSnapshot | undefined
    }
  | {
      readonly conflict: true
      readonly currentEpoch: number
      readonly state: VoiceRoomSnapshot | undefined
    }

export type VoiceResumeResult =
  | {
      readonly ok: true
      readonly epoch: number
      readonly state: VoiceRoomSnapshot
      readonly member: VoiceMemberSnapshot
    }
  | {
      readonly ok: false
      readonly reason: "not_found" | "invalid_token" | "conflict"
      readonly currentEpoch: number
      readonly state: VoiceRoomSnapshot | undefined
    }

export type VoiceAiEventInput =
  | {
      readonly type: "thought"
      readonly aiID: string
      readonly turnEpoch: number
      readonly turnID: number
      readonly thoughtText: string
      readonly confidence: number
      readonly timestampMs?: number
      readonly expectedEpoch?: number
    }
  | {
      readonly type: "raise_hand"
      readonly aiID: string
      readonly turnEpoch: number
      readonly topic: string
      readonly confidence: number
      readonly raised: boolean
      readonly timestampMs?: number
      readonly expectedEpoch?: number
    }
  | {
      readonly type: "speculative_barge_in"
      readonly phase: "pause_duck" | "confirm" | "resume"
      readonly speakerUserID?: string
      readonly speakerSSRC?: number
      readonly aiID?: string
      readonly aiSSRC?: number
      readonly turnEpoch?: number
      readonly turnID?: number
      readonly expectedEpoch?: number
    }
  | {
      readonly type: "interrupt"
      readonly speakerUserID?: string
      readonly speakerSSRC?: number
      readonly aiID?: string
      readonly turnEpoch?: number
      readonly expectedEpoch?: number
    }

export interface HistoryCursor {
  readonly createdAt: number
  readonly id?: string
}

const AGENT_MENTION_PATTERN = /(?:^|\s)@(?:agent|opencode)\b/i

/** Initializes SQLite tables inside a Durable Object's `blockConcurrencyWhile` constructor without using `PRAGMA user_version`. */
export function migrateSocialSchema(sql: SqlStorageAdapter): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_message (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      author_user_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      author_avatar_url TEXT,
      body TEXT NOT NULL,
      mentions TEXT,
      client_message_id TEXT,
      opencode_message_id TEXT,
      agent_dispatched INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )
  `)
  const columns = sql.exec<{ readonly name: string }>(`SELECT name FROM pragma_table_info('social_message')`).toArray()
  if (!columns.some((col) => col.name === "client_message_id")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN client_message_id TEXT`)
  }
  if (!columns.some((col) => col.name === "mentions")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN mentions TEXT`)
  }
  if (!columns.some((col) => col.name === "agent_dispatched")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN agent_dispatched INTEGER NOT NULL DEFAULT 0`)
  }
  // Existing messages form the initial snapshot; leave `sync_seq` NULL rather than
  // manufacturing a commit order from wall-clock timestamps.
  if (!columns.some((col) => col.name === "sync_seq")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN sync_seq INTEGER`)
  }
  if (!columns.some((col) => col.name === "invoke_agent")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN invoke_agent INTEGER`)
  }
  if (!columns.some((col) => col.name === "edited_at")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN edited_at INTEGER`)
  }
  if (!columns.some((col) => col.name === "attachments")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN attachments TEXT`)
  }
  if (!columns.some((col) => col.name === "references_json")) {
    sql.exec(`ALTER TABLE social_message ADD COLUMN references_json TEXT`)
  }
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_media (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      channel_id TEXT,
      uploader_user_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      kind TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      blob_hash TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      created_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_media_tenant_created_idx
    ON social_media (tenant_id, created_at)
  `)
  sql.exec(`CREATE TABLE IF NOT EXISTS social_channel_sync (
    channel_id TEXT PRIMARY KEY,
    epoch TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
    head INTEGER NOT NULL DEFAULT 0
  )`)
  sql.exec(`CREATE TABLE IF NOT EXISTS social_message_tombstone (
    channel_id TEXT NOT NULL,
    sync_seq INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (channel_id, sync_seq)
  )`)
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS social_message_sync_idx
    ON social_message(channel_id, sync_seq) WHERE sync_seq IS NOT NULL`)
  // Older writers also fire this trigger on INSERT, so a rolling downgrade cannot
  // silently omit accepted messages from the sync sequence.
  sql.exec(`CREATE TRIGGER IF NOT EXISTS social_message_sequence AFTER INSERT ON social_message BEGIN
    INSERT INTO social_channel_sync(channel_id, head) VALUES (NEW.channel_id, 1)
      ON CONFLICT(channel_id) DO UPDATE SET head = head + 1;
    UPDATE social_message SET sync_seq = (SELECT head FROM social_channel_sync WHERE channel_id = NEW.channel_id)
      WHERE id = NEW.id;
  END`)
  sql.exec(`DROP TRIGGER IF EXISTS social_message_tombstone_delete`)
  sql.exec(`CREATE TRIGGER social_message_tombstone_delete AFTER DELETE ON social_message
    WHEN EXISTS (SELECT 1 FROM social_message WHERE channel_id = OLD.channel_id)
    BEGIN
      INSERT OR REPLACE INTO social_message_tombstone(channel_id, sync_seq, message_id)
        SELECT OLD.channel_id, OLD.sync_seq, OLD.id WHERE OLD.sync_seq IS NOT NULL;
      INSERT INTO social_channel_sync(channel_id, head) VALUES (OLD.channel_id, 1)
        ON CONFLICT(channel_id) DO UPDATE SET head = head + 1;
      INSERT OR REPLACE INTO social_message_tombstone(channel_id, sync_seq, message_id)
        VALUES (OLD.channel_id, (SELECT head FROM social_channel_sync WHERE channel_id = OLD.channel_id), OLD.id);
    END`)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_message_channel_created_idx
    ON social_message (channel_id, created_at, id)
  `)
  sql.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS social_message_client_dedup_idx
    ON social_message (channel_id, author_user_id, client_message_id)
    WHERE client_message_id IS NOT NULL
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_message_reaction (
      message_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, emoji, user_id)
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_message_reaction_channel_message_idx
    ON social_message_reaction (channel_id, message_id)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_channel_read (
      user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, channel_id)
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_channel_read_channel_idx
    ON social_channel_read (channel_id)
  `)
  // A previous service version deletes the messages but knows nothing about
  // positions. Retire the epoch and clear read markers when removing the final row.
  sql.exec(`DROP TRIGGER IF EXISTS social_message_empty`)
  sql.exec(`CREATE TRIGGER social_message_empty AFTER DELETE ON social_message
    WHEN NOT EXISTS (SELECT 1 FROM social_message WHERE channel_id = OLD.channel_id)
    BEGIN
      DELETE FROM social_message_tombstone WHERE channel_id = OLD.channel_id;
      DELETE FROM social_channel_sync WHERE channel_id = OLD.channel_id;
      DELETE FROM social_channel_read WHERE channel_id = OLD.channel_id;
    END`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_channel_binding (
      channel_id TEXT PRIMARY KEY,
      opencode_session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_session_dispatch (
      channel_id TEXT NOT NULL,
      opencode_session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      message_created_at INTEGER NOT NULL,
      dispatched_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, opencode_session_id, message_id)
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_session_dispatch_watermark_idx
    ON social_session_dispatch (channel_id, opencode_session_id, message_created_at, message_id)
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_member (
      user_id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      name TEXT,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_last_seen (
      user_id TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_attention_claim (
      dedup_key TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      title TEXT NOT NULL,
      project_id TEXT,
      thread_id TEXT,
      decision_id TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_attention_claim_user_idx
    ON social_attention_claim (user_id)
  `)
  sql.exec(
    `INSERT OR IGNORE INTO social_migrations (id, applied_at) VALUES (?, ?)`,
    "005_attention_members_and_claims",
    Date.now(),
  )
  sql.exec(
    `INSERT OR IGNORE INTO social_migrations (id, applied_at) VALUES (?, ?)`,
    "005_chat_edits_reactions_reads",
    Date.now(),
  )
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_voice_room (
      channel_id TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL DEFAULT 1,
      floor_state TEXT NOT NULL DEFAULT 'idle',
      floor_holder_user_id TEXT,
      floor_holder_ssrc INTEGER NOT NULL DEFAULT 0,
      ai_raised_hand INTEGER NOT NULL DEFAULT 0,
      ai_raised_topic TEXT,
      dave_epoch INTEGER NOT NULL DEFAULT 1,
      sfu_id TEXT,
      sfu_endpoint TEXT,
      migration_id INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_voice_member (
      channel_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      avatar_url TEXT,
      role TEXT NOT NULL,
      ssrc INTEGER NOT NULL,
      is_ai INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      resume_token TEXT,
      home_node_id TEXT,
      joined_epoch INTEGER NOT NULL,
      push_to_address INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      deafened INTEGER NOT NULL DEFAULT 0,
      connected INTEGER NOT NULL DEFAULT 1,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, user_id)
    )
  `)
  sql.exec(`
    CREATE INDEX IF NOT EXISTS social_voice_member_resume_idx
    ON social_voice_member (channel_id, resume_token)
    WHERE resume_token IS NOT NULL
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS social_voice_counters (
      id INTEGER PRIMARY KEY,
      next_ssrc INTEGER NOT NULL DEFAULT 10000,
      next_migration_id INTEGER NOT NULL DEFAULT 1
    )
  `)
  sql.exec(`INSERT OR IGNORE INTO social_voice_counters (id, next_ssrc, next_migration_id) VALUES (1, 10000, 1)`)
  sql.exec(
    `INSERT OR IGNORE INTO social_migrations (id, applied_at) VALUES (?, ?)`,
    "005_voice_epoch_authority",
    Date.now(),
  )
}

export interface AttentionClaimRecord extends Record<string, unknown> {
  readonly dedup_key: string
  readonly source_kind: string
  readonly title: string
  readonly project_id: string | null
  readonly thread_id: string | null
  readonly decision_id: string | null
  readonly user_id: string
  readonly user_name: string
  readonly updated_at: number
}

export function setTenantID(sql: SqlStorageAdapter, tenantID: Tenant.ID): void {
  sql.exec(
    `INSERT INTO social_meta (key, value) VALUES ('tenant_id', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    tenantID,
  )
}

export function getTenantID(sql: SqlStorageAdapter): Tenant.ID | undefined {
  const row = sql
    .exec<{ readonly value: string }>(`SELECT value FROM social_meta WHERE key = 'tenant_id' LIMIT 1`)
    .toArray()[0]
  return row ? Tenant.ID.make(row.value) : undefined
}

export function upsertMember(
  sql: SqlStorageAdapter,
  userID: User.ID,
  role: Tenant.Role,
  name?: string,
  now = Date.now(),
): void {
  sql.exec(
    `INSERT INTO social_member (user_id, role, name, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       role = excluded.role,
       name = COALESCE(excluded.name, social_member.name),
       updated_at = excluded.updated_at`,
    userID,
    role,
    name ?? null,
    now,
  )
}

export function removeMember(sql: SqlStorageAdapter, userID: User.ID): void {
  sql.exec(`DELETE FROM social_member WHERE user_id = ?`, userID)
  sql.exec(`DELETE FROM social_last_seen WHERE user_id = ?`, userID)
}

/** Keeps when the last connection of a member closed. */
export function markSeen(sql: SqlStorageAdapter, userID: User.ID, now = Date.now()): void {
  if (!isMember(sql, userID)) return
  sql.exec(
    `INSERT INTO social_last_seen (user_id, seen_at) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET seen_at = excluded.seen_at`,
    userID,
    now,
  )
}

export function lastSeen(sql: SqlStorageAdapter, userID: User.ID): number | undefined {
  return sql
    .exec<{ readonly seen_at: number }>(`SELECT seen_at FROM social_last_seen WHERE user_id = ? LIMIT 1`, userID)
    .toArray()[0]?.seen_at
}

export function listLastSeen(
  sql: SqlStorageAdapter,
): ReadonlyArray<{ readonly userID: User.ID; readonly seenAt: number }> {
  return sql
    .exec<{ readonly user_id: string; readonly seen_at: number }>(`SELECT user_id, seen_at FROM social_last_seen`)
    .toArray()
    .map((row) => ({ userID: User.ID.make(row.user_id), seenAt: row.seen_at }))
}

export function isMember(sql: SqlStorageAdapter, userID: User.ID): boolean {
  const row = sql
    .exec<{ readonly user_id: string }>(`SELECT user_id FROM social_member WHERE user_id = ? LIMIT 1`, userID)
    .toArray()[0]
  return row !== undefined
}

export function listMemberIDs(sql: SqlStorageAdapter): Array<User.ID> {
  return sql
    .exec<{ readonly user_id: string }>(`SELECT user_id FROM social_member ORDER BY user_id ASC`)
    .toArray()
    .map((row) => User.ID.make(row.user_id))
}

export function getAttentionClaim(sql: SqlStorageAdapter, dedupKey: string): AttentionClaimRecord | undefined {
  return sql
    .exec<AttentionClaimRecord>(
      `SELECT dedup_key, source_kind, title, project_id, thread_id, decision_id, user_id, user_name, updated_at
       FROM social_attention_claim WHERE dedup_key = ? LIMIT 1`,
      dedupKey,
    )
    .toArray()[0]
}

export function upsertAttentionClaim(
  sql: SqlStorageAdapter,
  input: {
    readonly dedup_key: string
    readonly source_kind?: string
    readonly title?: string
    readonly project_id?: string | null
    readonly thread_id?: string | null
    readonly decision_id?: string | null
    readonly user_id: User.ID
    readonly user_name: string
    readonly now?: number
  },
): void {
  const existing = getAttentionClaim(sql, input.dedup_key)
  sql.exec(
    `INSERT INTO social_attention_claim (dedup_key, source_kind, title, project_id, thread_id, decision_id, user_id, user_name, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dedup_key) DO UPDATE SET
       source_kind = excluded.source_kind,
       title = excluded.title,
       project_id = excluded.project_id,
       thread_id = excluded.thread_id,
       decision_id = excluded.decision_id,
       user_id = excluded.user_id,
       user_name = excluded.user_name,
       updated_at = excluded.updated_at`,
    input.dedup_key,
    input.source_kind ?? existing?.source_kind ?? "",
    input.title ?? existing?.title ?? "",
    input.project_id !== undefined ? input.project_id : (existing?.project_id ?? null),
    input.thread_id !== undefined ? input.thread_id : (existing?.thread_id ?? null),
    input.decision_id !== undefined ? input.decision_id : (existing?.decision_id ?? null),
    input.user_id,
    input.user_name,
    input.now ?? Date.now(),
  )
}

export function clearAttentionClaim(sql: SqlStorageAdapter, dedupKey: string): AttentionClaimRecord | undefined {
  const existing = getAttentionClaim(sql, dedupKey)
  if (existing) {
    sql.exec(`DELETE FROM social_attention_claim WHERE dedup_key = ?`, dedupKey)
  }
  return existing
}

export function clearUserAttentionClaims(sql: SqlStorageAdapter, userID: User.ID): Array<AttentionClaimRecord> {
  const claims = sql
    .exec<AttentionClaimRecord>(
      `SELECT dedup_key, source_kind, title, project_id, thread_id, decision_id, user_id, user_name, updated_at
       FROM social_attention_claim WHERE user_id = ?`,
      userID,
    )
    .toArray()
  if (claims.length > 0) {
    sql.exec(`DELETE FROM social_attention_claim WHERE user_id = ?`, userID)
  }
  return claims
}

export function shouldInvokeAgent(body: string, explicitInvoke?: boolean): boolean {
  if (explicitInvoke === true) return true
  if (explicitInvoke === false) return false
  return AGENT_MENTION_PATTERN.test(body)
}

/** The mentions `body` really writes as `@name`, in any case, one per person. */
export function mentionsIn(body: string, mentions: ReadonlyArray<Channel.Mention>): ReadonlyArray<Channel.Mention> {
  const written = body.toLowerCase()
  return mentions.filter(
    (mention, index) =>
      written.includes(`@${mention.name.toLowerCase()}`) &&
      mentions.findIndex((other) => other.userID === mention.userID) === index,
  )
}

/** Deduplicates structured entity references by `(kind, id)` and caps count to keep wire payloads bounded. */
export function referencesIn(
  references: ReadonlyArray<Channel.Reference> | undefined,
): ReadonlyArray<Channel.Reference> {
  if (!references || references.length === 0) return []
  const seen = new Set<string>()
  const out: Array<Channel.Reference> = []
  for (const ref of references) {
    const key = `${ref.kind}:${ref.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ref)
    if (out.length >= 32) break
  }
  return out
}

export function bindChannelSession(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  openCodeSessionID: string,
  now = Date.now(),
): void {
  sql.exec(
    `INSERT INTO social_channel_binding (channel_id, opencode_session_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET opencode_session_id = excluded.opencode_session_id, updated_at = excluded.updated_at`,
    channelID,
    openCodeSessionID,
    now,
  )
}

/** Forgets a deleted channel: its messages, reactions, read markers, agent session binding, voice state, and dispatch watermarks. */
export function deleteChannel(sql: SqlStorageAdapter, channelID: Channel.ID): void {
  runSqlTransaction(sql, () => {
    sql.exec(`DELETE FROM social_message_reaction WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_channel_read WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_message_tombstone WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_message WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_channel_binding WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_session_dispatch WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_channel_sync WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_voice_member WHERE channel_id = ?`, channelID)
    sql.exec(`DELETE FROM social_voice_room WHERE channel_id = ?`, channelID)
  })
}

export function getChannelSession(sql: SqlStorageAdapter, channelID: Channel.ID): string | undefined {
  const rows = sql
    .exec<ChannelBindingRow>(
      `SELECT channel_id, opencode_session_id, updated_at FROM social_channel_binding WHERE channel_id = ?`,
      channelID,
    )
    .toArray()
  return rows[0]?.opencode_session_id
}

function groupReactions(
  rows: ReadonlyArray<{ readonly emoji: string; readonly user_id: string }>,
): ReadonlyArray<Channel.Reaction> {
  const byEmoji = new Map<string, Array<User.ID>>()
  rows.forEach((row) => {
    const existing = byEmoji.get(row.emoji)
    if (existing) {
      existing.push(User.ID.make(row.user_id))
      return
    }
    byEmoji.set(row.emoji, [User.ID.make(row.user_id)])
  })
  return Array.from(byEmoji.entries()).map(([emoji, userIDs]) => ({ emoji, userIDs }))
}

export function reactionsByMessageID(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  messageIDs?: ReadonlyArray<string>,
): ReadonlyMap<string, ReadonlyArray<Channel.Reaction>> {
  const rows: Array<ReactionRow> = []
  if (messageIDs !== undefined) {
    if (messageIDs.length === 0) return new Map()
    for (let i = 0; i < messageIDs.length; i += 500) {
      const chunk = messageIDs.slice(i, i + 500)
      const placeholders = chunk.map(() => "?").join(", ")
      rows.push(
        ...sql
          .exec<ReactionRow>(
            `SELECT message_id, emoji, user_id
             FROM social_message_reaction
             WHERE channel_id = ? AND message_id IN (${placeholders})
             ORDER BY created_at ASC, rowid ASC`,
            channelID,
            ...chunk,
          )
          .toArray(),
      )
    }
  }
  if (messageIDs === undefined) {
    rows.push(
      ...sql
        .exec<ReactionRow>(
          `SELECT message_id, emoji, user_id
           FROM social_message_reaction
           WHERE channel_id = ?
           ORDER BY created_at ASC, rowid ASC`,
          channelID,
        )
        .toArray(),
    )
  }
  const byMessage = new Map<string, Array<ReactionRow>>()
  rows.forEach((row) => {
    const list = byMessage.get(row.message_id)
    if (list) {
      list.push(row)
      return
    }
    byMessage.set(row.message_id, [row])
  })
  const result = new Map<string, ReadonlyArray<Channel.Reaction>>()
  byMessage.forEach((list, messageID) => {
    result.set(messageID, groupReactions(list))
  })
  return result
}

export function classifyAttachmentKind(mimeType: string, filename = ""): Channel.AttachmentKind {
  const mime = mimeType.toLowerCase().split(";")[0]?.trim() ?? ""
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  if (mime.startsWith("audio/")) return "audio"
  const ext = filename.toLowerCase().split(".").pop() ?? ""
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"].includes(ext)) return "image"
  if (["mp4", "webm", "mov", "m4v", "mkv"].includes(ext)) return "video"
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(ext)) return "audio"
  return "file"
}

export function mediaRecordToAttachment(record: MediaRecord): Channel.Attachment {
  return {
    id: Channel.AttachmentID.make(record.id),
    name: record.filename,
    mimeType: record.mime_type,
    size: record.size_bytes,
    kind: record.kind,
    url: `/t/${record.tenant_id}/social/media/${record.id}`,
    ...(record.width === null ? null : { width: record.width }),
    ...(record.height === null ? null : { height: record.height }),
    ...(record.duration_ms === null ? null : { durationMs: record.duration_ms }),
  }
}

export function recordMedia(
  sql: SqlStorageAdapter,
  input: {
    readonly id?: Channel.AttachmentID
    readonly tenantID: Tenant.ID
    readonly channelID?: Channel.ID
    readonly uploaderUserID: User.ID
    readonly filename: string
    readonly mimeType: string
    readonly kind?: Channel.AttachmentKind
    readonly sizeBytes: number
    readonly blobHash: string
    readonly width?: number
    readonly height?: number
    readonly durationMs?: number
    readonly now?: number
  },
): Channel.Attachment {
  const id = input.id ?? Channel.AttachmentID.create()
  const kind = input.kind ?? classifyAttachmentKind(input.mimeType, input.filename)
  const createdAt = input.now ?? Date.now()
  sql.exec(
    `INSERT INTO social_media (
      id, tenant_id, channel_id, uploader_user_id, filename, mime_type, kind, size_bytes, blob_hash, width, height, duration_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.tenantID,
    input.channelID ?? null,
    input.uploaderUserID,
    input.filename,
    input.mimeType,
    kind,
    input.sizeBytes,
    input.blobHash,
    input.width ?? null,
    input.height ?? null,
    input.durationMs ?? null,
    createdAt,
  )
  return mediaRecordToAttachment({
    id,
    tenant_id: input.tenantID,
    channel_id: input.channelID ?? null,
    uploader_user_id: input.uploaderUserID,
    filename: input.filename,
    mime_type: input.mimeType,
    kind,
    size_bytes: input.sizeBytes,
    blob_hash: input.blobHash,
    width: input.width ?? null,
    height: input.height ?? null,
    duration_ms: input.durationMs ?? null,
    created_at: createdAt,
  })
}

export function getMedia(sql: SqlStorageAdapter, tenantID: Tenant.ID, mediaID: string): MediaRecord | undefined {
  return sql
    .exec<MediaRecord>(
      `SELECT id, tenant_id, channel_id, uploader_user_id, filename, mime_type, kind, size_bytes, blob_hash, width, height, duration_ms, created_at
       FROM social_media
       WHERE id = ? AND tenant_id = ?
       LIMIT 1`,
      mediaID,
      tenantID,
    )
    .toArray()[0]
}

/** Resolves client-referenced attachments against `social_media` so callers cannot forge URLs or sizes. */
export function resolveAttachments(
  sql: SqlStorageAdapter,
  tenantID: Tenant.ID,
  requested: ReadonlyArray<Channel.Attachment> | undefined,
): ReadonlyArray<Channel.Attachment> {
  if (!requested || requested.length === 0) return []
  const seen = new Set<string>()
  const uniqueIDs: Array<string> = []
  for (const item of requested) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    uniqueIDs.push(item.id)
  }
  if (uniqueIDs.length === 0) return []
  const byID = new Map<string, MediaRecord>()
  for (let i = 0; i < uniqueIDs.length; i += 500) {
    const chunk = uniqueIDs.slice(i, i + 500)
    const placeholders = chunk.map(() => "?").join(", ")
    const records = sql
      .exec<MediaRecord>(
        `SELECT id, tenant_id, channel_id, uploader_user_id, filename, mime_type, kind, size_bytes, blob_hash, width, height, duration_ms, created_at
         FROM social_media
         WHERE tenant_id = ? AND id IN (${placeholders})`,
        tenantID,
        ...chunk,
      )
      .toArray()
    for (const record of records) {
      byID.set(record.id, record)
    }
  }
  return uniqueIDs.flatMap((id) => {
    const record = byID.get(id)
    return record ? [mediaRecordToAttachment(record)] : []
  })
}

const decodeMentions = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Channel.Mention)))
const decodeReferences = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Channel.Reference)))
const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Channel.Attachment)))

export function rowToMessage(row: SocialMessageRow, reactions?: ReadonlyArray<Channel.Reaction>): Channel.Message {
  return new Channel.Message({
    id: Channel.MessageID.make(row.id),
    channelID: Channel.ID.make(row.channel_id),
    tenantID: Tenant.ID.make(row.tenant_id),
    author: new User.Author({
      userID: User.ID.make(row.author_user_id),
      name: row.author_name,
      avatarURL: row.author_avatar_url ?? undefined,
    }),
    body: row.body,
    mentions: row.mentions ? Option.getOrUndefined(decodeMentions(row.mentions)) : undefined,
    references: row.references ? Option.getOrUndefined(decodeReferences(row.references)) : undefined,
    attachments: row.attachments ? Option.getOrUndefined(decodeAttachments(row.attachments)) : undefined,
    clientMessageID: row.client_message_id ?? undefined,
    openCodeMessageID: row.opencode_message_id ?? undefined,
    createdAt: row.created_at,
    editedAt: row.edited_at ?? undefined,
    reactions: reactions && reactions.length > 0 ? reactions : undefined,
  })
}

const BURST_DEDUP_WINDOW_MS = 2_000

export function appendMessageIdempotent(
  sql: SqlStorageAdapter,
  input: {
    readonly id?: Channel.MessageID
    readonly clientMessageID?: string
    readonly invokeAgent?: boolean
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly author: User.Author
    readonly body: string
    readonly mentions?: ReadonlyArray<Channel.Mention>
    readonly references?: ReadonlyArray<Channel.Reference>
    readonly attachments?: ReadonlyArray<Channel.Attachment>
    readonly openCodeMessageID?: string
    readonly now?: number
  },
): {
  readonly message: Channel.Message
  readonly inserted: boolean
  readonly agentDispatched: boolean
  readonly conflict?: boolean
} {
  const clientMessageID = input.clientMessageID?.trim() || undefined
  const createdAt = input.now ?? Date.now()
  const references = referencesIn(input.references)
  if (clientMessageID) {
    const existing = sql
      .exec<SocialMessageRow & { invoke_agent: number | null }>(
        `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, invoke_agent
         FROM social_message
         WHERE channel_id = ? AND author_user_id = ? AND client_message_id = ?
         LIMIT 1`,
        input.channelID,
        input.author.userID,
        clientMessageID,
      )
      .toArray()[0]
    if (existing) {
      const message = rowToMessage(existing)
      return {
        message,
        conflict: !sameMessagePayload(message, existing.invoke_agent, input, references),
        inserted: false,
        agentDispatched: existing.agent_dispatched === 1,
      }
    }
  }

  if (input.id) {
    const existingByID = sql
      .exec<SocialMessageRow>(
        `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at
         FROM social_message
         WHERE id = ?
         LIMIT 1`,
        input.id,
      )
      .toArray()[0]
    if (existingByID) {
      return {
        message: rowToMessage(existingByID),
        inserted: false,
        agentDispatched: existingByID.agent_dispatched === 1,
      }
    }
  }

  if (!input.id) {
    const recent = sql
      .exec<SocialMessageRow & { invoke_agent: number | null }>(
        `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, invoke_agent
         FROM social_message
         WHERE channel_id = ? AND created_at >= ? AND created_at <= ?
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
        input.channelID,
        createdAt - BURST_DEDUP_WINDOW_MS,
        createdAt,
      )
      .toArray()
    const duplicate = recent.find((row) => {
      if (row.author_user_id !== input.author.userID || row.body !== input.body) return false
      return sameMessagePayload(rowToMessage(row), row.invoke_agent, input, references)
    })
    if (duplicate) {
      return {
        message: rowToMessage(duplicate),
        inserted: false,
        agentDispatched: duplicate.agent_dispatched === 1,
      }
    }
  }

  const id = input.id ?? Channel.MessageID.create()
  sql.exec(
    `INSERT INTO social_message (
      id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json, attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, invoke_agent
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    id,
    input.channelID,
    input.tenantID,
    input.author.userID,
    input.author.name,
    input.author.avatarURL ?? null,
    input.body,
    input.mentions?.length ? JSON.stringify(input.mentions) : null,
    references.length ? JSON.stringify(references) : null,
    input.attachments?.length ? JSON.stringify(input.attachments) : null,
    clientMessageID ?? null,
    input.openCodeMessageID ?? null,
    createdAt,
    shouldInvokeAgent(input.body, input.invokeAgent) ? 1 : 0,
  )
  return {
    inserted: true,
    agentDispatched: false,
    message: new Channel.Message({
      id,
      channelID: input.channelID,
      tenantID: input.tenantID,
      author: input.author,
      body: input.body,
      mentions: input.mentions?.length ? input.mentions : undefined,
      references: references.length ? references : undefined,
      attachments: input.attachments?.length ? input.attachments : undefined,
      clientMessageID,
      openCodeMessageID: input.openCodeMessageID,
      createdAt,
    }),
  }
}

function sameMessagePayload(
  message: Channel.Message,
  existingInvokeAgent: number | null,
  input: {
    readonly body: string
    readonly invokeAgent?: boolean
    readonly mentions?: ReadonlyArray<Channel.Mention>
    readonly attachments?: ReadonlyArray<Channel.Attachment>
  },
  references: ReadonlyArray<Channel.Reference>,
) {
  const intent = existingInvokeAgent === null ? shouldInvokeAgent(message.body) : existingInvokeAgent === 1
  if (message.body !== input.body) return false
  if (intent !== shouldInvokeAgent(input.body, input.invokeAgent)) return false
  if ((message.mentions?.length ?? 0) !== (input.mentions?.length ?? 0)) return false
  if (
    (message.mentions ?? []).some(
      (mention, i) => mention.name !== input.mentions?.[i]?.name || mention.userID !== input.mentions?.[i]?.userID,
    )
  ) {
    return false
  }
  if ((message.references?.length ?? 0) !== references.length) return false
  if (
    (message.references ?? []).some(
      (ref, i) =>
        ref.kind !== references[i]?.kind || ref.id !== references[i]?.id || ref.label !== references[i]?.label,
    )
  ) {
    return false
  }
  if ((message.attachments?.length ?? 0) !== (input.attachments?.length ?? 0)) return false
  return !(message.attachments ?? []).some((att, i) => att.id !== input.attachments?.[i]?.id)
}

export function isMessageDispatchedToSession(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  openCodeSessionID: string,
  messageID: Channel.MessageID,
): boolean {
  const row = sql
    .exec<{ readonly message_id: string }>(
      `SELECT message_id FROM social_session_dispatch
       WHERE channel_id = ? AND opencode_session_id = ? AND message_id = ?
       LIMIT 1`,
      channelID,
      openCodeSessionID,
      messageID,
    )
    .toArray()[0]
  return row !== undefined
}

export function markAgentDispatched(
  sql: SqlStorageAdapter,
  messageID: Channel.MessageID,
  openCodeSessionID: string,
  channelID: Channel.ID,
  messageCreatedAt: number,
  openCodeMessageID?: string,
): void {
  runSqlTransaction(sql, () => {
    sql.exec(
      `UPDATE social_message
       SET agent_dispatched = 1, opencode_message_id = COALESCE(?, opencode_message_id)
       WHERE id = ?`,
      openCodeMessageID ?? null,
      messageID,
    )
    sql.exec(
      `INSERT OR IGNORE INTO social_session_dispatch (
        channel_id, opencode_session_id, message_id, message_created_at, dispatched_at
      ) VALUES (?, ?, ?, ?, ?)`,
      channelID,
      openCodeSessionID,
      messageID,
      messageCreatedAt,
      Date.now(),
    )
  })
}

export function appendMessage(
  sql: SqlStorageAdapter,
  input: {
    readonly id?: Channel.MessageID
    readonly clientMessageID?: string
    readonly tenantID: Tenant.ID
    readonly channelID: Channel.ID
    readonly author: User.Author
    readonly body: string
    readonly mentions?: ReadonlyArray<Channel.Mention>
    readonly references?: ReadonlyArray<Channel.Reference>
    readonly attachments?: ReadonlyArray<Channel.Attachment>
    readonly openCodeMessageID?: string
    readonly now?: number
  },
): Channel.Message {
  return appendMessageIdempotent(sql, input).message
}

/**
 * Returns only the human messages posted since the last message successfully dispatched
 * to `(channelID, openCodeSessionID)`. Rebinding a channel to a new session naturally yields
 * the full channel history to the new session without arbitrary caps or duplicate context.
 */
export function listMessagesSinceLastDispatch(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  openCodeSessionID: string,
  excludeMessageID: Channel.MessageID,
): ReadonlyArray<Channel.Message> {
  const lastDispatched = sql
    .exec<{ readonly message_created_at: number; readonly message_id: string }>(
      `SELECT message_created_at, message_id
       FROM social_session_dispatch
       WHERE channel_id = ? AND opencode_session_id = ? AND message_id != ?
       ORDER BY message_created_at DESC, message_id DESC
       LIMIT 1`,
      channelID,
      openCodeSessionID,
      excludeMessageID,
    )
    .toArray()[0]

  const rows = lastDispatched
    ? sql
        .exec<SocialMessageRow>(
          `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at
           FROM social_message
           WHERE channel_id = ? AND id != ?
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC`,
          channelID,
          excludeMessageID,
          lastDispatched.message_created_at,
          lastDispatched.message_created_at,
          lastDispatched.message_id,
        )
        .toArray()
    : sql
        .exec<SocialMessageRow>(
          `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at
           FROM social_message
           WHERE channel_id = ? AND id != ?
           ORDER BY created_at ASC, id ASC`,
          channelID,
          excludeMessageID,
        )
        .toArray()

  return rows.map((row) => rowToMessage(row))
}

const DEFAULT_RECENT_MESSAGES_LIMIT = 500
const MAX_RECENT_MESSAGES_LIMIT = 1000

export function listRecentMessages(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  limit?: number,
  before?: number | HistoryCursor,
): ReadonlyArray<Channel.Message> {
  const effectiveLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), MAX_RECENT_MESSAGES_LIMIT)
      : DEFAULT_RECENT_MESSAGES_LIMIT
  const cursor: HistoryCursor | undefined =
    typeof before === "number"
      ? Number.isFinite(before)
        ? { createdAt: before }
        : undefined
      : before && Number.isFinite(before.createdAt)
        ? before
        : undefined

  const rows = cursor
    ? cursor.id
      ? sql
          .exec<SocialMessageRow>(
            `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, edited_at
             FROM social_message
             WHERE channel_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            channelID,
            cursor.createdAt,
            cursor.createdAt,
            cursor.id,
            effectiveLimit,
          )
          .toArray()
          .reverse()
      : sql
          .exec<SocialMessageRow>(
            `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, edited_at
             FROM social_message
             WHERE channel_id = ? AND created_at < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            channelID,
            cursor.createdAt,
            effectiveLimit,
          )
          .toArray()
          .reverse()
    : sql
        .exec<SocialMessageRow>(
          `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, references_json AS "references", attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, edited_at
           FROM social_message
           WHERE channel_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
          channelID,
          effectiveLimit,
        )
        .toArray()
        .reverse()
  const reactions = reactionsByMessageID(
    sql,
    channelID,
    rows.map((row) => row.id),
  )
  return rows.map((row) => rowToMessage(row, reactions.get(row.id)))
}

export function editMessage(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly messageID: Channel.MessageID
    readonly actorUserID: User.ID
    readonly body: string
    readonly mentions?: ReadonlyArray<Channel.Mention>
    readonly now?: number
  },
):
  | { readonly ok: true; readonly message: Channel.Message }
  | { readonly ok: false; readonly reason: "not_found" | "forbidden" } {
  const existing = sql
    .exec<SocialMessageRow>(
      `SELECT id, channel_id, tenant_id, author_user_id, author_name, author_avatar_url, body, mentions, attachments, client_message_id, opencode_message_id, agent_dispatched, created_at, edited_at
       FROM social_message
       WHERE id = ? AND channel_id = ?
       LIMIT 1`,
      input.messageID,
      input.channelID,
    )
    .toArray()[0]
  if (!existing) return { ok: false, reason: "not_found" }
  if (existing.author_user_id !== input.actorUserID) return { ok: false, reason: "forbidden" }
  const editedAt = input.now ?? Date.now()
  const mentions = input.mentions?.length ? JSON.stringify(input.mentions) : null
  sql.exec(
    `UPDATE social_message
     SET body = ?, mentions = ?, edited_at = ?
     WHERE id = ? AND channel_id = ?`,
    input.body,
    mentions,
    editedAt,
    input.messageID,
    input.channelID,
  )
  const reactionRows = sql
    .exec<{ readonly emoji: string; readonly user_id: string }>(
      `SELECT emoji, user_id
       FROM social_message_reaction
       WHERE message_id = ?
       ORDER BY created_at ASC, rowid ASC`,
      input.messageID,
    )
    .toArray()
  return {
    ok: true,
    message: rowToMessage(
      { ...existing, body: input.body, mentions, edited_at: editedAt },
      groupReactions(reactionRows),
    ),
  }
}

export function deleteMessage(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly messageID: Channel.MessageID
    readonly actorUserID: User.ID
    readonly allowManage: boolean
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: "not_found" | "forbidden" } {
  return runSqlTransaction(sql, () => {
    const existing = sql
      .exec<{ readonly id: string; readonly author_user_id: string }>(
        `SELECT id, author_user_id
         FROM social_message
         WHERE id = ? AND channel_id = ?
         LIMIT 1`,
        input.messageID,
        input.channelID,
      )
      .toArray()[0]
    if (!existing) return { ok: false, reason: "not_found" }
    if (existing.author_user_id !== input.actorUserID && !input.allowManage) {
      return { ok: false, reason: "forbidden" }
    }
    sql.exec(`DELETE FROM social_message_reaction WHERE message_id = ?`, input.messageID)
    sql.exec(`DELETE FROM social_message WHERE id = ? AND channel_id = ?`, input.messageID, input.channelID)
    return { ok: true }
  })
}

export function toggleReaction(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly messageID: Channel.MessageID
    readonly emoji: string
    readonly userID: User.ID
    readonly now?: number
  },
): { readonly ok: true; readonly added: boolean } | { readonly ok: false; readonly reason: "not_found" } {
  const message = sql
    .exec<{
      readonly id: string
    }>(`SELECT id FROM social_message WHERE id = ? AND channel_id = ? LIMIT 1`, input.messageID, input.channelID)
    .toArray()[0]
  if (!message) return { ok: false, reason: "not_found" }
  const existing = sql
    .exec<{ readonly message_id: string }>(
      `SELECT message_id
       FROM social_message_reaction
       WHERE message_id = ? AND emoji = ? AND user_id = ?
       LIMIT 1`,
      input.messageID,
      input.emoji,
      input.userID,
    )
    .toArray()[0]
  if (existing) {
    sql.exec(
      `DELETE FROM social_message_reaction WHERE message_id = ? AND emoji = ? AND user_id = ?`,
      input.messageID,
      input.emoji,
      input.userID,
    )
    return { ok: true, added: false }
  }
  sql.exec(
    `INSERT INTO social_message_reaction (message_id, channel_id, emoji, user_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    input.messageID,
    input.channelID,
    input.emoji,
    input.userID,
    input.now ?? Date.now(),
  )
  return { ok: true, added: true }
}

export function markChannelRead(
  sql: SqlStorageAdapter,
  input: {
    readonly userID: User.ID
    readonly channelID: Channel.ID
    readonly seq?: number
    readonly now?: number
  },
): Channel.ReadState {
  const head =
    sql
      .exec<{ readonly head: number }>(`SELECT head FROM social_channel_sync WHERE channel_id = ?`, input.channelID)
      .toArray()[0]?.head ?? 0
  const requested =
    input.seq !== undefined && Number.isFinite(input.seq) ? Math.min(head, Math.max(0, Math.floor(input.seq))) : head
  const now = input.now ?? Date.now()
  sql.exec(
    `INSERT INTO social_channel_read (user_id, channel_id, last_read_seq, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, channel_id) DO UPDATE SET
       last_read_seq = MAX(last_read_seq, excluded.last_read_seq),
       updated_at = excluded.updated_at`,
    input.userID,
    input.channelID,
    requested,
    now,
  )
  const lastReadSeq =
    sql
      .exec<{
        readonly last_read_seq: number
      }>(
        `SELECT last_read_seq FROM social_channel_read WHERE user_id = ? AND channel_id = ?`,
        input.userID,
        input.channelID,
      )
      .toArray()[0]?.last_read_seq ?? requested
  const unreadCount =
    sql
      .exec<{ readonly count: number }>(
        `SELECT COUNT(*) AS count
         FROM social_message
         WHERE channel_id = ? AND sync_seq IS NOT NULL AND sync_seq > ? AND author_user_id != ?`,
        input.channelID,
        lastReadSeq,
        input.userID,
      )
      .toArray()[0]?.count ?? 0
  return { channelID: input.channelID, lastReadSeq, unreadCount }
}

export function listReadStates(sql: SqlStorageAdapter, userID: User.ID): ReadonlyArray<Channel.ReadState> {
  const rows = sql
    .exec<{ readonly channel_id: string; readonly last_read_seq: number; readonly unread_count: number }>(
      `SELECT
         s.channel_id AS channel_id,
         COALESCE(r.last_read_seq, 0) AS last_read_seq,
         (
           SELECT COUNT(*)
           FROM social_message m
           WHERE m.channel_id = s.channel_id
             AND m.sync_seq IS NOT NULL
             AND m.sync_seq > COALESCE(r.last_read_seq, 0)
             AND m.author_user_id != ?
         ) AS unread_count
       FROM (
         SELECT channel_id FROM social_channel_sync WHERE head > 0
         UNION
         SELECT channel_id FROM social_channel_read WHERE user_id = ?
       ) s
       LEFT JOIN social_channel_read r
         ON r.channel_id = s.channel_id AND r.user_id = ?
       ORDER BY s.channel_id`,
      userID,
      userID,
      userID,
    )
    .toArray()
  return rows.map((row) => ({
    channelID: Channel.ID.make(row.channel_id),
    lastReadSeq: row.last_read_seq,
    unreadCount: row.unread_count,
  }))
}

/** Derives deduplicated online users from active hibernatable WebSocket attachments. */
export function onlineUsers(attachments: ReadonlyArray<ConnectionAttachment>): ReadonlyArray<User.ID> {
  return Array.from(new Set(attachments.map((entry) => entry.userID)))
}

/** Derives deduplicated voice channel participants from active hibernatable WebSocket attachments. */
export function voiceRoster(
  attachments: ReadonlyArray<ConnectionAttachment>,
  channelID: Channel.ID,
): ReadonlyArray<User.Author> {
  const byUser = new Map<User.ID, User.Author>()
  attachments
    .filter((entry) => entry.voiceChannelID === channelID)
    .forEach((entry) => {
      if (!byUser.has(entry.userID)) {
        byUser.set(
          entry.userID,
          new User.Author({
            userID: entry.userID,
            name: entry.name,
            avatarURL: entry.avatarURL,
          }),
        )
      }
    })
  return Array.from(byUser.values())
}

/** Returns every voice channel that currently has participants along with its deduplicated roster. */
export function allVoiceRosters(
  attachments: ReadonlyArray<ConnectionAttachment>,
): ReadonlyArray<{ readonly channelID: Channel.ID; readonly participants: ReadonlyArray<User.Author> }> {
  const channelIDs = Array.from(
    new Set(attachments.flatMap((entry) => (entry.voiceChannelID !== undefined ? [entry.voiceChannelID] : []))),
  )
  return channelIDs.map((channelID) => ({
    channelID,
    participants: voiceRoster(attachments, channelID),
  }))
}

export interface AgentPromptPayload {
  readonly id?: string
  readonly text: string
  readonly metadata: {
    readonly bwfChannelID: Channel.ID
    readonly bwfAuthor: {
      readonly userID: User.ID
      readonly name: string
      readonly avatarURL?: string
    }
    readonly bwfReferences?: ReadonlyArray<Channel.Reference>
    readonly bwfModelOverride?: string
    readonly bwfAttachments?: ReadonlyArray<Channel.Attachment>
  }
}

function formatMessageForTranscript(message: Channel.Message): string {
  const files = message.attachments?.length
    ? ` [Attachments: ${message.attachments.map((a) => `${a.name} (${a.mimeType})`).join(", ")}]`
    : ""
  return `[${message.author.name}]: ${message.body}${files}`
}

/**
 * Formats recent channel messages plus the triggering prompt for upstream OpenCode's
 * `POST /api/session/:sessionID/prompt` contract (`text`, optional idempotent `id`, `metadata`).
 */
export function buildAgentPromptPayload(input: AgentDispatchInput): AgentPromptPayload {
  const transcript = input.recentMessages.map(formatMessageForTranscript).join("\n")
  const attachedSummary = input.attachments?.length
    ? `\nAttached files: ${input.attachments.map((a) => `${a.name} (${a.mimeType}, ${a.url})`).join(", ")}`
    : ""
  const refSummary = input.references?.length
    ? `\nReferenced entities:\n${input.references
        .map((r) => `- [${r.kind}] ${r.label} (id: ${r.id}${r.url ? `, url: ${r.url}` : ""})`)
        .join("\n")}`
    : ""
  const modelRef = input.references?.find((r) => r.kind === "model")
  const promptText = `${input.prompt}${refSummary}${attachedSummary}`.trim()
  const text = transcript
    ? `Recent channel context:\n${transcript}\n\nRequest from ${input.author.name}:\n${promptText}`
    : promptText
  return {
    ...(input.promptID ? { id: input.promptID } : null),
    text,
    metadata: {
      bwfChannelID: input.channelID,
      bwfAuthor: {
        userID: input.author.userID,
        name: input.author.name,
        ...(input.author.avatarURL === undefined ? null : { avatarURL: input.author.avatarURL }),
      },
      ...(input.references?.length ? { bwfReferences: input.references } : null),
      ...(modelRef ? { bwfModelOverride: modelRef.id } : null),
      ...(input.attachments?.length ? { bwfAttachments: input.attachments } : null),
    },
  }
}

/** Packs multiple social events into one WebSocket frame to minimize DO context switches. */
export function encodeBatchFrame(events: ReadonlyArray<Channel.SocialEvent>): string {
  return JSON.stringify({ type: "batch", events })
}

function rowToVoiceMember(row: VoiceMemberRow): VoiceMemberSnapshot {
  return {
    channelID: Channel.ID.make(row.channel_id),
    userID: row.user_id,
    name: row.name,
    ...(row.avatar_url === null ? null : { avatarURL: row.avatar_url }),
    role: row.role,
    ssrc: row.ssrc,
    isAI: row.is_ai === 1,
    ...(row.model === null ? null : { model: row.model }),
    ...(row.resume_token === null ? null : { resumeToken: row.resume_token }),
    ...(row.home_node_id === null ? null : { homeNodeID: row.home_node_id }),
    joinedEpoch: row.joined_epoch,
    pushToAddress: row.push_to_address === 1,
    muted: row.muted === 1,
    deafened: row.deafened === 1,
    connected: row.connected === 1,
    lastSeenAt: row.last_seen_at,
  }
}

function loadVoiceRoomMembers(sql: SqlStorageAdapter, channelID: Channel.ID): ReadonlyArray<VoiceMemberSnapshot> {
  return sql
    .exec<VoiceMemberRow>(
      `SELECT channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
              joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
       FROM social_voice_member
       WHERE channel_id = ?
       ORDER BY joined_epoch ASC, ssrc ASC, user_id ASC`,
      channelID,
    )
    .toArray()
    .map(rowToVoiceMember)
}

function rowToVoiceRoom(row: VoiceRoomRow, members: ReadonlyArray<VoiceMemberSnapshot>): VoiceRoomSnapshot {
  return {
    channelID: Channel.ID.make(row.channel_id),
    epoch: row.epoch,
    floorState: row.floor_state,
    ...(row.floor_holder_user_id === null ? null : { floorHolderUserID: row.floor_holder_user_id }),
    floorHolderSSRC: row.floor_holder_ssrc,
    aiRaisedHand: row.ai_raised_hand === 1,
    ...(row.ai_raised_topic === null ? null : { aiRaisedTopic: row.ai_raised_topic }),
    aiInvited: members.some((member) => member.isAI && member.connected),
    daveEpoch: row.dave_epoch,
    ...(row.sfu_id === null ? null : { sfuID: row.sfu_id }),
    ...(row.sfu_endpoint === null ? null : { sfuEndpoint: row.sfu_endpoint }),
    migrationID: row.migration_id,
    updatedAt: row.updated_at,
    members,
  }
}

function ensureVoiceCounters(sql: SqlStorageAdapter): {
  readonly next_ssrc: number
  readonly next_migration_id: number
} {
  sql.exec(`INSERT OR IGNORE INTO social_voice_counters (id, next_ssrc, next_migration_id) VALUES (1, 10000, 1)`)
  return sql
    .exec<{
      readonly next_ssrc: number
      readonly next_migration_id: number
    }>(`SELECT next_ssrc, next_migration_id FROM social_voice_counters WHERE id = 1 LIMIT 1`)
    .toArray()[0]
}

export function allocateVoiceSsrc(sql: SqlStorageAdapter): number {
  const counters = ensureVoiceCounters(sql)
  const floor = Math.max(10000, counters.next_ssrc)
  const used = sql
    .exec<{ readonly ssrc: number }>(
      `SELECT DISTINCT ssrc FROM social_voice_member WHERE ssrc >= ? ORDER BY ssrc ASC`,
      floor,
    )
    .toArray()
    .map((row) => row.ssrc)
  const allocated = used.reduce((acc, ssrc) => (ssrc === acc ? acc + 1 : acc), floor)
  sql.exec(`UPDATE social_voice_counters SET next_ssrc = ? WHERE id = 1`, allocated + 1)
  return allocated
}

export function allocateVoiceMigrationID(sql: SqlStorageAdapter): number {
  const counters = ensureVoiceCounters(sql)
  const allocated = Math.max(1, counters.next_migration_id)
  sql.exec(`UPDATE social_voice_counters SET next_migration_id = ? WHERE id = 1`, allocated + 1)
  return allocated
}

export function getVoiceRoomSnapshot(sql: SqlStorageAdapter, channelID: Channel.ID): VoiceRoomSnapshot | undefined {
  const row = sql
    .exec<VoiceRoomRow>(
      `SELECT channel_id, epoch, floor_state, floor_holder_user_id, floor_holder_ssrc, ai_raised_hand,
              ai_raised_topic, dave_epoch, sfu_id, sfu_endpoint, migration_id, updated_at
       FROM social_voice_room
       WHERE channel_id = ?
       LIMIT 1`,
      channelID,
    )
    .toArray()[0]
  if (!row) return undefined
  return rowToVoiceRoom(row, loadVoiceRoomMembers(sql, channelID))
}

function requireVoiceRoomSnapshot(sql: SqlStorageAdapter, channelID: Channel.ID): VoiceRoomSnapshot {
  const snapshot = getVoiceRoomSnapshot(sql, channelID)
  if (!snapshot) throw new Error(`Expected voice room ${channelID} to exist after write.`)
  return snapshot
}

export function listVoiceRooms(sql: SqlStorageAdapter): ReadonlyArray<VoiceRoomSnapshot> {
  const rows = sql
    .exec<VoiceRoomRow>(
      `SELECT channel_id, epoch, floor_state, floor_holder_user_id, floor_holder_ssrc, ai_raised_hand,
              ai_raised_topic, dave_epoch, sfu_id, sfu_endpoint, migration_id, updated_at
       FROM social_voice_room
       ORDER BY updated_at DESC, channel_id ASC`,
    )
    .toArray()
  if (rows.length === 0) return []
  const memberRows = sql
    .exec<VoiceMemberRow>(
      `SELECT channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
              joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
       FROM social_voice_member
       ORDER BY joined_epoch ASC, ssrc ASC, user_id ASC`,
    )
    .toArray()
  const membersByChannel = new Map<string, Array<VoiceMemberSnapshot>>()
  memberRows.forEach((memberRow) => {
    const snapshot = rowToVoiceMember(memberRow)
    const list = membersByChannel.get(memberRow.channel_id)
    if (list) {
      list.push(snapshot)
      return
    }
    membersByChannel.set(memberRow.channel_id, [snapshot])
  })
  return rows.map((row) => rowToVoiceRoom(row, membersByChannel.get(row.channel_id) ?? []))
}

export function listUserVoiceChannels(sql: SqlStorageAdapter, userID: string): ReadonlyArray<Channel.ID> {
  return sql
    .exec<{ readonly channel_id: string }>(
      `SELECT DISTINCT channel_id FROM social_voice_member WHERE user_id = ?`,
      userID,
    )
    .toArray()
    .map((row) => Channel.ID.make(row.channel_id))
}

export function getVoiceMember(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  userID: string,
): VoiceMemberSnapshot | undefined {
  const row = sql
    .exec<VoiceMemberRow>(
      `SELECT channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
              joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
       FROM social_voice_member
       WHERE channel_id = ? AND user_id = ?
       LIMIT 1`,
      channelID,
      userID,
    )
    .toArray()[0]
  return row ? rowToVoiceMember(row) : undefined
}

export function getVoiceMemberBySsrc(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  ssrc: number,
): VoiceMemberSnapshot | undefined {
  const row = sql
    .exec<VoiceMemberRow>(
      `SELECT channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
              joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
       FROM social_voice_member
       WHERE channel_id = ? AND ssrc = ?
       LIMIT 1`,
      channelID,
      ssrc,
    )
    .toArray()[0]
  return row ? rowToVoiceMember(row) : undefined
}

function generateResumeToken(): string {
  return `rtok_${crypto.randomUUID().replaceAll("-", "")}`
}

export function joinVoiceRoom(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly userID: string
    readonly name: string
    readonly avatarURL?: string
    readonly role: string
    readonly isAI?: boolean
    readonly model?: string
    readonly ssrc?: number
    readonly resumeToken?: string
    readonly homeNodeID?: string
    readonly sfuID?: string
    readonly sfuEndpoint?: string
    readonly daveEpoch?: number
    readonly expectedEpoch?: number
    readonly now?: number
  },
): VoiceMutationResult {
  return runSqlTransaction(sql, () => {
    const now = input.now ?? Date.now()
    const current = getVoiceRoomSnapshot(sql, input.channelID)
    if (current && input.expectedEpoch !== undefined && input.expectedEpoch !== current.epoch) {
      return { conflict: true, currentEpoch: current.epoch, state: current }
    }
    if (!current && input.expectedEpoch !== undefined && input.expectedEpoch !== 0) {
      return { conflict: true, currentEpoch: 0, state: undefined }
    }

    const nextEpoch = current ? current.epoch + 1 : 1
    if (!current) {
      sql.exec(
        `INSERT INTO social_voice_room (
          channel_id, epoch, floor_state, floor_holder_user_id, floor_holder_ssrc, ai_raised_hand,
          ai_raised_topic, dave_epoch, sfu_id, sfu_endpoint, migration_id, updated_at
        ) VALUES (?, ?, 'idle', NULL, 0, 0, NULL, ?, ?, ?, 0, ?)`,
        input.channelID,
        nextEpoch,
        input.daveEpoch ?? 1,
        input.sfuID ?? null,
        input.sfuEndpoint ?? null,
        now,
      )
    }
    if (current) {
      sql.exec(
        `UPDATE social_voice_room
         SET epoch = ?,
             dave_epoch = COALESCE(?, dave_epoch),
             sfu_id = COALESCE(?, sfu_id),
             sfu_endpoint = COALESCE(?, sfu_endpoint),
             updated_at = ?
         WHERE channel_id = ?`,
        nextEpoch,
        input.daveEpoch ?? null,
        input.sfuID ?? null,
        input.sfuEndpoint ?? null,
        now,
        input.channelID,
      )
    }

    const existingMember = getVoiceMember(sql, input.channelID, input.userID)
    const ssrc = existingMember?.ssrc ?? input.ssrc ?? allocateVoiceSsrc(sql)
    const resumeToken = input.resumeToken ?? existingMember?.resumeToken ?? generateResumeToken()
    sql.exec(
      `INSERT INTO social_voice_member (
        channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
        joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, ?)
      ON CONFLICT(channel_id, user_id) DO UPDATE SET
        name = excluded.name,
        avatar_url = excluded.avatar_url,
        role = excluded.role,
        is_ai = excluded.is_ai,
        model = COALESCE(excluded.model, social_voice_member.model),
        resume_token = excluded.resume_token,
        home_node_id = COALESCE(excluded.home_node_id, social_voice_member.home_node_id),
        connected = 1,
        last_seen_at = excluded.last_seen_at`,
      input.channelID,
      input.userID,
      input.name,
      input.avatarURL ?? null,
      input.role,
      ssrc,
      input.isAI ? 1 : 0,
      input.model ?? null,
      resumeToken,
      input.homeNodeID ?? null,
      nextEpoch,
      now,
    )

    const state = requireVoiceRoomSnapshot(sql, input.channelID)
    const member = state.members.find((entry) => entry.userID === input.userID)
    return { conflict: false, epoch: state.epoch, state, member }
  })
}

export function resumeVoiceMember(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly resumeToken: string
    readonly userID?: string
    readonly homeNodeID?: string
    readonly expectedEpoch?: number
    readonly now?: number
  },
): VoiceResumeResult {
  return runSqlTransaction(sql, () => {
    const now = input.now ?? Date.now()
    const current = getVoiceRoomSnapshot(sql, input.channelID)
    if (!current) {
      return { ok: false, reason: "not_found", currentEpoch: 0, state: undefined }
    }
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== current.epoch) {
      return { ok: false, reason: "conflict", currentEpoch: current.epoch, state: current }
    }

    const matched = current.members.find(
      (entry) =>
        entry.resumeToken === input.resumeToken && (input.userID === undefined || entry.userID === input.userID),
    )
    if (!matched) {
      return { ok: false, reason: "invalid_token", currentEpoch: current.epoch, state: current }
    }

    const nextEpoch = current.epoch + 1
    sql.exec(
      `UPDATE social_voice_room SET epoch = ?, updated_at = ? WHERE channel_id = ?`,
      nextEpoch,
      now,
      input.channelID,
    )
    sql.exec(
      `UPDATE social_voice_member
       SET connected = 1,
           home_node_id = COALESCE(?, home_node_id),
           last_seen_at = ?
       WHERE channel_id = ? AND user_id = ?`,
      input.homeNodeID ?? null,
      now,
      input.channelID,
      matched.userID,
    )

    const state = requireVoiceRoomSnapshot(sql, input.channelID)
    const member = state.members.find((entry) => entry.userID === matched.userID)
    if (!member) throw new Error(`Expected voice member ${matched.userID} in room ${input.channelID} after resume.`)
    return { ok: true, epoch: state.epoch, state, member }
  })
}

export function leaveVoiceRoom(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly userID: string
    readonly explicit?: boolean
    readonly expectedEpoch?: number
    readonly now?: number
  },
): VoiceLeaveResult {
  return runSqlTransaction(sql, () => {
    const now = input.now ?? Date.now()
    const current = getVoiceRoomSnapshot(sql, input.channelID)
    if (!current) {
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== 0) {
        return { conflict: true, currentEpoch: 0, state: undefined }
      }
      return { conflict: false, epoch: 0, state: undefined }
    }
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== current.epoch) {
      return { conflict: true, currentEpoch: current.epoch, state: current }
    }

    const clearingHolder = current.floorHolderUserID === input.userID
    if (input.explicit === false) {
      sql.exec(
        `UPDATE social_voice_member
         SET connected = 0, push_to_address = 0, last_seen_at = ?
         WHERE channel_id = ? AND user_id = ?`,
        now,
        input.channelID,
        input.userID,
      )
      const nextEpoch = current.epoch + 1
      sql.exec(
        `UPDATE social_voice_room
         SET epoch = ?,
             floor_state = ?,
             floor_holder_user_id = ?,
             floor_holder_ssrc = ?,
             updated_at = ?
         WHERE channel_id = ?`,
        nextEpoch,
        clearingHolder ? "idle" : current.floorState,
        clearingHolder ? null : (current.floorHolderUserID ?? null),
        clearingHolder ? 0 : current.floorHolderSSRC,
        now,
        input.channelID,
      )
      const state = requireVoiceRoomSnapshot(sql, input.channelID)
      return { conflict: false, epoch: state.epoch, state }
    }

    sql.exec(`DELETE FROM social_voice_member WHERE channel_id = ? AND user_id = ?`, input.channelID, input.userID)
    const remaining = loadVoiceRoomMembers(sql, input.channelID)
    const nextEpoch = current.epoch + 1
    if (remaining.length === 0) {
      sql.exec(`DELETE FROM social_voice_room WHERE channel_id = ?`, input.channelID)
      return { conflict: false, epoch: nextEpoch, state: undefined }
    }

    // A bot takes its raised hand with it.
    const raisedHand = current.aiRaisedHand && remaining.some((member) => member.isAI)
    sql.exec(
      `UPDATE social_voice_room
       SET epoch = ?,
           floor_state = ?,
           floor_holder_user_id = ?,
           floor_holder_ssrc = ?,
           ai_raised_hand = ?,
           ai_raised_topic = ?,
           updated_at = ?
       WHERE channel_id = ?`,
      nextEpoch,
      clearingHolder ? "idle" : current.floorState,
      clearingHolder ? null : (current.floorHolderUserID ?? null),
      clearingHolder ? 0 : current.floorHolderSSRC,
      raisedHand ? 1 : 0,
      raisedHand ? (current.aiRaisedTopic ?? null) : null,
      now,
      input.channelID,
    )
    const state = requireVoiceRoomSnapshot(sql, input.channelID)
    return { conflict: false, epoch: state.epoch, state }
  })
}

export function updateVoiceFloor(
  sql: SqlStorageAdapter,
  input: {
    readonly channelID: Channel.ID
    readonly expectedEpoch?: number
    readonly floorState?: string
    readonly floorHolderUserID?: string | null
    readonly floorHolderSSRC?: number
    readonly aiRaisedHand?: boolean
    readonly aiRaisedTopic?: string | null
    readonly daveEpoch?: number
    readonly sfuID?: string | null
    readonly sfuEndpoint?: string | null
    readonly allocateMigrationID?: boolean
    readonly migrationID?: number
    readonly pushToAddress?: { readonly userID: string; readonly active: boolean }
    readonly muted?: { readonly userID: string; readonly muted: boolean }
    readonly deafened?: { readonly userID: string; readonly deafened: boolean }
    readonly inviteAI?: { readonly aiID: string; readonly model?: string; readonly ssrc?: number }
    readonly dismissAI?: { readonly aiID?: string }
    readonly now?: number
  },
): VoiceMutationResult | undefined {
  const now = input.now ?? Date.now()
  const initial = getVoiceRoomSnapshot(sql, input.channelID)
  if (!initial) {
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== 0) {
      return { conflict: true, currentEpoch: 0, state: undefined }
    }
    if (!input.inviteAI) return undefined
    return joinVoiceRoom(sql, {
      channelID: input.channelID,
      userID: input.inviteAI.aiID,
      name: input.inviteAI.aiID,
      role: "member",
      isAI: true,
      model: input.inviteAI.model,
      ssrc: input.inviteAI.ssrc,
      now,
    })
  }

  return runSqlTransaction(sql, () => {
    const current = getVoiceRoomSnapshot(sql, input.channelID)
    if (!current) {
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== 0) {
        return { conflict: true, currentEpoch: 0, state: undefined }
      }
      return undefined
    }
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== current.epoch) {
      return { conflict: true, currentEpoch: current.epoch, state: current }
    }

    const nextEpoch = current.epoch + 1
    if (input.inviteAI) {
      const existingAI = getVoiceMember(sql, input.channelID, input.inviteAI.aiID)
      const aiSsrc = existingAI?.ssrc ?? input.inviteAI.ssrc ?? allocateVoiceSsrc(sql)
      const resumeToken = existingAI?.resumeToken ?? generateResumeToken()
      sql.exec(
        `INSERT INTO social_voice_member (
          channel_id, user_id, name, avatar_url, role, ssrc, is_ai, model, resume_token, home_node_id,
          joined_epoch, push_to_address, muted, deafened, connected, last_seen_at
        ) VALUES (?, ?, ?, NULL, 'member', ?, 1, ?, ?, NULL, ?, 0, 0, 0, 1, ?)
        ON CONFLICT(channel_id, user_id) DO UPDATE SET
          model = COALESCE(excluded.model, social_voice_member.model),
          connected = 1,
          last_seen_at = excluded.last_seen_at`,
        input.channelID,
        input.inviteAI.aiID,
        input.inviteAI.aiID,
        aiSsrc,
        input.inviteAI.model ?? null,
        resumeToken,
        nextEpoch,
        now,
      )
    }

    if (input.dismissAI) {
      if (input.dismissAI.aiID) {
        sql.exec(
          `DELETE FROM social_voice_member WHERE channel_id = ? AND user_id = ? AND is_ai = 1`,
          input.channelID,
          input.dismissAI.aiID,
        )
      }
      if (!input.dismissAI.aiID) {
        sql.exec(`DELETE FROM social_voice_member WHERE channel_id = ? AND is_ai = 1`, input.channelID)
      }
    }

    if (input.pushToAddress) {
      sql.exec(
        `UPDATE social_voice_member SET push_to_address = ?, last_seen_at = ? WHERE channel_id = ? AND user_id = ?`,
        input.pushToAddress.active ? 1 : 0,
        now,
        input.channelID,
        input.pushToAddress.userID,
      )
    }

    if (input.muted) {
      sql.exec(
        `UPDATE social_voice_member SET muted = ?, last_seen_at = ? WHERE channel_id = ? AND user_id = ?`,
        input.muted.muted ? 1 : 0,
        now,
        input.channelID,
        input.muted.userID,
      )
    }

    if (input.deafened) {
      sql.exec(
        `UPDATE social_voice_member SET deafened = ?, last_seen_at = ? WHERE channel_id = ? AND user_id = ?`,
        input.deafened.deafened ? 1 : 0,
        now,
        input.channelID,
        input.deafened.userID,
      )
    }

    const membersAfter = loadVoiceRoomMembers(sql, input.channelID)
    const dismissedHolder =
      input.dismissAI !== undefined &&
      current.floorHolderUserID !== undefined &&
      !membersAfter.some((member) => member.userID === current.floorHolderUserID)

    const resolvedHolderUserID =
      input.floorHolderUserID !== undefined
        ? input.floorHolderUserID
        : dismissedHolder
          ? null
          : input.floorState === "idle"
            ? null
            : (current.floorHolderUserID ?? null)

    const resolvedHolderMember =
      resolvedHolderUserID === null ? undefined : membersAfter.find((member) => member.userID === resolvedHolderUserID)

    const resolvedHolderSSRC =
      input.floorHolderSSRC !== undefined
        ? input.floorHolderSSRC
        : resolvedHolderUserID === null
          ? 0
          : (resolvedHolderMember?.ssrc ?? current.floorHolderSSRC)

    const resolvedFloorState = input.floorState ?? (dismissedHolder ? "idle" : current.floorState)

    const resolvedRaisedHand =
      input.aiRaisedHand !== undefined
        ? input.aiRaisedHand
        : input.inviteAI || input.dismissAI
          ? false
          : current.aiRaisedHand

    const resolvedRaisedTopic =
      input.aiRaisedTopic !== undefined
        ? input.aiRaisedTopic
        : input.inviteAI || input.dismissAI || input.aiRaisedHand === false
          ? null
          : (current.aiRaisedTopic ?? null)

    const resolvedMigrationID = input.allocateMigrationID
      ? allocateVoiceMigrationID(sql)
      : (input.migrationID ?? current.migrationID)

    sql.exec(
      `UPDATE social_voice_room
       SET epoch = ?,
           floor_state = ?,
           floor_holder_user_id = ?,
           floor_holder_ssrc = ?,
           ai_raised_hand = ?,
           ai_raised_topic = ?,
           dave_epoch = ?,
           sfu_id = ?,
           sfu_endpoint = ?,
           migration_id = ?,
           updated_at = ?
       WHERE channel_id = ?`,
      nextEpoch,
      resolvedFloorState,
      resolvedHolderUserID,
      resolvedHolderSSRC,
      resolvedRaisedHand ? 1 : 0,
      resolvedRaisedTopic,
      input.daveEpoch ?? current.daveEpoch,
      input.sfuID !== undefined ? input.sfuID : (current.sfuID ?? null),
      input.sfuEndpoint !== undefined ? input.sfuEndpoint : (current.sfuEndpoint ?? null),
      resolvedMigrationID,
      now,
      input.channelID,
    )

    const state = requireVoiceRoomSnapshot(sql, input.channelID)
    return { conflict: false, epoch: state.epoch, state }
  })
}

export function ingestVoiceAiEvent(
  sql: SqlStorageAdapter,
  channelID: Channel.ID,
  event: VoiceAiEventInput,
  now = Date.now(),
): {
  readonly conflict: boolean
  readonly currentEpoch: number
  readonly state: VoiceRoomSnapshot | undefined
} {
  const current = getVoiceRoomSnapshot(sql, channelID)
  if (current && event.expectedEpoch !== undefined && event.expectedEpoch !== current.epoch) {
    return { conflict: true, currentEpoch: current.epoch, state: current }
  }
  if (!current && event.expectedEpoch !== undefined && event.expectedEpoch !== 0) {
    return { conflict: true, currentEpoch: 0, state: undefined }
  }
  if (!current || event.type === "thought") {
    return { conflict: false, currentEpoch: current?.epoch ?? 0, state: current }
  }

  if (event.type === "raise_hand") {
    const updated = updateVoiceFloor(sql, {
      channelID,
      expectedEpoch: current.epoch,
      aiRaisedHand: event.raised,
      aiRaisedTopic: event.raised ? event.topic : null,
      now,
    })
    return {
      conflict: updated?.conflict ?? false,
      currentEpoch: updated && !updated.conflict ? updated.epoch : current.epoch,
      state: updated?.state,
    }
  }

  if (event.type === "speculative_barge_in") {
    const speakerMember =
      event.speakerUserID !== undefined
        ? getVoiceMember(sql, channelID, event.speakerUserID)
        : event.speakerSSRC !== undefined
          ? getVoiceMemberBySsrc(sql, channelID, event.speakerSSRC)
          : undefined
    const floorUpdate =
      event.phase === "pause_duck"
        ? { floorState: "speculative_duck" }
        : event.phase === "confirm"
          ? {
              floorState: "human_speaking",
              floorHolderUserID: speakerMember?.userID ?? event.speakerUserID ?? null,
              floorHolderSSRC: event.speakerSSRC ?? speakerMember?.ssrc ?? 0,
            }
          : {
              floorState: "ai_speaking",
              floorHolderUserID: event.aiID ?? current.floorHolderUserID ?? null,
              floorHolderSSRC: event.aiSSRC ?? current.floorHolderSSRC,
            }
    const updated = updateVoiceFloor(sql, {
      channelID,
      expectedEpoch: current.epoch,
      ...floorUpdate,
      now,
    })
    return {
      conflict: updated?.conflict ?? false,
      currentEpoch: updated && !updated.conflict ? updated.epoch : current.epoch,
      state: updated?.state,
    }
  }

  const speakerMember =
    event.speakerUserID !== undefined
      ? getVoiceMember(sql, channelID, event.speakerUserID)
      : event.speakerSSRC !== undefined
        ? getVoiceMemberBySsrc(sql, channelID, event.speakerSSRC)
        : undefined
  const updated = updateVoiceFloor(sql, {
    channelID,
    expectedEpoch: current.epoch,
    floorState: speakerMember || event.speakerUserID ? "human_speaking" : "idle",
    floorHolderUserID: speakerMember?.userID ?? event.speakerUserID ?? null,
    floorHolderSSRC: event.speakerSSRC ?? speakerMember?.ssrc ?? 0,
    now,
  })
  return {
    conflict: updated?.conflict ?? false,
    currentEpoch: updated && !updated.conflict ? updated.epoch : current.epoch,
    state: updated?.state,
  }
}
