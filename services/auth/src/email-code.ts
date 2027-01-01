export * as EmailCode from "./email-code.js"

import type { SocialEngine } from "@bwf/core/social/engine"

export const CODE_TTL = 10 * 60 * 1000
export const SEND_WINDOW = 60 * 60 * 1000
const MAX_GUESSES = 5

export interface Issued {
  readonly id: string
  readonly code: string
}

/** `expired` also covers a code that was used, guessed wrong too often, or never existed. */
export type Verdict = "ok" | "wrong" | "expired"

export function migrate(sql: SocialEngine.SqlStorageAdapter): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS email_send (at INTEGER NOT NULL)`)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS email_code (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      guesses INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL
    )
  `)
}

/** Counts one email against `limit` per window. False means the limit is reached and nothing was counted. */
export function takeSend(sql: SocialEngine.SqlStorageAdapter, limit: number, now: number): boolean {
  sql.exec(`DELETE FROM email_send WHERE at <= ?`, now - SEND_WINDOW)
  const sent = sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM email_send`).toArray()[0]?.total ?? 0
  if (sent >= limit) return false
  sql.exec(`INSERT INTO email_send (at) VALUES (?)`, now)
  return true
}

/** Codes live side by side, so someone else asking for the same address never voids the owner's code. */
export function create(sql: SocialEngine.SqlStorageAdapter, now: number): Issued {
  const id = crypto.randomUUID()
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0")
  sql.exec(`DELETE FROM email_code WHERE expires_at <= ?`, now)
  sql.exec(`INSERT INTO email_code (id, code, expires_at) VALUES (?, ?, ?)`, id, code, now + CODE_TTL)
  return { id, code }
}

/** A right code works once. The last wrong guess voids it. */
export function check(sql: SocialEngine.SqlStorageAdapter, guess: Issued, now: number): Verdict {
  const row = sql
    .exec<{
      code: string
      guesses: number
    }>(`SELECT code, guesses FROM email_code WHERE id = ? AND expires_at > ?`, guess.id, now)
    .toArray()[0]
  if (!row) return "expired"
  const right = row.code === guess.code
  if (right || row.guesses + 1 >= MAX_GUESSES) {
    sql.exec(`DELETE FROM email_code WHERE id = ?`, guess.id)
    return right ? "ok" : "expired"
  }
  sql.exec(`UPDATE email_code SET guesses = guesses + 1 WHERE id = ?`, guess.id)
  return "wrong"
}
