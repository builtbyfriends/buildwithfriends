export * as SocialRecovery from "./recovery.js"

import type { Channel } from "@bwf/schema/channel"
import { SocialEngine } from "@bwf/core/social/engine"

type Position = { epoch: string; head: number }
type Page = Position & { firstID?: Channel.MessageID } & (
    | { kind: "head" }
    | {
        kind: "changes"
        messages: Channel.Message[]
        vanished?: Channel.MessageID[]
        fromHead?: number
      }
    | { kind: "snapshot"; messages: Channel.Message[] }
  )

type TombstoneRow = {
  readonly sync_seq: number
  readonly message_id: Channel.MessageID
}

// Read and serialize in the same synchronous DO turn as the head read.
// The existing backward history API remains available outside this window.
const windowSize = 2048
export const byteLimit = 4 * 1024 * 1024

/** Hints for a listening socket. A client still needs an authorized read for missed messages. */
export function heads(sql: SocialEngine.SqlStorageAdapter) {
  return sql
    .exec<Position & { channelID: Channel.ID }>(
      "SELECT channel_id AS channelID, epoch, head FROM social_channel_sync WHERE head > 0 ORDER BY channel_id",
    )
    .toArray()
}

export function position(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID) {
  const get = () =>
    sql.exec<Position>("SELECT epoch, head FROM social_channel_sync WHERE channel_id = ?", channel).toArray()[0]
  const current = get()
  if (!current) sql.exec("INSERT INTO social_channel_sync(channel_id) VALUES (?)", channel)
  return current ?? get()
}

// Legacy rows predate the sequence, so head is not a history length.
function oldest(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID) {
  return sql
    .exec<{
      id: Channel.MessageID
    }>("SELECT id FROM social_message WHERE channel_id = ? ORDER BY created_at, id LIMIT 1", channel)
    .toArray()[0]?.id
}

