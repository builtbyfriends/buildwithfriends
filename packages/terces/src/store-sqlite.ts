export * as SqliteSecretStore from "./store-sqlite.js"

import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { makeSqlSecretStore, SQL_SCHEMA_STATEMENTS } from "./store-sql.js"
import type { SqlRow, SqlValue } from "./store-sql.js"
import type { SecretStoreBackend } from "./vault.js"

export const SQLITE_SCHEMA = `${SQL_SCHEMA_STATEMENTS.join(";\n")};\n`

function toBindings(bindings: ReadonlyArray<SqlValue>): Array<SQLQueryBindings> {
  return bindings.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))
}

export function openSqliteSecretStore(dbPath: string): SecretStoreBackend & { readonly close: () => void } {
  const isMemory = dbPath === ":memory:" || dbPath.startsWith("file::memory:")
  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  }
  const db = new Database(dbPath, { create: true })
  db.exec("PRAGMA busy_timeout = 5000;")
  db.exec("PRAGMA foreign_keys = ON;")
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA secure_delete = ON;")
  db.exec("PRAGMA temp_store = MEMORY;")

  const store = makeSqlSecretStore({
    query: <T extends SqlRow = SqlRow>(sql: string, ...bindings: ReadonlyArray<SqlValue>) =>
      db.query<T, Array<SQLQueryBindings>>(sql).all(...toBindings(bindings)),
    run: (sql, ...bindings) => {
      db.query(sql).run(...toBindings(bindings))
    },
  })

  if (!isMemory) {
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(file)) {
        fs.chmodSync(file, 0o600)
      }
    }
  }

  return {
    ...store,
    close() {
      db.close()
    },
  }
}
