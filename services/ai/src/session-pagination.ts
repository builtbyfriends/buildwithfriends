import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"

export const SESSION_LIST_PAGE_SIZE = 50

export interface SessionListPageRequest {
  readonly order: "asc"
  readonly limit: number
  readonly cursor?: Session.ListCursor
}

export interface SessionListPage<TItem extends { readonly id: string } = Session.Info> {
  readonly data: ReadonlyArray<TItem>
  readonly cursor?: { readonly next?: Session.ListCursor | undefined } | undefined
}

export type SessionListFn<TItem extends { readonly id: string } = Session.Info, E = unknown> = (
  input: SessionListPageRequest,
) => Effect.Effect<SessionListPage<TItem>, E>

/**
 * Paginates all sessions across the tenant oldest-first so concurrent updates can move a session
 * ahead of the cursor, never behind it. Deduplicates by session ID and stops when a page is short,
 * has no next cursor, or the cursor fails to advance.
 */
export function listAllSessions<TItem extends { readonly id: string }, E>(
  list: SessionListFn<TItem, E>,
): Effect.Effect<Array<TItem>, E> {
  return Effect.gen(function* () {
    const sessions = new Map<string, TItem>()
    let cursor: Session.ListCursor | undefined
    while (true) {
      const page = yield* list(
        cursor
          ? { order: "asc", limit: SESSION_LIST_PAGE_SIZE, cursor }
          : { order: "asc", limit: SESSION_LIST_PAGE_SIZE },
      )
      for (const item of page.data) {
        sessions.set(item.id, item)
      }
      const nextCursor = page.data.length < SESSION_LIST_PAGE_SIZE ? undefined : page.cursor?.next
      if (!nextCursor || nextCursor === cursor) break
      cursor = nextCursor
    }
    return Array.from(sessions.values())
  })
}
