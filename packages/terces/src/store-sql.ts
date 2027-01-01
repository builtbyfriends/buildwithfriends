export * as SqlSecretStore from "./store-sql.js"

import { Schema } from "effect"
import { Secret } from "./schema.js"
import type { IntakeSpec, SecretStoreBackend, StoredIntakeRow, StoredSecretRow, StoredSessionRow } from "./vault.js"

export type SqlValue = string | number | null | ArrayBuffer
export type SqlRow = Record<string, SqlValue>

export interface SqlDriver {
  query<T extends SqlRow = SqlRow>(sql: string, ...bindings: ReadonlyArray<SqlValue>): ReadonlyArray<T>
  run(sql: string, ...bindings: ReadonlyArray<SqlValue>): void
}

const decodeScope = Schema.decodeUnknownSync(Secret.Scope)
const decodeKind = Schema.decodeUnknownSync(Secret.Kind)
const decodeRotationStrategy = Schema.decodeUnknownSync(Secret.RotationStrategy)
const decodeReceiptAction = Schema.decodeUnknownSync(Secret.ReceiptAction)
const decodeCapabilities = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Secret.Capability)))
const decodeSecretIDs = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Secret.ID)))
const decodeIntakeSpec = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      kind: Secret.Kind,
      allowedHosts: Schema.Array(Schema.String),
      injection: Secret.Injection,
      rotation: Secret.Rotation,
      notes: Schema.optional(Schema.String),
      shareWithEmails: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
)