/** Bound backward reads by bytes too. A short page can still have older messages. */
export function earlier(
  sql: SocialEngine.SqlStorageAdapter,
  channel: Channel.ID,
  cursor: Required<SocialEngine.HistoryCursor>,
  limit: number,
) {
  const rows = sql
    .exec<SocialEngine.SocialMessageRow>(
      `SELECT * FROM social_message WHERE channel_id = ? AND (created_at, id) < (?, ?)
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      channel,
      cursor.createdAt,
      cursor.id,
      limit,
    )
    .toArray()
  const reactions =
    rows.length > 0
      ? SocialEngine.reactionsByMessageID(
          sql,
          channel,
          rows.map((row) => row.id),
        )
      : undefined
  const messages = bounded(rows, undefined, reactions).reverse()
  return { messages, more: messages.length > 0 && messages[0].id !== oldest(sql, channel) }
}

export function read(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID, after?: Position | "head"): Page {
  const firstID = oldest(sql, channel)
  const current = { ...position(sql, channel), ...(firstID && { firstID }) }
  if (after === "head") return { kind: "head", ...current }
  if (after && after.epoch === current.epoch && after.head <= current.head) {
    const count = current.head - after.head
    if (count === 0) return { kind: "changes", ...current, messages: [] }
    if (count <= windowSize) {
      const delta = collectDelta(sql, channel, after.head, count)
      if (delta) {
        if (delta.vanished.length > 0) {
          return {
            kind: "changes",
            ...current,
            messages: delta.messages,
            vanished: delta.vanished,
            fromHead: after.head,
          }
        }
        return {
          kind: "changes",
          ...current,
          messages: delta.messages,
        }
      }
    }
  }
  return { kind: "snapshot", ...current, messages: collect(sql, channel).reverse() }
}

// Notifications can coalesce to a bounded tail, but a replacement timeline
// could include old mentions or commits newer than the socket's snapshot.
export function alerts(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID, after: Position, through: number) {
  const current = position(sql, channel)
  if (current.epoch !== after.epoch || through <= after.head || through > current.head) return
  const rows = sql
    .exec<SocialEngine.SocialMessageRow>(
      `SELECT * FROM social_message WHERE channel_id = ? AND sync_seq > ? AND sync_seq <= ?
       ORDER BY sync_seq DESC LIMIT ?`,
      channel,
      after.head,
      through,
      windowSize,
    )
    .toArray()
  const reactions =
    rows.length > 0
      ? SocialEngine.reactionsByMessageID(
          sql,
          channel,
          rows.map((row) => row.id),
        )
      : undefined
  return {
    kind: "alerts" as const,
    epoch: current.epoch,
    head: through,
    messages: bounded(rows, undefined, reactions).reverse(),
  }
}

function collectDelta(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID, after: number, expectedCount: number) {
  const messageRows = sql
    .exec<SocialEngine.SocialMessageRow & { sync_seq: number }>(
      `SELECT * FROM social_message WHERE channel_id = ? AND sync_seq > ? ORDER BY sync_seq LIMIT ?`,
      channel,
      after,
      windowSize,
    )
    .toArray()
  const tombstoneRows = sql
    .exec<TombstoneRow>(
      `SELECT sync_seq, message_id FROM social_message_tombstone WHERE channel_id = ? AND sync_seq > ? ORDER BY sync_seq LIMIT ?`,
      channel,
      after,
      windowSize,
    )
    .toArray()
  const reactions =
    messageRows.length > 0
      ? SocialEngine.reactionsByMessageID(
          sql,
          channel,
          messageRows.map((row) => row.id),
        )
      : new Map<string, ReadonlyArray<Channel.Reaction>>()
  const encoder = new TextEncoder()
  const messages: Channel.Message[] = []
  const vanishedSeen = new Set<Channel.MessageID>()
  const vanished: Channel.MessageID[] = []
  let bytes = 0
  let msgIdx = 0
  let tombIdx = 0
  let expectedSeq = after + 1

  while (msgIdx < messageRows.length || tombIdx < tombstoneRows.length) {
    const nextMsg = messageRows[msgIdx]
    const nextTomb = tombstoneRows[tombIdx]
    if (nextMsg && nextMsg.sync_seq === expectedSeq) {
      const message = SocialEngine.rowToMessage(nextMsg, reactions.get(nextMsg.id))
      bytes += encoder.encode(JSON.stringify(message)).length + 1
      if (bytes > byteLimit) return undefined
      messages.push(message)
      msgIdx += 1
      expectedSeq += 1
      continue
    }
    if (nextTomb && nextTomb.sync_seq === expectedSeq) {
      if (!vanishedSeen.has(nextTomb.message_id)) {
        bytes += encoder.encode(nextTomb.message_id).length + 4
        if (bytes > byteLimit) return undefined
        vanishedSeen.add(nextTomb.message_id)
        vanished.push(nextTomb.message_id)
      }
      tombIdx += 1
      expectedSeq += 1
      continue
    }
    return undefined
  }

  if (expectedSeq - after - 1 !== expectedCount) return undefined
  return { messages, vanished }
}

function collect(sql: SocialEngine.SqlStorageAdapter, channel: Channel.ID, after?: number) {
  const rows = (
    after === undefined
      ? sql.exec<SocialEngine.SocialMessageRow>(
          `SELECT * FROM social_message WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
          channel,
          windowSize,
        )
      : sql.exec<SocialEngine.SocialMessageRow & { sync_seq: number }>(
          `SELECT * FROM social_message WHERE channel_id = ? AND sync_seq > ? ORDER BY sync_seq LIMIT ?`,
          channel,
          after,
          windowSize,
        )
  ).toArray()
  const reactions =
    rows.length > 0
      ? SocialEngine.reactionsByMessageID(
          sql,
          channel,
          rows.map((row) => row.id),
        )
      : undefined
  return bounded(rows, after, reactions)
}

function bounded(
  rows: ReadonlyArray<SocialEngine.SocialMessageRow>,
  after?: number,
  reactionsByMessage?: ReadonlyMap<string, ReadonlyArray<Channel.Reaction>>,
) {
  const encoder = new TextEncoder()
  const messages: Channel.Message[] = []
  let bytes = 0
  for (const row of rows) {
    if (after !== undefined && row.sync_seq !== after + messages.length + 1) break
    const message = SocialEngine.rowToMessage(row, reactionsByMessage?.get(row.id))
    bytes += encoder.encode(JSON.stringify(message)).length + 1
    if (bytes > byteLimit) {
      if (!messages.length) throw new Error("Message exceeds the recovery window")
      break
    }
    messages.push(message)
  }
  return messages
}
