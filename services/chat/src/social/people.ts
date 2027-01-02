import { SocialEngine } from "@bwf/core/social/engine"
import type { Channel } from "@bwf/schema/channel"
import type { User } from "@bwf/schema/user"

/** Where everyone in the space is, and when those who are gone were last here. */
type PeopleEvent = Extract<Channel.SocialEvent, { type: "presence.people" }>
type Connection = SocialEngine.ConnectionAttachment

/** Someone with two windows is at the place they opened last, and is away only when nobody is at either of them. */
function present(connections: ReadonlyArray<Connection>): Omit<Channel.PersonPresence, "userID"> {
  const active = connections.filter((entry) => entry.awaySince === undefined)
  const placed = (active.length > 0 ? active : connections).toSorted((a, b) => (b.placeAt ?? 0) - (a.placeAt ?? 0))
  const place = placed.find((entry) => entry.place !== undefined)?.place
  return {
    online: true,
    ...(place === undefined ? null : { place }),
    ...(active.length > 0 ? null : { awaySince: Math.max(...connections.map((entry) => entry.awaySince ?? 0)) }),
  }
}

export function everyone(sql: SocialEngine.SqlStorageAdapter, connections: ReadonlyArray<Connection>): PeopleEvent {
  const byUser = Map.groupBy(connections, (entry) => entry.userID)
  const gone = SocialEngine.listLastSeen(sql).filter((row) => !byUser.has(row.userID))
  return {
    type: "presence.people",
    whole: true,
    people: [
      ...Array.from(byUser, ([userID, own]) => ({ userID, ...present(own) })),
      ...gone.map((row) => ({ userID: row.userID, online: false, lastSeen: row.seenAt })),
    ],
  }
}

export function one(
  sql: SocialEngine.SqlStorageAdapter,
  connections: ReadonlyArray<Connection>,
  userID: User.ID,
): PeopleEvent {
  const own = connections.filter((entry) => entry.userID === userID)
  const lastSeen = own.length > 0 ? undefined : SocialEngine.lastSeen(sql, userID)
  return {
    type: "presence.people",
    whole: false,
    people: [
      own.length > 0
        ? { userID, ...present(own) }
        : { userID, online: false, ...(lastSeen === undefined ? null : { lastSeen }) },
    ],
  }
}

export * as SocialPeople from "./people.js"