export const SQL_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS secret (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_email TEXT NOT NULL,
    tenant_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    encrypted_dek TEXT NOT NULL,
    encrypted_payload TEXT NOT NULL,
    encrypted_metadata TEXT NOT NULL,
    kek_id TEXT NOT NULL,
    public_key TEXT,
    value_hash TEXT NOT NULL,
    rotation_strategy TEXT NOT NULL,
    next_rotation_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS secret_owner_email_idx ON secret (owner_email)`,
  `CREATE INDEX IF NOT EXISTS secret_tenant_idx ON secret (tenant_id)`,
  `UPDATE secret
   SET name = name || '-' || substr(id, -6)
   WHERE scope = 'personal' AND deleted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM secret s2
       WHERE s2.scope = 'personal' AND s2.deleted_at IS NULL
         AND s2.owner_email = secret.owner_email
         AND lower(s2.name) = lower(secret.name)
         AND (s2.created_at < secret.created_at OR (s2.created_at = secret.created_at AND s2.rowid < secret.rowid))
     )`,
  `UPDATE secret
   SET name = name || '-' || substr(id, -6)
   WHERE scope = 'space' AND deleted_at IS NULL AND tenant_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM secret s2
       WHERE s2.scope = 'space' AND s2.deleted_at IS NULL
         AND s2.tenant_id = secret.tenant_id
         AND lower(s2.name) = lower(secret.name)
         AND (s2.created_at < secret.created_at OR (s2.created_at = secret.created_at AND s2.rowid < secret.rowid))
     )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS secret_personal_name_idx ON secret (owner_email, lower(name)) WHERE scope = 'personal' AND deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS secret_space_name_idx ON secret (tenant_id, lower(name)) WHERE scope = 'space' AND deleted_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS secret_grant (
    id TEXT PRIMARY KEY,
    secret_id TEXT NOT NULL,
    parent_grant_id TEXT,
    grantee_email TEXT,
    grantee_tenant_id TEXT,
    grantee_agent_id TEXT,
    capabilities_json TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS secret_grant_secret_idx ON secret_grant (secret_id)`,
  `CREATE INDEX IF NOT EXISTS secret_grant_email_idx ON secret_grant (grantee_email)`,
  `CREATE TABLE IF NOT EXISTS secret_receipt (
    id TEXT PRIMARY KEY,
    secret_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    actor_email TEXT NOT NULL,
    actor_agent_id TEXT,
    target_host TEXT,
    action TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS secret_receipt_secret_idx ON secret_receipt (secret_id)`,
  `CREATE INDEX IF NOT EXISTS secret_receipt_actor_idx ON secret_receipt (actor_email)`,
  `CREATE TABLE IF NOT EXISTS secret_intake (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_email TEXT NOT NULL,
    tenant_id TEXT,
    spec_json TEXT NOT NULL,
    secret_id TEXT,
    expires_at INTEGER NOT NULL,
    completed_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS secret_session (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    actor_user_id TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    tenant_id TEXT,
    secret_ids_json TEXT NOT NULL,
    label TEXT,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS secret_session_actor_idx ON secret_session (actor_email)`,
]

function str(val: SqlValue | undefined): string {
  return typeof val === "string" ? val : typeof val === "number" ? String(val) : ""
}

function optStr(val: SqlValue | undefined): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined
}

function optNum(val: SqlValue | undefined): number | undefined {
  return typeof val === "number" ? val : undefined
}

function toSecretRow(row: SqlRow): StoredSecretRow {
  const tenantID = optStr(row.tenant_id)
  const publicKey = optStr(row.public_key)
  const nextRotationAt = optNum(row.next_rotation_at)
  const deletedAt = optNum(row.deleted_at)
  return {
    id: Secret.ID.make(str(row.id)),
    scope: decodeScope(str(row.scope)),
    ownerUserID: str(row.owner_user_id),
    ownerEmail: str(row.owner_email),
    ...(tenantID ? { tenantID } : null),
    name: str(row.name),
    kind: decodeKind(str(row.kind)),
    version: Number(row.version),
    encryptedDEK: str(row.encrypted_dek),
    encryptedPayload: str(row.encrypted_payload),
    encryptedMetadata: str(row.encrypted_metadata),
    kekID: str(row.kek_id),
    ...(publicKey ? { publicKey } : null),
    valueHash: str(row.value_hash),
    rotationStrategy: decodeRotationStrategy(str(row.rotation_strategy)),
    ...(nextRotationAt !== undefined ? { nextRotationAt } : null),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(deletedAt !== undefined ? { deletedAt } : null),
  }
}

function toGrant(row: SqlRow): Secret.Grant {
  const parentGrantID = optStr(row.parent_grant_id)
  const granteeEmail = optStr(row.grantee_email)
  const granteeTenantID = optStr(row.grantee_tenant_id)
  const granteeAgentID = optStr(row.grantee_agent_id)
  const expiresAt = optNum(row.expires_at)
  const revokedAt = optNum(row.revoked_at)
  return {
    id: Secret.GrantID.make(str(row.id)),
    secretID: Secret.ID.make(str(row.secret_id)),
    ...(parentGrantID ? { parentGrantID: Secret.GrantID.make(parentGrantID) } : null),
    ...(granteeEmail ? { granteeEmail } : null),
    ...(granteeTenantID ? { granteeTenantID } : null),
    ...(granteeAgentID ? { granteeAgentID } : null),
    capabilities: [...decodeCapabilities(str(row.capabilities_json))],
    grantedBy: str(row.granted_by),
    ...(expiresAt !== undefined ? { expiresAt } : null),
    ...(revokedAt !== undefined ? { revokedAt } : null),
    createdAt: Number(row.created_at),
  }
}

function toReceipt(row: SqlRow): Secret.Receipt {
  const actorAgentID = optStr(row.actor_agent_id)
  const targetHost = optStr(row.target_host)
  return {
    id: Secret.ReceiptID.make(str(row.id)),
    secretID: Secret.ID.make(str(row.secret_id)),
    version: Number(row.version),
    actorEmail: str(row.actor_email),
    ...(actorAgentID ? { actorAgentID } : null),
    ...(targetHost ? { targetHost } : null),
    action: decodeReceiptAction(str(row.action)),
    at: Number(row.at),
  }
}

function toIntake(row: SqlRow): StoredIntakeRow {
  const tenantID = optStr(row.tenant_id)
  const secretID = optStr(row.secret_id)
  const completedAt = optNum(row.completed_at)
  const rawSpec = str(row.spec_json)
  const spec: IntakeSpec =
    rawSpec === "{}"
      ? {
          name: "",
          kind: "api_key",
          allowedHosts: [],
          injection: { mode: "header", name: "Authorization" },
          rotation: { strategy: "manual_guided", provider: "", managementURL: "", cadenceDays: 90 },
        }
      : decodeIntakeSpec(rawSpec)
  return {
    id: Secret.IntakeID.make(str(row.id)),
    tokenHash: str(row.token_hash),
    scope: decodeScope(str(row.scope)),
    ownerUserID: str(row.owner_user_id),
    ownerEmail: str(row.owner_email),
    ...(tenantID ? { tenantID } : null),
    spec,
    ...(secretID ? { secretID: Secret.ID.make(secretID) } : null),
    expiresAt: Number(row.expires_at),
    ...(completedAt !== undefined ? { completedAt } : null),
    createdAt: Number(row.created_at),
  }
}

function toSession(row: SqlRow): StoredSessionRow {
  const tenantID = optStr(row.tenant_id)
  const label = optStr(row.label)
  const revokedAt = optNum(row.revoked_at)
  return {
    id: Secret.SessionID.make(str(row.id)),
    tokenHash: str(row.token_hash),
    actorUserID: str(row.actor_user_id),
    actorEmail: str(row.actor_email),
    ...(tenantID ? { tenantID } : null),
    secretIDs: [...decodeSecretIDs(str(row.secret_ids_json))],
    ...(label ? { label } : null),
    expiresAt: Number(row.expires_at),
    ...(revokedAt !== undefined ? { revokedAt } : null),
    createdAt: Number(row.created_at),
  }
}

/** Single canonical SQLite SecretStoreBackend shared by both local CLI (`bun:sqlite`) and Cloudflare DO (`ctx.storage.sql`). */
export function makeSqlSecretStore(driver: SqlDriver): SecretStoreBackend {
  for (const statement of SQL_SCHEMA_STATEMENTS) {
    driver.run(statement)
  }
  const grantCols = driver.query(`SELECT name FROM pragma_table_info('secret_grant')`)
  if (!grantCols.some((col) => str(col.name) === "parent_grant_id")) {
    driver.run(`ALTER TABLE secret_grant ADD COLUMN parent_grant_id TEXT`)
  }

  return {
    async insertSecret(row) {
      driver.run(
        `INSERT INTO secret (
          id, scope, owner_user_id, owner_email, tenant_id, name, kind, version,
          encrypted_dek, encrypted_payload, encrypted_metadata, kek_id, public_key,
          value_hash, rotation_strategy, next_rotation_at, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.scope,
        row.ownerUserID,
        row.ownerEmail,
        row.tenantID ?? null,
        row.name,
        row.kind,
        row.version,
        row.encryptedDEK,
        row.encryptedPayload,
        row.encryptedMetadata,
        row.kekID,
        row.publicKey ?? null,
        row.valueHash,
        row.rotationStrategy,
        row.nextRotationAt ?? null,
        row.createdAt,
        row.updatedAt,
        row.deletedAt ?? null,
      )
    },

    async updateSecret(row) {
      const expectedVersion = row.version > 1 ? row.version - 1 : 1
      const updated = driver.query(
        `UPDATE secret SET
          version = ?, encrypted_dek = ?, encrypted_payload = ?, encrypted_metadata = ?,
          kek_id = ?, public_key = ?, value_hash = ?, rotation_strategy = ?,
          next_rotation_at = ?, updated_at = ?, deleted_at = ?
        WHERE id = ? AND version = ? AND deleted_at IS NULL
        RETURNING id`,
        row.version,
        row.encryptedDEK,
        row.encryptedPayload,
        row.encryptedMetadata,
        row.kekID,
        row.publicKey ?? null,
        row.valueHash,
        row.rotationStrategy,
        row.nextRotationAt ?? null,
        row.updatedAt,
        row.deletedAt ?? null,
        row.id,
        expectedVersion,
      )
      if (updated.length !== 1) {
        throw new Error(`Optimistic lock conflict updating secret ${row.id} to version ${row.version}.`)
      }
    },

    async getSecret(id) {
      const rows = driver.query(`SELECT * FROM secret WHERE id = ? AND deleted_at IS NULL`, id)
      return rows[0] ? toSecretRow(rows[0]) : undefined
    },

    async listSecrets() {
      return driver.query(`SELECT * FROM secret WHERE deleted_at IS NULL`).map(toSecretRow)
    },

    async listSecretsForActor(actor, now) {
      const email = actor.email.toLowerCase()
      const tenantID = actor.tenantID ?? null
      const agentID = actor.agentID ?? null
      return driver
        .query(
          `SELECT * FROM secret
           WHERE deleted_at IS NULL
             AND (
               (owner_email = ? AND (scope != 'space' OR (? IS NOT NULL AND tenant_id = ?)))
               OR (scope = 'space' AND ? IS NOT NULL AND tenant_id = ?)
               OR EXISTS (
                 SELECT 1 FROM secret_grant g
                 WHERE g.secret_id = secret.id
                   AND g.revoked_at IS NULL
                   AND (g.expires_at IS NULL OR g.expires_at > ?)
                   AND (g.grantee_email IS NOT NULL OR g.grantee_tenant_id IS NOT NULL OR g.grantee_agent_id IS NOT NULL)
                   AND (g.grantee_email IS NULL OR lower(g.grantee_email) = ?)
                   AND (g.grantee_tenant_id IS NULL OR (? IS NOT NULL AND g.grantee_tenant_id = ?))
                   AND (g.grantee_agent_id IS NULL OR (? IS NOT NULL AND g.grantee_agent_id = ?))
               )
             )
           LIMIT 500`,
          email,
          tenantID,
          tenantID,
          tenantID,
          tenantID,
          now,
          email,
          tenantID,
          tenantID,
          agentID,
          agentID,
        )
        .map(toSecretRow)
    },

    async insertGrant(grant) {
      driver.run(
        `INSERT INTO secret_grant (
          id, secret_id, parent_grant_id, grantee_email, grantee_tenant_id, grantee_agent_id,
          capabilities_json, granted_by, expires_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        grant.id,
        grant.secretID,
        grant.parentGrantID ?? null,
        grant.granteeEmail ?? null,
        grant.granteeTenantID ?? null,
        grant.granteeAgentID ?? null,
        JSON.stringify(grant.capabilities),
        grant.grantedBy,
        grant.expiresAt ?? null,
        grant.revokedAt ?? null,
        grant.createdAt,
      )
    },

    async getGrant(id) {
      const rows = driver.query(`SELECT * FROM secret_grant WHERE id = ?`, id)
      return rows[0] ? toGrant(rows[0]) : undefined
    },

    async revokeGrant(id, revokedAt) {
      const rows = driver.query(`UPDATE secret_grant SET revoked_at = ? WHERE id = ? RETURNING *`, revokedAt, id)
      return rows[0] ? toGrant(rows[0]) : undefined
    },

    async listGrants(secretID) {
      const rows = secretID
        ? driver.query(`SELECT * FROM secret_grant WHERE secret_id = ?`, secretID)
        : driver.query(`SELECT * FROM secret_grant`)
      return rows.map(toGrant)
    },

    async listGrantsForSecrets(secretIDs) {
      if (secretIDs.length === 0) return []
      return driver
        .query(
          `SELECT * FROM secret_grant WHERE secret_id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(secretIDs),
        )
        .map(toGrant)
    },

    async insertReceipt(receipt) {
      driver.run(
        `INSERT INTO secret_receipt (
          id, secret_id, version, actor_email, actor_agent_id, target_host, action, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        receipt.id,
        receipt.secretID,
        receipt.version,
        receipt.actorEmail,
        receipt.actorAgentID ?? null,
        receipt.targetHost ?? null,
        receipt.action,
        receipt.at,
      )
    },

    async listReceipts(filter) {
      const normalizedEmail = filter?.actorEmail?.toLowerCase()
      if (filter?.secretID && normalizedEmail) {
        return driver
          .query(
            `SELECT * FROM secret_receipt WHERE secret_id = ? AND actor_email = ? ORDER BY at DESC LIMIT 500`,
            filter.secretID,
            normalizedEmail,
          )
          .map(toReceipt)
      }
      if (filter?.secretID) {
        return driver
          .query(`SELECT * FROM secret_receipt WHERE secret_id = ? ORDER BY at DESC LIMIT 500`, filter.secretID)
          .map(toReceipt)
      }
      if (normalizedEmail) {
        return driver
          .query(`SELECT * FROM secret_receipt WHERE actor_email = ? ORDER BY at DESC LIMIT 500`, normalizedEmail)
          .map(toReceipt)
      }
      return driver.query(`SELECT * FROM secret_receipt ORDER BY at DESC LIMIT 500`).map(toReceipt)
    },

    async insertIntake(row) {
      driver.run(
        `INSERT INTO secret_intake (
          id, token_hash, scope, owner_user_id, owner_email, tenant_id,
          spec_json, secret_id, expires_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.tokenHash,
        row.scope,
        row.ownerUserID,
        row.ownerEmail,
        row.tenantID ?? null,
        JSON.stringify(row.spec),
        row.secretID ?? null,
        row.expiresAt,
        row.completedAt ?? null,
        row.createdAt,
      )
    },

    async getIntakeByHash(tokenHash) {
      const rows = driver.query(`SELECT * FROM secret_intake WHERE token_hash = ? AND completed_at IS NULL`, tokenHash)
      return rows[0] ? toIntake(rows[0]) : undefined
    },

    async claimIntake(id, now) {
      const rows = driver.query(
        `UPDATE secret_intake SET completed_at = ? WHERE id = ? AND completed_at IS NULL AND expires_at > ? RETURNING id`,
        now,
        id,
        now,
      )
      return rows.length === 1
    },

    async unclaimIntake(id, claimedAt) {
      driver.run(
        `UPDATE secret_intake SET completed_at = NULL WHERE id = ? AND completed_at = ? AND secret_id IS NULL`,
        id,
        claimedAt,
      )
    },

    async completeIntake(id, secretID, completedAt) {
      driver.run(
        `UPDATE secret_intake SET secret_id = ?, completed_at = ?, spec_json = '{}' WHERE id = ?`,
        secretID,
        completedAt,
        id,
      )
    },

    async insertSession(row) {
      driver.run(
        `INSERT INTO secret_session (
          id, token_hash, actor_user_id, actor_email, tenant_id,
          secret_ids_json, label, expires_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.tokenHash,
        row.actorUserID,
        row.actorEmail,
        row.tenantID ?? null,
        JSON.stringify(row.secretIDs),
        row.label ?? null,
        row.expiresAt,
        row.revokedAt ?? null,
        row.createdAt,
      )
    },

    async getSession(id) {
      const rows = driver.query(`SELECT * FROM secret_session WHERE id = ?`, id)
      return rows[0] ? toSession(rows[0]) : undefined
    },

    async getSessionByHash(tokenHash) {
      const rows = driver.query(`SELECT * FROM secret_session WHERE token_hash = ?`, tokenHash)
      return rows[0] ? toSession(rows[0]) : undefined
    },

    async revokeSession(id, revokedAt) {
      const rows = driver.query(`UPDATE secret_session SET revoked_at = ? WHERE id = ? RETURNING *`, revokedAt, id)
      return rows[0] ? toSession(rows[0]) : undefined
    },

    async listSessions(actorEmail) {
      const normalized = actorEmail?.toLowerCase()
      const rows = normalized
        ? driver.query(
            `SELECT * FROM secret_session WHERE actor_email = ? ORDER BY created_at DESC LIMIT 500`,
            normalized,
          )
        : driver.query(`SELECT * FROM secret_session ORDER BY created_at DESC LIMIT 500`)
      return rows.map(toSession)
    },
  }
}
