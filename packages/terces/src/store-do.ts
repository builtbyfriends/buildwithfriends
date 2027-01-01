export * as DurableObjectSecretStore from "./store-do.js"

import { makeSqlSecretStore } from "./store-sql.js"
import type { SqlRow, SqlValue } from "./store-sql.js"
import type { SecretStoreBackend } from "./vault.js"

export type { SqlRow, SqlValue }

/** Minimal structural type matching Cloudflare Durable Object `ctx.storage.sql` (`SqlStorage`). */
export interface DoSqlStorage {
  exec<T extends SqlRow = SqlRow>(
    query: string,
    ...bindings: ReadonlyArray<SqlValue>
  ): {
    toArray(): Array<T>
    readonly rowsWritten?: number
  }
}

/** Creates a SecretStoreBackend backed by Cloudflare Durable Object SQLite (`ctx.storage.sql`). */
export function makeDurableObjectSecretStore(sql: DoSqlStorage): SecretStoreBackend {
  return makeSqlSecretStore({
    query: <T extends SqlRow = SqlRow>(query: string, ...bindings: ReadonlyArray<SqlValue>) =>
      sql.exec<T>(query, ...bindings).toArray(),
    run: (query, ...bindings) => {
      sql.exec(query, ...bindings)
    },
  })
}
