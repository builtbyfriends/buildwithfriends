export * as SecretVault from "./vault.js"

import { Schema } from "effect"
import { SecretCrypto } from "./crypto.js"
import { Secret } from "./schema.js"

const EncryptedMetadataPayloadSchema = Schema.Struct({
  allowedHosts: Schema.Array(Schema.String),
  injection: Secret.Injection,
  rotation: Secret.Rotation,
  notes: Schema.optional(Schema.String),
})
const decodeEncryptedMetadata = Schema.decodeUnknownSync(EncryptedMetadataPayloadSchema)

const DAY_MS = 86_400_000
const INTAKE_TTL_MS = 15 * 60 * 1000

export interface StoredSecretRow {
  readonly id: Secret.ID
  readonly scope: Secret.Scope
  readonly ownerUserID: string
  readonly ownerEmail: string
  readonly tenantID?: string
  readonly name: string
  readonly kind: Secret.Kind
  readonly version: number
  readonly encryptedDEK: string
  readonly encryptedPayload: string
  readonly encryptedMetadata: string
  readonly kekID: string
  readonly publicKey?: string
  readonly valueHash: string
  readonly rotationStrategy: Secret.RotationStrategy
  readonly nextRotationAt?: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly deletedAt?: number
}

export interface StoredIntakeRow {
  readonly id: Secret.IntakeID
  readonly tokenHash: string
  readonly scope: Secret.Scope
  readonly ownerUserID: string
  readonly ownerEmail: string
  readonly tenantID?: string
  readonly spec: IntakeSpec
  readonly secretID?: Secret.ID
  readonly expiresAt: number
  readonly completedAt?: number
  readonly createdAt: number
}

export interface IntakeSpec {
  readonly name: string
  readonly kind: Secret.Kind
  readonly allowedHosts: ReadonlyArray<string>
  readonly injection: Secret.Injection
  readonly rotation: Secret.Rotation
  readonly notes?: string
  readonly shareWithEmails?: ReadonlyArray<string>
}

interface EncryptedMetadataPayload {
  readonly allowedHosts: ReadonlyArray<string>
  readonly injection: Secret.Injection
  readonly rotation: Secret.Rotation
  readonly notes?: string
}

export interface StoredSessionRow {
  readonly id: Secret.SessionID
  readonly tokenHash: string
  readonly actorUserID: string
  readonly actorEmail: string
  readonly tenantID?: string
  readonly secretIDs: ReadonlyArray<Secret.ID>
  readonly label?: string
  readonly expiresAt: number
  readonly revokedAt?: number
  readonly createdAt: number
}

export interface SecretActor {
  readonly userID: string
  readonly email: string
  readonly tenantID?: string
  readonly agentID?: string
  readonly isAdmin?: boolean
}

export interface SecretStoreBackend {
  insertSecret(row: StoredSecretRow): Promise<void>
  updateSecret(row: StoredSecretRow): Promise<void>
  getSecret(id: Secret.ID): Promise<StoredSecretRow | undefined>
  listSecrets(): Promise<ReadonlyArray<StoredSecretRow>>
  listSecretsForActor?(actor: SecretActor, now: number): Promise<ReadonlyArray<StoredSecretRow>>
  insertGrant(grant: Secret.Grant): Promise<void>
  getGrant?(id: Secret.GrantID): Promise<Secret.Grant | undefined>
  revokeGrant(id: Secret.GrantID, revokedAt: number): Promise<Secret.Grant | undefined>
  listGrants(secretID?: Secret.ID): Promise<ReadonlyArray<Secret.Grant>>
  listGrantsForSecrets?(secretIDs: ReadonlyArray<Secret.ID>): Promise<ReadonlyArray<Secret.Grant>>
  insertReceipt(receipt: Secret.Receipt): Promise<void>
  listReceipts(filter?: {
    readonly secretID?: Secret.ID
    readonly actorEmail?: string
  }): Promise<ReadonlyArray<Secret.Receipt>>
  insertIntake(row: StoredIntakeRow): Promise<void>
  getIntakeByHash(tokenHash: string): Promise<StoredIntakeRow | undefined>
  claimIntake?(id: Secret.IntakeID, now: number): Promise<boolean>
  unclaimIntake?(id: Secret.IntakeID, claimedAt: number): Promise<void>
  completeIntake(id: Secret.IntakeID, secretID: Secret.ID, completedAt: number): Promise<void>
  insertSession?(row: StoredSessionRow): Promise<void>
  getSession?(id: Secret.SessionID): Promise<StoredSessionRow | undefined>
  getSessionByHash?(tokenHash: string): Promise<StoredSessionRow | undefined>
  revokeSession?(id: Secret.SessionID, revokedAt: number): Promise<StoredSessionRow | undefined>
  listSessions?(actorEmail?: string): Promise<ReadonlyArray<StoredSessionRow>>
}

/** In-memory SecretStoreBackend for local dev, tests, and single-isolate harnesses. */
export function makeMemorySecretStore(): SecretStoreBackend {
  const secrets = new Map<Secret.ID, StoredSecretRow>()
  const grants = new Map<Secret.GrantID, Secret.Grant>()
  const receipts: Array<Secret.Receipt> = []
  const intakes = new Map<string, StoredIntakeRow>()
  const sessions = new Map<string, StoredSessionRow>()

  return {
    async insertSecret(row) {
      secrets.set(row.id, row)
    },
    async updateSecret(row) {
      if (row.version > 1) {
        const existing = secrets.get(row.id)
        if (!existing || existing.version !== row.version - 1) {
          throw new Error(`Optimistic lock conflict updating secret ${row.id} to version ${row.version}.`)
        }
      }
      secrets.set(row.id, row)
    },
    async getSecret(id) {
      const row = secrets.get(id)
      return row && row.deletedAt === undefined ? row : undefined
    },
    async listSecrets() {
      return Array.from(secrets.values()).filter((row) => row.deletedAt === undefined)
    },
    async insertGrant(grant) {
      grants.set(grant.id, grant)
    },
    async getGrant(id) {
      return grants.get(id)
    },
    async revokeGrant(id, revokedAt) {
      const existing = grants.get(id)
      if (!existing) return undefined
      const updated: Secret.Grant = { ...existing, revokedAt }
      grants.set(id, updated)
      return updated
    },
    async listGrants(secretID) {
      const all = Array.from(grants.values())
      return secretID ? all.filter((g) => g.secretID === secretID) : all
    },
    async insertReceipt(receipt) {
      receipts.push(receipt)
    },
    async listReceipts(filter) {
      return receipts.filter((r) => {
        if (filter?.secretID && r.secretID !== filter.secretID) return false
        if (filter?.actorEmail && r.actorEmail.toLowerCase() !== filter.actorEmail.toLowerCase()) return false
        return true
      })
    },
    async insertIntake(row) {
      intakes.set(row.tokenHash, row)
    },
    async getIntakeByHash(tokenHash) {
      const row = intakes.get(tokenHash)
      return row && row.completedAt === undefined ? row : undefined
    },
    async claimIntake(id, now) {
      for (const [hash, row] of intakes.entries()) {
        if (row.id === id) {
          if (row.completedAt !== undefined || row.expiresAt <= now) return false
          intakes.set(hash, { ...row, completedAt: now })
          return true
        }
      }
      return false
    },
    async unclaimIntake(id, claimedAt) {
      for (const [hash, row] of intakes.entries()) {
        if (row.id === id) {
          if (row.completedAt === claimedAt && row.secretID === undefined) {
            intakes.set(hash, { ...row, completedAt: undefined })
          }
          return
        }
      }
    },
    async completeIntake(id, secretID, completedAt) {
      for (const [hash, row] of intakes.entries()) {
        if (row.id === id) {
          intakes.set(hash, {
            ...row,
            secretID,
            completedAt,
            spec: { ...row.spec, notes: undefined, shareWithEmails: undefined },
          })
          return
        }
      }
    },
    async insertSession(row) {
      sessions.set(row.tokenHash, row)
    },
    async getSessionByHash(tokenHash) {
      return sessions.get(tokenHash)
    },
    async revokeSession(id, revokedAt) {
      for (const [hash, row] of sessions.entries()) {
        if (row.id === id) {
          const updated: StoredSessionRow = { ...row, revokedAt }
          sessions.set(hash, updated)
          return updated
        }
      }
      return undefined
    },
    async listSessions(actorEmail) {
      const all = Array.from(sessions.values())
      if (!actorEmail) return all
      const clean = actorEmail.toLowerCase()
      return all.filter((s) => s.actorEmail.toLowerCase() === clean)
    },
  }
}

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: "PEM private key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u },
  { label: "API secret key (sk-)", pattern: /^sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/u },
  { label: "Stripe restricted key (rk_)", pattern: /^rk_(?:live|test)_[A-Za-z0-9]{16,}/u },
  { label: "Stripe webhook secret (whsec_)", pattern: /^whsec_[A-Za-z0-9]{16,}/u },
  { label: "GitHub token", pattern: /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|^github_pat_[A-Za-z0-9_]{20,}/u },
  { label: "Slack token", pattern: /^xox[baprs]-[A-Za-z0-9-]{16,}|^xapp-[A-Za-z0-9-]{16,}/u },
  { label: "Google API key (AIza)", pattern: /^AIza[0-9A-Za-z_-]{20,}/u },
  { label: "AWS access key (AKIA/ASIA)", pattern: /^(?:AKIA|ASIA)[0-9A-Z]{16}$/u },
  { label: "Linear API key (lin_api_)", pattern: /^lin_api_[A-Za-z0-9]{20,}/u },
  { label: "PlanetScale token (pscale_tkn_)", pattern: /^pscale_tkn_[A-Za-z0-9_-]{20,}/u },
  { label: "Resend API key (re_)", pattern: /^re_[A-Za-z0-9_]{20,}/u },
  { label: "Terces placeholder", pattern: /^terces_sec_[A-Za-z0-9_-]{12,}/u },
  { label: "Bearer token", pattern: /^Bearer\s+\S{16,}/iu },
  { label: "Postgres/MySQL URL with password", pattern: /^(?:postgres(?:ql)?|mysql):\/\/[^/\s:@]+:[^/\s@]+@/iu },
]

export function detectSecretLikeValue(value: string): string | undefined {
  const trimmed = value.trim()
  for (const rule of SECRET_VALUE_PATTERNS) {
    if (rule.pattern.test(trimmed)) return rule.label
  }
  return undefined
}

const DEFAULT_CONFIG_ROTATION: Secret.Rotation = {
  provider: "config",
  managementURL: "https://terces.local/config",
  strategy: "manual_guided",
  cadenceDays: 3650,
}

function normalizeHostsOrThrow(hosts: ReadonlyArray<string>, allowEmpty = false): Array<string> {
  if (!allowEmpty && hosts.length === 0) {
    throw new Error("allowed_hosts is required and must contain at least one exact hostname.")
  }
  const normalized: Array<string> = []
  for (const raw of hosts) {
    const clean = Secret.normalizeHost(raw)
    if (!clean) throw new Error(`Invalid allowed_hosts entry: "${raw}". Pass exact hostnames like "api.stripe.com".`)
    if (!normalized.includes(clean)) normalized.push(clean)
  }
  return normalized
}

function validateRotationOrThrow(rotation: Secret.Rotation, now: number): Secret.Rotation {
  if (!rotation.provider.trim()) throw new Error("rotation.provider is required.")
  if (!Secret.isValidHttpURL(rotation.managementURL)) {
    throw new Error(`rotation.management_url must be a valid http(s) URL (got "${rotation.managementURL}").`)
  }
  if (rotation.apiEndpoint !== undefined && !Secret.isValidHttpURL(rotation.apiEndpoint)) {
    throw new Error(`rotation.api_endpoint must be a valid http(s) URL (got "${rotation.apiEndpoint}").`)
  }
  if (!Number.isFinite(rotation.cadenceDays) || rotation.cadenceDays <= 0) {
    throw new Error("rotation.cadence_days must be a positive number.")
  }
  // Jittered renewal (+/- 5%) avoids thundering herds and predictable rotation timing windows.
  const jitter = 0.95 + (crypto.getRandomValues(new Uint32Array(1))[0] / 0xffffffff) * 0.1
  const nextRotationAt = rotation.nextRotationAt ?? Math.round(now + rotation.cadenceDays * DAY_MS * jitter)
  return {
    ...rotation,
    provider: rotation.provider.trim().toLowerCase(),
    lastRotatedAt: rotation.lastRotatedAt ?? now,
    nextRotationAt,
  }
}

function adFor(row: Pick<StoredSecretRow, "id" | "scope" | "tenantID" | "version">) {
  return {
    scope: row.scope,
    tenantID: row.tenantID ?? "personal",
    secretID: row.id,
    version: row.version,
  }
}

function fuzzyScore(needle: string, haystack: string): number {
  const q = needle.toLowerCase().trim()
  const h = haystack.toLowerCase()
  if (!q) return 0
  if (h === q) return 100
  if (h.includes(q)) return 80 - Math.min(20, h.length - q.length)
  let qi = 0
  for (let hi = 0; hi < h.length && qi < q.length; hi += 1) {
    if (h[hi] === q[qi]) qi += 1
  }
  if (qi === q.length) return 40
  const overlap = q.split(/\s+/u).filter((token) => token.length >= 2 && h.includes(token)).length
  return overlap > 0 ? 25 + overlap * 10 : 0
}

export interface SecretVaultService {
  create(input: {
    readonly actor: SecretActor
    readonly scope: Secret.Scope
    readonly name: string
    readonly kind: Secret.Kind
    readonly value: string
    readonly allowedHosts: ReadonlyArray<string>
    readonly injection: Secret.Injection
    readonly rotation: Secret.Rotation
    readonly notes?: string
    readonly publicKey?: string
    readonly shareWithEmails?: ReadonlyArray<string>
    readonly force?: boolean
  }): Promise<{ readonly metadata: Secret.Metadata; readonly verified: true }>

  /** Read a non-secret (`kind: "config"`) entry by ID or exact name. Refuses real secrets. */
  getConfig(input: {
    readonly actor: SecretActor
    readonly idOrName: string
  }): Promise<{ readonly metadata: Secret.Metadata; readonly value: string }>

  /** Create or update a non-secret (`kind: "config"`) entry. Refuses secret-like values unless `force: true` and never overwrites a real secret. */
  setConfig(input: {
    readonly actor: SecretActor
    readonly scope: Secret.Scope
    readonly name: string
    readonly value: string
    readonly notes?: string
    readonly shareWithEmails?: ReadonlyArray<string>
    readonly force?: boolean
  }): Promise<{ readonly metadata: Secret.Metadata; readonly value: string; readonly created: boolean }>

  generate(input: {
    readonly actor: SecretActor
    readonly scope: Secret.Scope
    readonly name: string
    readonly kind: Secret.Kind
    readonly algorithm: Secret.PqAlgorithm
    readonly allowedHosts: ReadonlyArray<string>
    readonly injection: Secret.Injection
    readonly rotation: Secret.Rotation
    readonly notes?: string
    readonly shareWithEmails?: ReadonlyArray<string>
  }): Promise<{
    readonly metadata: Secret.Metadata
    readonly algorithm: string
    readonly postQuantumNative: boolean
    readonly verified: true
  }>

  find(input: { readonly actor: SecretActor; readonly queries: ReadonlyArray<string> }): Promise<{
    readonly matches: ReadonlyArray<Secret.Metadata & { readonly matchedQueries: ReadonlyArray<string> }>
    readonly suggestions: ReadonlyArray<{ readonly query: string; readonly candidates: ReadonlyArray<string> }>
  }>

  share(input: {
    readonly actor: SecretActor
    readonly secretID: Secret.ID
    readonly granteeEmail?: string
    readonly granteeTenantID?: string
    readonly granteeAgentID?: string
    readonly capabilities?: ReadonlyArray<Secret.Capability>
    readonly expiresAt?: number
  }): Promise<Secret.Grant>

  revokeGrant(input: {
    readonly actor: SecretActor
    readonly grantID: Secret.GrantID
  }): Promise<{ readonly revoked: Secret.Grant; readonly offboardingSecrets: ReadonlyArray<Secret.Metadata> }>

  /** Revokes every live grant on the secret made out to this email, however many there are. */
  revokeAccess(input: {
    readonly actor: SecretActor
    readonly secretID: Secret.ID
    readonly granteeEmail: string
  }): Promise<{ readonly revoked: ReadonlyArray<Secret.GrantID> }>

  compare(input: {
    readonly actor: SecretActor
    readonly secretID: Secret.ID
    readonly candidateValue: string
  }): Promise<{ readonly matches: boolean }>

  resolveSandboxBindings(input: {
    readonly actor: SecretActor
    readonly secretIDs: ReadonlyArray<Secret.ID>
  }): Promise<ReadonlyArray<Secret.SandboxBinding>>

  rotate(input: {
    readonly actor: SecretActor
    readonly secretID: Secret.ID
    readonly newValue?: string
    readonly algorithm?: Secret.PqAlgorithm
  }): Promise<{
    readonly status: "rotated" | "guided_required"
    readonly metadata: Secret.Metadata
    readonly managementURL: string
    readonly algorithm?: string
  }>

  audit(input: { readonly actor: SecretActor; readonly now?: number }): Promise<{
    readonly total: number
    readonly overdueRotations: ReadonlyArray<{
      readonly id: Secret.ID
      readonly name: string
      readonly managementURL: string
      readonly nextRotationAt: number
    }>
    readonly duplicateNames: ReadonlyArray<string>
    readonly staticCredentials: number
    readonly dynamicCredentials: number
  }>

  offboardingQueue(input: { readonly actor: SecretActor; readonly revokedEmail: string }): Promise<
    ReadonlyArray<{
      readonly secret: Secret.Metadata
      readonly lastUsedAt: number
      readonly action: Secret.ReceiptAction
    }>
  >

  createIntake(input: {
    readonly actor: SecretActor
    readonly scope: Secret.Scope
    readonly spec: IntakeSpec
  }): Promise<{ readonly intakeID: Secret.IntakeID; readonly token: string; readonly expiresAt: number }>

  getIntake(token: string): Promise<StoredIntakeRow | undefined>

  completeIntake(input: {
    readonly token: string
    readonly value?: string
    readonly generateAlgorithm?: Secret.PqAlgorithm
  }): Promise<{ readonly metadata: Secret.Metadata; readonly verified: true }>

  createSandboxSession(input: {
    readonly actor: SecretActor
    readonly secretIDs: ReadonlyArray<Secret.ID>
    readonly ttlSeconds?: number
    readonly label?: string
  }): Promise<{
    readonly session: Secret.SandboxSession
    readonly token: string
    readonly bindings: ReadonlyArray<Omit<Secret.SandboxBinding, "value">>
  }>

  resolveSandboxSession(
    token: string,
    requestedSecretID?: Secret.ID,
  ): Promise<
    | {
        readonly session: Secret.SandboxSession
        readonly bindings: ReadonlyArray<Secret.SandboxBinding>
      }
    | undefined
  >

  /**
   * Real values for a program that can't work through the proxy, such as Apple code signing.
   * Needs a live "reveal" grant made out to this actor's own email. Owning a secret, sharing its space,
   * and acting as an agent all give nothing. One refused name refuses the whole request.
   * `ownerEmail` says whose secrets these are, so nobody else can supply a value by sharing one with the same name.
   */
  reveal(input: {
    readonly actor: SecretActor
    readonly ownerEmail: string
    readonly names: ReadonlyArray<string>
  }): Promise<ReadonlyArray<{ readonly secretID: Secret.ID; readonly envName: string; readonly value: string }>>

  /**
   * Blindly push secrets from the vault directly to a Cloudflare Worker's secret bindings.
   * Uses the vault's own stored `CLOUDFLARE_API_TOKEN` (or `cfTokenSecret`) and never returns raw secret bytes.
   */
  pushCloudflareSecrets(input: {
    readonly actor: SecretActor
    readonly accountID: string
    readonly workerName: string
    readonly secrets: ReadonlyArray<{ readonly secret: string; readonly bindingName?: string }>
    readonly cfTokenSecret?: string
    readonly allowedWorkerPrefixes?: ReadonlyArray<string>
    readonly fetchImpl?: typeof fetch
  }): Promise<{
    readonly workerName: string
    readonly accountID: string
    readonly pushed: ReadonlyArray<{
      readonly secretID: Secret.ID
      readonly secretName: string
      readonly bindingName: string
    }>
  }>

  revokeSandboxSession(input: {
    readonly actor: SecretActor
    readonly sessionID: Secret.SessionID
  }): Promise<Secret.SandboxSession>

  listSandboxSessions(input: { readonly actor: SecretActor }): Promise<ReadonlyArray<Secret.SandboxSession>>
}

function envNameFor(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase()
}

export function makeSecretVaultService(input: {
  readonly store: SecretStoreBackend
  readonly kek: SecretCrypto.KekConfig
}): SecretVaultService {
  const { store, kek } = input
  const fallbackSessions = new Map<string, StoredSessionRow>()
  const COMPARE_WINDOW_MS = 60_000
  const COMPARE_MAX_ATTEMPTS = 20
  const COMPARE_MAX_KEYS = 1000
  const compareAttempts = new Map<string, Array<number>>()

  function grantMatchesActor(grant: Secret.Grant, actor: SecretActor): boolean {
    if (!grant.granteeEmail && !grant.granteeTenantID && !grant.granteeAgentID) return false
    if (grant.granteeEmail && grant.granteeEmail.toLowerCase() !== actor.email.toLowerCase()) return false
    if (grant.granteeTenantID && grant.granteeTenantID !== actor.tenantID) return false
    if (grant.granteeAgentID && grant.granteeAgentID !== actor.agentID) return false
    return true
  }

  async function revokeGranteeSessions(granteeEmail: string, secretID: Secret.ID, now: number): Promise<void> {
    const cleanEmail = granteeEmail.toLowerCase()
    const granteeSessions = store.listSessions
      ? await store.listSessions(cleanEmail)
      : Array.from(fallbackSessions.values()).filter((s) => s.actorEmail.toLowerCase() === cleanEmail)
    for (const sess of granteeSessions) {
      if (sess.revokedAt !== undefined || sess.expiresAt <= now) continue
      if (!sess.secretIDs.includes(secretID)) continue
      if (store.revokeSession) {
        await store.revokeSession(sess.id, now)
      } else {
        fallbackSessions.set(sess.tokenHash, { ...sess, revokedAt: now })
      }
    }
  }

  async function toMetadata(row: StoredSecretRow): Promise<Secret.Metadata> {
    const meta = await SecretCrypto.unsealSecretMetadata<EncryptedMetadataPayload>({
      encryptedDEK: row.encryptedDEK,
      encryptedMetadata: row.encryptedMetadata,
      ad: adFor(row),
      kek,
      kekID: row.kekID,
      decode: decodeEncryptedMetadata,
    })
    const configValue = Secret.isConfigKind(row.kind)
      ? await SecretCrypto.unsealSecretValue({
          encryptedDEK: row.encryptedDEK,
          encryptedPayload: row.encryptedPayload,
          ad: adFor(row),
          kek,
          kekID: row.kekID,
        })
      : undefined
    return {
      id: row.id,
      ref: Secret.refFor(row.id, row.name),
      scope: row.scope,
      ...(row.tenantID ? { tenantID: row.tenantID } : null),
      name: row.name,
      kind: row.kind,
      version: row.version,
      allowedHosts: meta.allowedHosts,
      injection: meta.injection,
      rotation: meta.rotation,
      ...(row.publicKey ? { publicKey: row.publicKey } : null),
      ...(configValue !== undefined ? { value: configValue } : null),
      ...(meta.notes ? { notes: meta.notes } : null),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }

  /** Making a space's secret gives no access once the maker acts from outside that space. */
  function ownsRow(row: StoredSecretRow, actor: SecretActor): boolean {
    if (row.ownerEmail.toLowerCase() !== actor.email.toLowerCase()) return false
    return row.scope !== "space" || row.tenantID === actor.tenantID
  }

  function hasDirectAccess(row: StoredSecretRow, actor: SecretActor, required: Secret.Capability): boolean {
    if (ownsRow(row, actor)) return true
    if (row.scope === "space" && row.tenantID && actor.tenantID && row.tenantID === actor.tenantID) {
      return required === "use"
    }
    return false
  }

  function hasGrantAccess(
    grants: ReadonlyArray<Secret.Grant>,
    actor: SecretActor,
    required: Secret.Capability,
    now: number,
  ): boolean {
    const byID = new Map(grants.map((g) => [g.id, g]))
    const isLineageActive = (grant: Secret.Grant): boolean => {
      const visited = new Set<Secret.GrantID>([grant.id])
      let parentID = grant.parentGrantID
      while (parentID !== undefined) {
        if (visited.has(parentID)) return false
        visited.add(parentID)
        const parent = byID.get(parentID)
        if (!parent || parent.revokedAt !== undefined) return false
        if (parent.expiresAt !== undefined && parent.expiresAt <= now) return false
        parentID = parent.parentGrantID
      }
      return true
    }
    return grants.some(
      (grant) =>
        grant.revokedAt === undefined &&
        (grant.expiresAt === undefined || grant.expiresAt > now) &&
        grant.capabilities.includes(required) &&
        grantMatchesActor(grant, actor) &&
        isLineageActive(grant),
    )
  }

  async function canAccess(
    row: StoredSecretRow,
    actor: SecretActor,
    required: Secret.Capability,
    now: number,
  ): Promise<boolean> {
    if (hasDirectAccess(row, actor, required)) return true
    const grants = await store.listGrants(row.id)
    return hasGrantAccess(grants, actor, required, now)
  }

  async function hasRevealGrant(row: StoredSecretRow, actor: SecretActor, now: number): Promise<boolean> {
    if (actor.agentID !== undefined) return false
    const email = actor.email.toLowerCase()
    return (await store.listGrants(row.id)).some(
      (grant) =>
        grant.revokedAt === undefined &&
        (grant.expiresAt === undefined || grant.expiresAt > now) &&
        grant.capabilities.includes("reveal") &&
        grant.granteeEmail?.toLowerCase() === email &&
        grantMatchesActor(grant, actor),
    )
  }

  async function listAccessibleRows(actor: SecretActor, required: Secret.Capability, now = Date.now()) {
    const candidates = store.listSecretsForActor
      ? await store.listSecretsForActor(actor, now)
      : await store.listSecrets()
    const needGrants = candidates.filter((row) => !hasDirectAccess(row, actor, required))
    if (needGrants.length === 0) return [...candidates]
    if (!store.listGrantsForSecrets) {
      const accessible: Array<StoredSecretRow> = []
      for (const row of candidates) {
        if (await canAccess(row, actor, required, now)) accessible.push(row)
      }
      return accessible
    }
    const allGrants = await store.listGrantsForSecrets(needGrants.map((row) => row.id))
    const grantsBySecret = new Map<Secret.ID, Array<Secret.Grant>>()
    for (const grant of allGrants) {
      const list = grantsBySecret.get(grant.secretID)
      if (list) {
        list.push(grant)
        continue
      }
      grantsBySecret.set(grant.secretID, [grant])
    }
    return candidates.filter((row) => {
      if (hasDirectAccess(row, actor, required)) return true
      return hasGrantAccess(grantsBySecret.get(row.id) ?? [], actor, required, now)
    })
  }

  const service: SecretVaultService = {
    async create(params) {
      const now = Date.now()
      const cleanName = params.name.trim()
      if (!cleanName) throw new Error("Secret name is required.")
      if (!params.value) throw new Error("Secret value cannot be empty.")
      if (params.scope === "space" && !params.actor.tenantID) {
        throw new Error("Space-scoped secrets require a target space (tenantID).")
      }
      const isConfig = Secret.isConfigKind(params.kind)
      if (isConfig && !params.force) {
        const secretLike = detectSecretLikeValue(params.value)
        if (secretLike) {
          throw new Error(
            `Value for config "${cleanName}" looks like a real secret (${secretLike}). Store it as a secret instead, or pass force=true if this is truly public.`,
          )
        }
      }
      const allowedHosts = normalizeHostsOrThrow(params.allowedHosts, isConfig)
      const rotation = validateRotationOrThrow(params.rotation, now)

      const existing = store.listSecretsForActor
        ? await store.listSecretsForActor(params.actor, now)
        : await store.listSecrets()
      const duplicate = existing.find(
        (row) =>
          row.name.toLowerCase() === cleanName.toLowerCase() &&
          row.scope === params.scope &&
          (params.scope === "space"
            ? row.tenantID === params.actor.tenantID
            : row.ownerEmail.toLowerCase() === params.actor.email.toLowerCase()),
      )
      if (duplicate) {
        throw new Error(`Secret "${cleanName}" already exists (${duplicate.id}). Rotate it instead of overwriting.`)
      }

      const id = Secret.ID.create()
      const scopedTenantID = params.scope === "space" ? params.actor.tenantID : undefined
      const ad = { scope: params.scope, tenantID: scopedTenantID ?? "personal", secretID: id, version: 1 }
      const metadataPayload: EncryptedMetadataPayload = {
        allowedHosts,
        injection: params.injection,
        rotation,
        ...(params.notes ? { notes: params.notes } : null),
      }
      const sealed = await SecretCrypto.sealSecret({
        value: params.value,
        metadata: metadataPayload,
        ad,
        kek,
      })
      const valueHash = await SecretCrypto.computeValueHash(params.value, id, kek, sealed.kekID)
      const row: StoredSecretRow = {
        id,
        scope: params.scope,
        ownerUserID: params.actor.userID,
        ownerEmail: params.actor.email.toLowerCase(),
        ...(params.scope === "space" && params.actor.tenantID ? { tenantID: params.actor.tenantID } : null),
        name: cleanName,
        kind: params.kind,
        version: 1,
        encryptedDEK: sealed.encryptedDEK,
        encryptedPayload: sealed.encryptedPayload,
        encryptedMetadata: sealed.encryptedMetadata,
        kekID: sealed.kekID,
        ...(params.publicKey ? { publicKey: params.publicKey } : null),
        valueHash,
        rotationStrategy: rotation.strategy,
        nextRotationAt: rotation.nextRotationAt,
        createdAt: now,
        updatedAt: now,
      }
      await store.insertSecret(row)

      // Read-back verification (2password pattern): confirm envelope unseals cleanly before returning receipt.
      let readBack: StoredSecretRow | undefined
      try {
        readBack = await store.getSecret(id)
        if (!readBack) throw new Error("Write verification failed: secret not found on read-back.")
        const verifiedValue = await SecretCrypto.unsealSecretValue({
          encryptedDEK: readBack.encryptedDEK,
          encryptedPayload: readBack.encryptedPayload,
          ad,
          kek,
          kekID: readBack.kekID,
        })
        if (!SecretCrypto.constantTimeEqual(verifiedValue, params.value)) {
          throw new Error("Write verification failed: decrypted value mismatch.")
        }
      } catch (err) {
        await store.updateSecret({ ...row, deletedAt: Date.now(), updatedAt: Date.now() }).catch(() => undefined)
        throw err
      }

      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: id,
        version: 1,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: params.publicKey ? "generated" : "created",
        at: now,
      })

      if (params.shareWithEmails && params.shareWithEmails.length > 0) {
        for (const rawEmail of params.shareWithEmails) {
          const granteeEmail = rawEmail.trim().toLowerCase()
          if (!granteeEmail || granteeEmail === params.actor.email.toLowerCase()) continue
          await service.share({
            actor: params.actor,
            secretID: id,
            granteeEmail,
            capabilities: ["use"],
          })
        }
      }

      return { metadata: await toMetadata(readBack), verified: true }
    },

    async getConfig(params) {
      const now = Date.now()
      const ref = params.idOrName.trim()
      if (!ref) throw new Error("Config name or ID is required.")
      let row: StoredSecretRow | undefined
      if (/^sec_[a-z0-9]+$/u.test(ref)) {
        const candidate = await store.getSecret(Secret.ID.make(ref))
        if (candidate && (await canAccess(candidate, params.actor, "use", now))) {
          row = candidate
        }
      } else {
        const accessible = await listAccessibleRows(params.actor, "use", now)
        row = accessible.find((r) => r.name.toLowerCase() === ref.toLowerCase())
      }
      if (!row) throw new Error(`Config "${ref}" not found.`)
      if (!Secret.isConfigKind(row.kind)) {
        throw new Error(`"${row.name}" (${row.id}) is a secret (${row.kind}), not a readable config value.`)
      }
      const metadata = await toMetadata(row)
      const value = metadata.value ?? ""
      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: row.id,
        version: row.version,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "read_config",
        at: now,
      })
      return { metadata, value }
    },

    async setConfig(params) {
      const now = Date.now()
      const cleanName = params.name.trim()
      if (!cleanName) throw new Error("Config name is required.")
      if (!params.value) throw new Error("Config value cannot be empty.")
      if (params.scope === "space" && !params.actor.tenantID) {
        throw new Error("Space-scoped config entries require a target space (tenantID).")
      }
      if (!params.force) {
        const secretLike = detectSecretLikeValue(params.value)
        if (secretLike) {
          throw new Error(
            `Value for config "${cleanName}" looks like a real secret (${secretLike}). Store it as a secret instead, or pass force=true if this is truly public.`,
          )
        }
      }

      const existingRows = store.listSecretsForActor
        ? await store.listSecretsForActor(params.actor, now)
        : await store.listSecrets()
      const existing = existingRows.find(
        (row) =>
          row.name.toLowerCase() === cleanName.toLowerCase() &&
          row.scope === params.scope &&
          (params.scope === "space"
            ? row.tenantID === params.actor.tenantID
            : row.ownerEmail.toLowerCase() === params.actor.email.toLowerCase()),
      )

      if (!existing) {
        const created = await service.create({
          actor: params.actor,
          scope: params.scope,
          name: cleanName,
          kind: "config",
          value: params.value,
          allowedHosts: [],
          injection: { mode: "none" },
          rotation: DEFAULT_CONFIG_ROTATION,
          ...(params.notes ? { notes: params.notes } : null),
          ...(params.shareWithEmails ? { shareWithEmails: params.shareWithEmails } : null),
          ...(params.force ? { force: true } : null),
        })
        return { metadata: created.metadata, value: params.value, created: true }
      }

      if (!Secret.isConfigKind(existing.kind)) {
        throw new Error(
          `Cannot overwrite secret "${cleanName}" (${existing.id}, kind=${existing.kind}) with a config value.`,
        )
      }
      if (!(await canAccess(existing, params.actor, "rotate", now))) {
        throw new Error(`Actor ${params.actor.email} lacks permission to update config "${cleanName}".`)
      }

      const meta = await toMetadata(existing)
      const nextVersion = existing.version + 1
      const ad = {
        scope: existing.scope,
        tenantID: existing.tenantID ?? "personal",
        secretID: existing.id,
        version: nextVersion,
      }
      const nextNotes = params.notes !== undefined ? params.notes : meta.notes
      const sealed = await SecretCrypto.sealSecret({
        value: params.value,
        metadata: {
          allowedHosts: meta.allowedHosts,
          injection: meta.injection,
          rotation: meta.rotation,
          ...(nextNotes ? { notes: nextNotes } : null),
        },
        ad,
        kek,
      })
      const nextRow: StoredSecretRow = {
        ...existing,
        version: nextVersion,
        encryptedDEK: sealed.encryptedDEK,
        encryptedPayload: sealed.encryptedPayload,
        encryptedMetadata: sealed.encryptedMetadata,
        kekID: sealed.kekID,
        valueHash: await SecretCrypto.computeValueHash(params.value, existing.id, kek, sealed.kekID),
        updatedAt: now,
      }
      await store.updateSecret(nextRow)

      const readBack = await store.getSecret(existing.id)
      if (!readBack || readBack.version !== nextVersion) {
        throw new Error("Config update verification failed: entry not found or version mismatch on read-back.")
      }
      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: existing.id,
        version: nextVersion,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "rotated",
        at: now,
      })
      if (params.shareWithEmails && params.shareWithEmails.length > 0) {
        for (const rawEmail of params.shareWithEmails) {
          const granteeEmail = rawEmail.trim().toLowerCase()
          if (!granteeEmail || granteeEmail === params.actor.email.toLowerCase()) continue
          await service.share({
            actor: params.actor,
            secretID: existing.id,
            granteeEmail,
            capabilities: ["use"],
          })
        }
      }
      return { metadata: await toMetadata(readBack), value: params.value, created: false }
    },

    async generate(params) {
      if (Secret.isConfigKind(params.kind)) {
        throw new Error('Cannot generate a post-quantum secret with kind="config". Use a secret kind instead.')
      }
      const generated = await SecretCrypto.generatePostQuantumSecret(params.algorithm)
      const created = await service.create({
        actor: params.actor,
        scope: params.scope,
        name: params.name,
        kind: params.kind,
        value: generated.value,
        allowedHosts: params.allowedHosts,
        injection: params.injection,
        rotation: params.rotation,
        notes: params.notes,
        publicKey: generated.publicKey,
        shareWithEmails: params.shareWithEmails,
      })
      return {
        metadata: created.metadata,
        algorithm: generated.algorithm,
        postQuantumNative: generated.postQuantumNative,
        verified: true,
      }
    },

    async find(params) {
      const rows = await listAccessibleRows(params.actor, "use")
      const metas = await Promise.all(rows.map((row) => toMetadata(row)))
      const queries = params.queries.map((q) => q.trim()).filter(Boolean)
      if (queries.length === 0) {
        return {
          matches: metas.map((meta) => ({ ...meta, matchedQueries: ["*"] })),
          suggestions: [],
        }
      }

      const matchMap = new Map<Secret.ID, { meta: Secret.Metadata; queries: Array<string> }>()
      const suggestions: Array<{ readonly query: string; readonly candidates: ReadonlyArray<string> }> = []

      for (const query of queries) {
        const scored = metas
          .map((meta) => ({
            meta,
            score: Math.max(
              fuzzyScore(query, meta.name),
              fuzzyScore(query, meta.rotation.provider),
              ...meta.allowedHosts.map((host) => fuzzyScore(query, host)),
            ),
          }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score)

        const strong = scored.filter((entry) => entry.score >= 40)
        if (strong.length > 0) {
          for (const entry of strong) {
            const existing = matchMap.get(entry.meta.id)
            if (existing) existing.queries.push(query)
            else matchMap.set(entry.meta.id, { meta: entry.meta, queries: [query] })
          }
          continue
        }
        suggestions.push({
          query,
          candidates: scored.slice(0, 5).map((entry) => entry.meta.name),
        })
      }

      return {
        matches: Array.from(matchMap.values()).map((entry) => ({
          ...entry.meta,
          matchedQueries: entry.queries,
        })),
        suggestions,
      }
    },

    async share(params) {
      const now = Date.now()
      const row = await store.getSecret(params.secretID)
      if (!row) throw new Error(`Secret ${params.secretID} not found.`)
      if (!(await canAccess(row, params.actor, "share", now))) {
        throw new Error(`Actor ${params.actor.email} lacks "share" permission on ${params.secretID}.`)
      }
      if (!params.granteeEmail && !params.granteeTenantID && !params.granteeAgentID) {
        throw new Error("Specify granteeEmail, granteeTenantID, or granteeAgentID.")
      }
      if (params.capabilities?.includes("reveal") && params.actor.agentID !== undefined) {
        throw new Error('Agents cannot grant the "reveal" capability.')
      }
      if (params.granteeAgentID && !params.granteeEmail && !params.granteeTenantID) {
        throw new Error("granteeAgentID requires granteeEmail or granteeTenantID.")
      }
      if (params.expiresAt !== undefined && (!Number.isFinite(params.expiresAt) || params.expiresAt <= now)) {
        throw new Error("Grant expiresAt must be a finite timestamp in the future.")
      }

      if (params.granteeEmail && params.granteeEmail.trim().toLowerCase() === row.ownerEmail.toLowerCase()) {
        throw new Error("Cannot issue a grant to the secret owner.")
      }

      const requestedCaps: Array<Secret.Capability> =
        params.capabilities && params.capabilities.length > 0 ? [...params.capabilities] : ["use"]
      let effectiveExpiresAt = params.expiresAt
      let parentGrantID: Secret.GrantID | undefined

      const isOwner = ownsRow(row, params.actor)
      if (!isOwner) {
        if (requestedCaps.includes("reveal")) {
          throw new Error('Non-owners cannot delegate the "reveal" capability.')
        }
        const allGrants = await store.listGrants(row.id)
        const activeActorGrants = allGrants.filter(
          (g) =>
            g.revokedAt === undefined &&
            (g.expiresAt === undefined || g.expiresAt > now) &&
            grantMatchesActor(g, params.actor),
        )
        const shareGrant = activeActorGrants
          .filter((g) => g.capabilities.includes("share"))
          .sort((a, b) => (b.expiresAt ?? Number.POSITIVE_INFINITY) - (a.expiresAt ?? Number.POSITIVE_INFINITY))[0]
        if (!shareGrant) {
          throw new Error(`Actor ${params.actor.email} lacks an active "share" grant on ${params.secretID}.`)
        }
        parentGrantID = shareGrant.id
        const maxExpiryByCap = new Map<Secret.Capability, number>()
        const contributingGrants = new Set<Secret.Grant>([shareGrant])
        for (const g of activeActorGrants) {
          const capExpiry = g.expiresAt ?? Number.POSITIVE_INFINITY
          for (const cap of g.capabilities) {
            const prev = maxExpiryByCap.get(cap)
            if (prev === undefined || capExpiry > prev) {
              maxExpiryByCap.set(cap, capExpiry)
            }
            if (requestedCaps.includes(cap)) {
              contributingGrants.add(g)
            }
          }
        }
        for (const cap of requestedCaps) {
          if (!maxExpiryByCap.has(cap)) {
            throw new Error(`Non-owner ${params.actor.email} cannot delegate capability "${cap}" they do not hold.`)
          }
        }
        for (const g of contributingGrants) {
          if (g.granteeAgentID && params.granteeAgentID !== g.granteeAgentID) {
            throw new Error("Cannot widen or drop agent restriction when re-sharing an agent-scoped grant.")
          }
          if (g.granteeTenantID && params.granteeTenantID !== g.granteeTenantID) {
            throw new Error("Cannot widen or drop tenant restriction when re-sharing a tenant-scoped grant.")
          }
        }
        let ceiling = Math.min(
          effectiveExpiresAt ?? Number.POSITIVE_INFINITY,
          shareGrant.expiresAt ?? Number.POSITIVE_INFINITY,
        )
        const shareCeiling = maxExpiryByCap.get("share")
        if (shareCeiling !== undefined) {
          ceiling = Math.min(ceiling, shareCeiling)
        }
        for (const cap of requestedCaps) {
          const capCeiling = maxExpiryByCap.get(cap)
          if (capCeiling !== undefined) {
            ceiling = Math.min(ceiling, capCeiling)
          }
        }
        effectiveExpiresAt = Number.isFinite(ceiling) ? ceiling : undefined
      }

      const grant: Secret.Grant = {
        id: Secret.GrantID.create(),
        secretID: row.id,
        ...(parentGrantID ? { parentGrantID } : null),
        ...(params.granteeEmail ? { granteeEmail: params.granteeEmail.trim().toLowerCase() } : null),
        ...(params.granteeTenantID ? { granteeTenantID: params.granteeTenantID } : null),
        ...(params.granteeAgentID ? { granteeAgentID: params.granteeAgentID } : null),
        capabilities: requestedCaps,
        grantedBy: params.actor.email.toLowerCase(),
        ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : null),
        createdAt: now,
      }
      await store.insertGrant(grant)
      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: row.id,
        version: row.version,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "shared",
        at: now,
      })
      return grant
    },

    async revokeGrant(params) {
      const now = Date.now()
      const existingGrant = store.getGrant
        ? await store.getGrant(params.grantID)
        : (await store.listGrants()).find((g) => g.id === params.grantID)
      if (!existingGrant) throw new Error(`Grant ${params.grantID} not found.`)
      const secretRow = await store.getSecret(existingGrant.secretID)
      if (!secretRow) throw new Error(`Secret ${existingGrant.secretID} not found.`)
      const isOwner = ownsRow(secretRow, params.actor)
      const isSpaceAdmin =
        params.actor.isAdmin === true &&
        secretRow.scope === "space" &&
        secretRow.tenantID !== undefined &&
        secretRow.tenantID === params.actor.tenantID
      if (!isSpaceAdmin && !(await canAccess(secretRow, params.actor, "share", now))) {
        throw new Error(`Actor ${params.actor.email} lacks "share" permission on ${existingGrant.secretID}.`)
      }
      if (!isSpaceAdmin && !isOwner && existingGrant.grantedBy.toLowerCase() !== params.actor.email.toLowerCase()) {
        throw new Error(`Non-owner ${params.actor.email} may only revoke grants they issued.`)
      }
      const revoked = await store.revokeGrant(params.grantID, now)
      if (!revoked) throw new Error(`Grant ${params.grantID} not found.`)

      // Cascade-revoke active child grants along parentGrantID lineage AND any delegated grant
      // whose grantor lost a capability that was delegated via split grants.
      const allSecretGrants = await store.listGrants(revoked.secretID)
      const revokedIDs = new Set<Secret.GrantID>([revoked.id])
      const affectedEmails = new Set<string>()
      if (revoked.granteeEmail) affectedEmails.add(revoked.granteeEmail.toLowerCase())

      const queue: Array<Secret.GrantID> = [revoked.id]
      while (queue.length > 0) {
        const parentID = queue.shift()
        if (!parentID) continue
        const parentGrant = allSecretGrants.find((g) => g.id === parentID)
        const grantorEmail = parentGrant?.granteeEmail?.toLowerCase()
        const remainingGrantorCaps = new Set<Secret.Capability>()
        if (grantorEmail && grantorEmail !== secretRow.ownerEmail.toLowerCase()) {
          for (const g of allSecretGrants) {
            if (revokedIDs.has(g.id) || g.revokedAt !== undefined) continue
            if (g.expiresAt !== undefined && g.expiresAt <= now) continue
            if (g.granteeEmail?.toLowerCase() === grantorEmail) {
              for (const cap of g.capabilities) remainingGrantorCaps.add(cap)
            }
          }
        }
        for (const child of allSecretGrants) {
          if (revokedIDs.has(child.id)) continue
          const isDirectChild = child.parentGrantID === parentID
          const lostDelegatedCap =
            grantorEmail !== undefined &&
            grantorEmail !== secretRow.ownerEmail.toLowerCase() &&
            child.grantedBy.toLowerCase() === grantorEmail &&
            child.capabilities.some((cap) => !remainingGrantorCaps.has(cap))
          if (!isDirectChild && !lostDelegatedCap) continue
          revokedIDs.add(child.id)
          queue.push(child.id)
          if (child.revokedAt !== undefined) continue
          const revokedChild = await store.revokeGrant(child.id, now)
          const childEmail = revokedChild?.granteeEmail ?? child.granteeEmail
          if (childEmail) affectedEmails.add(childEmail.toLowerCase())
        }
      }

      // Only revoke active sandbox sessions for affected grantees who are NOT the secret owner and no longer have "use" access.
      for (const email of affectedEmails) {
        if (email === secretRow.ownerEmail.toLowerCase()) continue
        const stillHasUse = await canAccess(secretRow, { userID: `usr_${email}`, email }, "use", now)
        if (!stillHasUse) {
          await revokeGranteeSessions(email, revoked.secretID, now)
        }
      }

      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: revoked.secretID,
        version: secretRow.version,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "revoked",
        at: now,
      })
      const offboarding = revoked.granteeEmail
        ? (await service.offboardingQueue({ actor: params.actor, revokedEmail: revoked.granteeEmail })).map(
            (e) => e.secret,
          )
        : []
      return { revoked, offboardingSecrets: offboarding }
    },

    async compare(params) {
      const now = Date.now()
      const row = await store.getSecret(params.secretID)
      if (!row) throw new Error(`Secret ${params.secretID} not found.`)
      if (!(await canAccess(row, params.actor, "use", now))) {
        throw new Error(`Actor ${params.actor.email} lacks access to ${params.secretID}.`)
      }
      for (const [key, timestamps] of compareAttempts.entries()) {
        const active = timestamps.filter((ts) => now - ts < COMPARE_WINDOW_MS)
        if (active.length === 0) {
          compareAttempts.delete(key)
        } else if (active.length !== timestamps.length) {
          compareAttempts.set(key, active)
        }
      }
      const rateKey = `${params.actor.email.toLowerCase()}:${params.secretID}`
      const recent = compareAttempts.get(rateKey) ?? []
      if (recent.length >= COMPARE_MAX_ATTEMPTS) {
        throw new Error("Rate limit exceeded for secret compare (max 20 attempts per 60s).")
      }
      if (!compareAttempts.has(rateKey) && compareAttempts.size >= COMPARE_MAX_KEYS) {
        const oldestKey = compareAttempts.keys().next().value
        if (oldestKey !== undefined) compareAttempts.delete(oldestKey)
      }
      recent.push(now)
      compareAttempts.set(rateKey, recent)

      const candidateHash = row.valueHash.startsWith("hmac2:")
        ? await SecretCrypto.computeValueHash(params.candidateValue, row.id, kek, row.kekID)
        : await SecretCrypto.sha256Hex(params.candidateValue)
      const matches = SecretCrypto.constantTimeEqual(row.valueHash, candidateHash)
      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: row.id,
        version: row.version,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "compared",
        at: now,
      })
      return { matches }
    },

    async resolveSandboxBindings(params) {
      const now = Date.now()
      const bindings: Array<Secret.SandboxBinding> = []
      for (const secretID of params.secretIDs) {
        const row = await store.getSecret(secretID)
        if (!row) throw new Error(`Secret ${secretID} not found.`)
        if (!(await canAccess(row, params.actor, "use", now))) {
          throw new Error(`Actor ${params.actor.email} lacks "use" permission on ${secretID}.`)
        }
        const meta = await toMetadata(row)
        const value = await SecretCrypto.unsealSecretValue({
          encryptedDEK: row.encryptedDEK,
          encryptedPayload: row.encryptedPayload,
          ad: adFor(row),
          kek,
          kekID: row.kekID,
        })
        bindings.push({
          secretID: row.id,
          envName: envNameFor(row.name),
          placeholder: SecretCrypto.createPlaceholderToken(),
          allowedHosts: meta.allowedHosts,
          injection: meta.injection,
          value,
        })
        await store.insertReceipt({
          id: Secret.ReceiptID.create(),
          secretID: row.id,
          version: row.version,
          actorEmail: params.actor.email.toLowerCase(),
          ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
          targetHost: meta.allowedHosts[0],
          action: "used_proxy",
          at: now,
        })
      }
      return bindings
    },

    async revokeAccess(params) {
      const now = Date.now()
      const row = await store.getSecret(params.secretID)
      if (!row) throw new Error(`Secret ${params.secretID} not found.`)
      if (!(await canAccess(row, params.actor, "share", now))) {
        throw new Error(`Actor ${params.actor.email} lacks "share" permission on ${params.secretID}.`)
      }
      const email = params.granteeEmail.trim().toLowerCase()
      const live = (await store.listGrants(row.id)).filter(
        (grant) =>
          grant.granteeEmail?.toLowerCase() === email &&
          grant.revokedAt === undefined &&
          (grant.expiresAt === undefined || grant.expiresAt > now),
      )
      if (live.length === 0) throw new Error(`${email} has no live grant on ${params.secretID}.`)
      for (const grant of live) await service.revokeGrant({ actor: params.actor, grantID: grant.id })
      return { revoked: live.map((grant) => grant.id) }
    },

    async reveal(params) {
      const now = Date.now()
      const ownerEmail = params.ownerEmail.trim().toLowerCase()
      if (!ownerEmail) throw new Error("Say whose secrets to reveal.")
      if (params.names.length === 0) throw new Error("Name at least one secret to reveal.")
      if (new Set(params.names.map(envNameFor)).size !== params.names.length) {
        throw new Error("Two of these names would use the same environment variable.")
      }
      const granted: Array<StoredSecretRow> = []
      for (const row of await store.listSecrets()) {
        if (row.ownerEmail.toLowerCase() !== ownerEmail) continue
        if (await hasRevealGrant(row, params.actor, now)) granted.push(row)
      }
      const rows = params.names.map((name) => {
        const matches = granted.filter((row) => row.name === name)
        const row = matches[0]
        // The same answer for a secret that doesn't exist and one that isn't shared, so names can't be probed.
        if (!row)
          throw new Error(`No "reveal" grant for "${name}" from ${ownerEmail} is made out to ${params.actor.email}.`)
        if (matches.length > 1) throw new Error(`More than one secret named "${name}" is shared with this account.`)
        return row
      })
      const revealed: Array<{ secretID: Secret.ID; envName: string; value: string }> = []
      for (const row of rows) {
        // The record comes first: a value never leaves without one.
        await store.insertReceipt({
          id: Secret.ReceiptID.create(),
          secretID: row.id,
          version: row.version,
          actorEmail: params.actor.email.toLowerCase(),
          action: "revealed",
          at: now,
        })
        const value = await SecretCrypto.unsealSecretValue({
          encryptedDEK: row.encryptedDEK,
          encryptedPayload: row.encryptedPayload,
          ad: adFor(row),
          kek,
          kekID: row.kekID,
        })
        revealed.push({ secretID: row.id, envName: envNameFor(row.name), value })
      }
      return revealed
    },

    async pushCloudflareSecrets(params) {
      const now = Date.now()
      const accountID = params.accountID.trim()
      const workerName = params.workerName.trim()
      if (!/^[a-f0-9]{32}$/iu.test(accountID)) {
        throw new Error(`Invalid Cloudflare account ID "${accountID}". Expected a 32-character hex ID.`)
      }
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(workerName)) {
        throw new Error(`Invalid Cloudflare Worker name "${workerName}".`)
      }
      if (params.allowedWorkerPrefixes && params.allowedWorkerPrefixes.length > 0) {
        if (!params.allowedWorkerPrefixes.some((prefix) => workerName.startsWith(prefix))) {
          throw new Error(
            `Worker "${workerName}" is not permitted by allowedWorkerPrefixes (${params.allowedWorkerPrefixes.join(", ")}).`,
          )
        }
      }
      if (params.secrets.length === 0) {
        throw new Error("Specify at least one secret to push to Cloudflare.")
      }

      const accessible = await listAccessibleRows(params.actor, "use", now)
      const resolveOwned = (ref: string): StoredSecretRow => {
        const clean = ref.trim()
        const row = /^sec_[a-z0-9]+$/u.test(clean)
          ? accessible.find((r) => r.id === clean)
          : accessible.find((r) => r.name.toLowerCase() === clean.toLowerCase())
        if (!row) {
          throw new Error(`Secret "${clean}" not found in vault.`)
        }
        if (!ownsRow(row, params.actor) && !params.actor.isAdmin) {
          throw new Error(`Actor ${params.actor.email} must own secret "${row.name}" to push it to Cloudflare.`)
        }
        return row
      }

      const cfTokenRef = params.cfTokenSecret?.trim() || "CLOUDFLARE_API_TOKEN"
      const cfTokenRow = resolveOwned(cfTokenRef)
      const cfToken = await SecretCrypto.unsealSecretValue({
        encryptedDEK: cfTokenRow.encryptedDEK,
        encryptedPayload: cfTokenRow.encryptedPayload,
        ad: adFor(cfTokenRow),
        kek,
        kekID: cfTokenRow.kekID,
      })

      const resolvedItems: Array<{
        readonly row: StoredSecretRow
        readonly bindingName: string
        readonly value: string
      }> = []
      for (const spec of params.secrets) {
        const row = resolveOwned(spec.secret)
        const bindingName = (spec.bindingName?.trim() || envNameFor(row.name)).trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(bindingName)) {
          throw new Error(`Invalid Cloudflare Worker binding name "${bindingName}".`)
        }
        const value = await SecretCrypto.unsealSecretValue({
          encryptedDEK: row.encryptedDEK,
          encryptedPayload: row.encryptedPayload,
          ad: adFor(row),
          kek,
          kekID: row.kekID,
        })
        resolvedItems.push({ row, bindingName, value })
      }

      const scrubNeedles = [cfToken, ...resolvedItems.map((i) => i.value)]
      const fetchFn = params.fetchImpl ?? fetch
      const pushed: Array<{ readonly secretID: Secret.ID; readonly secretName: string; readonly bindingName: string }> =
        []

      for (const item of resolvedItems) {
        const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountID}/workers/scripts/${workerName}/secrets`
        const res = await fetchFn(endpoint, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${cfToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: item.bindingName,
            text: item.value,
            type: "secret_text",
          }),
        })
        if (!res.ok) {
          const rawErr = await res.text().catch(() => "")
          const safeErr = SecretCrypto.scrubSecrets(rawErr, scrubNeedles).slice(0, 300)
          throw new Error(
            `Cloudflare rejected secret "${item.bindingName}" on worker "${workerName}" (HTTP ${res.status}): ${safeErr}`,
          )
        }
        await store.insertReceipt({
          id: Secret.ReceiptID.create(),
          secretID: item.row.id,
          version: item.row.version,
          actorEmail: params.actor.email.toLowerCase(),
          ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
          targetHost: "api.cloudflare.com",
          action: "pushed_cloudflare",
          at: Date.now(),
        })
        pushed.push({
          secretID: item.row.id,
          secretName: item.row.name,
          bindingName: item.bindingName,
        })
      }

      return { workerName, accountID, pushed }
    },

    async rotate(params) {
      const now = Date.now()
      const row = await store.getSecret(params.secretID)
      if (!row) throw new Error(`Secret ${params.secretID} not found.`)
      if (!(await canAccess(row, params.actor, "rotate", now))) {
        throw new Error(`Actor ${params.actor.email} lacks "rotate" permission on ${params.secretID}.`)
      }
      if (params.newValue !== undefined && !params.newValue) {
        throw new Error("Rotated secret value cannot be empty.")
      }
      const meta = await toMetadata(row)

      if (meta.rotation.strategy === "manual_guided" && !params.newValue) {
        return {
          status: "guided_required",
          metadata: meta,
          managementURL: meta.rotation.managementURL,
        }
      }

      const nextVersion = row.version + 1
      const generated =
        params.newValue !== undefined
          ? { value: params.newValue, publicKey: row.publicKey, algorithm: "supplied" }
          : await SecretCrypto.generatePostQuantumSecret(
              params.algorithm ?? (row.kind === "asymmetric_key" ? "ml-dsa-65" : "csprng-256-base64url"),
            )

      const updatedRotation = validateRotationOrThrow(
        {
          ...meta.rotation,
          lastRotatedAt: now,
          nextRotationAt: undefined,
        },
        now,
      )
      const ad = { scope: row.scope, tenantID: row.tenantID ?? "personal", secretID: row.id, version: nextVersion }
      const sealed = await SecretCrypto.sealSecret({
        value: generated.value,
        metadata: {
          allowedHosts: meta.allowedHosts,
          injection: meta.injection,
          rotation: updatedRotation,
          ...(meta.notes ? { notes: meta.notes } : null),
        },
        ad,
        kek,
      })
      const nextRow: StoredSecretRow = {
        ...row,
        version: nextVersion,
        encryptedDEK: sealed.encryptedDEK,
        encryptedPayload: sealed.encryptedPayload,
        encryptedMetadata: sealed.encryptedMetadata,
        kekID: sealed.kekID,
        ...(generated.publicKey ? { publicKey: generated.publicKey } : null),
        valueHash: await SecretCrypto.computeValueHash(generated.value, row.id, kek, sealed.kekID),
        nextRotationAt: updatedRotation.nextRotationAt,
        updatedAt: now,
      }
      await store.updateSecret(nextRow)

      // Read-back verification after rotation.
      const readBack = await store.getSecret(row.id)
      if (!readBack || readBack.version !== nextVersion) {
        throw new Error("Rotation verification failed: secret not found or version mismatch on read-back.")
      }
      const verifiedValue = await SecretCrypto.unsealSecretValue({
        encryptedDEK: readBack.encryptedDEK,
        encryptedPayload: readBack.encryptedPayload,
        ad,
        kek,
        kekID: readBack.kekID,
      })
      if (!SecretCrypto.constantTimeEqual(verifiedValue, generated.value)) {
        throw new Error("Rotation verification failed: decrypted value mismatch.")
      }

      await store.insertReceipt({
        id: Secret.ReceiptID.create(),
        secretID: row.id,
        version: nextVersion,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.agentID ? { actorAgentID: params.actor.agentID } : null),
        action: "rotated",
        at: now,
      })
      return {
        status: "rotated",
        metadata: await toMetadata(readBack),
        managementURL: updatedRotation.managementURL,
        algorithm: generated.algorithm,
      }
    },

    async audit(params) {
      const now = params.now ?? Date.now()
      const rows = await listAccessibleRows(params.actor, "use", now)
      const metas = await Promise.all(rows.map((r) => toMetadata(r)))
      const secretMetas = metas.filter((m) => !Secret.isConfigKind(m.kind))
      const overdueRotations = secretMetas.flatMap((m) =>
        m.rotation.nextRotationAt !== undefined && m.rotation.nextRotationAt <= now
          ? [
              {
                id: m.id,
                name: m.name,
                managementURL: m.rotation.managementURL,
                nextRotationAt: m.rotation.nextRotationAt,
              },
            ]
          : [],
      )
      const seen = new Map<string, number>()
      for (const m of metas) seen.set(m.name.toLowerCase(), (seen.get(m.name.toLowerCase()) ?? 0) + 1)
      const duplicateNames = Array.from(seen.entries())
        .filter(([, count]) => count > 1)
        .map(([name]) => name)
      const dynamicCredentials = secretMetas.filter(
        (m) => m.kind === "oauth_connection" || m.rotation.strategy !== "manual_guided",
      ).length
      return {
        total: metas.length,
        overdueRotations,
        duplicateNames,
        staticCredentials: secretMetas.length - dynamicCredentials,
        dynamicCredentials,
      }
    },

    async offboardingQueue(params) {
      const now = Date.now()
      const receipts = await store.listReceipts({ actorEmail: params.revokedEmail.toLowerCase() })
      const latestBySecret = new Map<Secret.ID, Secret.Receipt>()
      for (const r of receipts) {
        const prev = latestBySecret.get(r.secretID)
        if (!prev || r.at > prev.at) latestBySecret.set(r.secretID, r)
      }
      const out: Array<{
        readonly secret: Secret.Metadata
        readonly lastUsedAt: number
        readonly action: Secret.ReceiptAction
      }> = []
      for (const [secretID, receipt] of latestBySecret.entries()) {
        const row = await store.getSecret(secretID)
        if (!row) continue
        if (row.kind === "oauth_connection" || Secret.isConfigKind(row.kind)) continue
        const allowed =
          (await canAccess(row, params.actor, "share", now)) || (await canAccess(row, params.actor, "rotate", now))
        if (!allowed) continue
        out.push({ secret: await toMetadata(row), lastUsedAt: receipt.at, action: receipt.action })
      }
      return out.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    },

    async createIntake(params) {
      const now = Date.now()
      normalizeHostsOrThrow(params.spec.allowedHosts)
      validateRotationOrThrow(params.spec.rotation, now)
      const token = SecretCrypto.createPlaceholderToken().replace("terces_sec_", "terces_intake_")
      const tokenHash = await SecretCrypto.sha256Hex(token)
      const intakeID = Secret.IntakeID.create()
      const expiresAt = now + INTAKE_TTL_MS
      await store.insertIntake({
        id: intakeID,
        tokenHash,
        scope: params.scope,
        ownerUserID: params.actor.userID,
        ownerEmail: params.actor.email.toLowerCase(),
        ...(params.scope === "space" && params.actor.tenantID ? { tenantID: params.actor.tenantID } : null),
        spec: params.spec,
        expiresAt,
        createdAt: now,
      })
      return { intakeID, token, expiresAt }
    },

    async getIntake(token) {
      const tokenHash = await SecretCrypto.sha256Hex(token)
      const row = await store.getIntakeByHash(tokenHash)
      if (!row || row.completedAt !== undefined || row.expiresAt <= Date.now()) return undefined
      return row
    },

    async completeIntake(params) {
      if (!params.generateAlgorithm && !params.value) {
        throw new Error("Provide either a secret value or generateAlgorithm to complete intake.")
      }
      const now = Date.now()
      const row = await service.getIntake(params.token)
      if (!row) throw new Error("Intake session is invalid, expired, or already completed.")
      let claimed = false
      if (store.claimIntake) {
        claimed = await store.claimIntake(row.id, now)
        if (!claimed) throw new Error("Intake session is invalid, expired, or already completed.")
      }
      const actor: SecretActor = {
        userID: row.ownerUserID,
        email: row.ownerEmail,
        ...(row.tenantID ? { tenantID: row.tenantID } : null),
      }
      let created: { readonly metadata: Secret.Metadata; readonly verified: true }
      try {
        created = params.generateAlgorithm
          ? await service.generate({
              actor,
              scope: row.scope,
              name: row.spec.name,
              kind: row.spec.kind,
              algorithm: params.generateAlgorithm,
              allowedHosts: row.spec.allowedHosts,
              injection: row.spec.injection,
              rotation: row.spec.rotation,
              notes: row.spec.notes,
              shareWithEmails: row.spec.shareWithEmails,
            })
          : await service.create({
              actor,
              scope: row.scope,
              name: row.spec.name,
              kind: row.spec.kind,
              value: params.value ?? "",
              allowedHosts: row.spec.allowedHosts,
              injection: row.spec.injection,
              rotation: row.spec.rotation,
              notes: row.spec.notes,
              shareWithEmails: row.spec.shareWithEmails,
            })
      } catch (err) {
        if (claimed && store.unclaimIntake) {
          await store.unclaimIntake(row.id, now).catch(() => undefined)
        }
        throw err
      }
      await store.completeIntake(row.id, created.metadata.id, Date.now())
      return { metadata: created.metadata, verified: true }
    },

    async createSandboxSession(params) {
      if (params.secretIDs.length === 0) throw new Error("At least one secretID is required for a sandbox session.")
      const now = Date.now()
      const rawTtl = params.ttlSeconds ?? 3600
      if (!Number.isFinite(rawTtl)) {
        throw new Error("Sandbox session ttlSeconds must be a finite number.")
      }
      const ttlMs = Math.max(60, Math.min(rawTtl, 4 * 3600)) * 1000
      const resolved = await service.resolveSandboxBindings({
        actor: params.actor,
        secretIDs: params.secretIDs,
      })
      const token = SecretCrypto.createSessionToken()
      const tokenHash = await SecretCrypto.sha256Hex(token)
      const id = Secret.SessionID.create()
      const row: StoredSessionRow = {
        id,
        tokenHash,
        actorUserID: params.actor.userID,
        actorEmail: params.actor.email.toLowerCase(),
        ...(params.actor.tenantID ? { tenantID: params.actor.tenantID } : null),
        secretIDs: [...params.secretIDs],
        ...(params.label ? { label: params.label } : null),
        expiresAt: now + ttlMs,
        createdAt: now,
      }
      if (store.insertSession) await store.insertSession(row)
      else fallbackSessions.set(tokenHash, row)

      const session: Secret.SandboxSession = {
        id: row.id,
        actorEmail: row.actorEmail,
        actorUserID: row.actorUserID,
        ...(row.tenantID ? { tenantID: row.tenantID } : null),
        secretIDs: [...row.secretIDs],
        ...(row.label ? { label: row.label } : null),
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
      }
      return {
        session,
        token,
        bindings: resolved.map(({ value: _ignored, ...safe }) => safe),
      }
    },

    async resolveSandboxSession(token, requestedSecretID) {
      const tokenHash = await SecretCrypto.sha256Hex(token)
      const row = store.getSessionByHash ? await store.getSessionByHash(tokenHash) : fallbackSessions.get(tokenHash)
      if (!row || row.revokedAt !== undefined || row.expiresAt <= Date.now()) return undefined
      if (requestedSecretID !== undefined && !row.secretIDs.includes(requestedSecretID)) return undefined
      const actor: SecretActor = {
        userID: row.actorUserID,
        email: row.actorEmail,
        ...(row.tenantID ? { tenantID: row.tenantID } : null),
        agentID: row.id,
      }
      const targetSecretIDs = requestedSecretID !== undefined ? [requestedSecretID] : row.secretIDs
      const bindings = await service.resolveSandboxBindings({
        actor,
        secretIDs: targetSecretIDs,
      })
      const session: Secret.SandboxSession = {
        id: row.id,
        actorEmail: row.actorEmail,
        actorUserID: row.actorUserID,
        ...(row.tenantID ? { tenantID: row.tenantID } : null),
        secretIDs: [...row.secretIDs],
        ...(row.label ? { label: row.label } : null),
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
      }
      return { session, bindings }
    },

    async revokeSandboxSession(params) {
      const now = Date.now()
      let existing: StoredSessionRow | undefined
      if (store.getSession) {
        existing = await store.getSession(params.sessionID)
      } else if (store.listSessions) {
        const list = await store.listSessions()
        existing = list.find((s) => s.id === params.sessionID)
      } else {
        for (const row of fallbackSessions.values()) {
          if (row.id === params.sessionID) {
            existing = row
            break
          }
        }
      }
      if (!existing) throw new Error(`Sandbox session ${params.sessionID} not found.`)

      const actorEmail = params.actor.email.toLowerCase()
      let authorized = existing.actorEmail.toLowerCase() === actorEmail || params.actor.isAdmin === true
      if (!authorized) {
        for (const secretID of existing.secretIDs) {
          const secretRow = await store.getSecret(secretID)
          if (secretRow && ownsRow(secretRow, params.actor)) {
            authorized = true
            break
          }
        }
      }
      if (!authorized) {
        throw new Error(`Actor ${params.actor.email} is not authorized to revoke sandbox session ${params.sessionID}.`)
      }

      const updated = store.revokeSession
        ? await store.revokeSession(params.sessionID, now)
        : (() => {
            const next: StoredSessionRow = { ...existing, revokedAt: now }
            fallbackSessions.set(existing.tokenHash, next)
            return next
          })()
      if (!updated) throw new Error(`Sandbox session ${params.sessionID} not found.`)
      return {
        id: updated.id,
        actorEmail: updated.actorEmail,
        actorUserID: updated.actorUserID,
        ...(updated.tenantID ? { tenantID: updated.tenantID } : null),
        secretIDs: [...updated.secretIDs],
        ...(updated.label ? { label: updated.label } : null),
        expiresAt: updated.expiresAt,
        ...(updated.revokedAt ? { revokedAt: updated.revokedAt } : null),
        createdAt: updated.createdAt,
      }
    },

    async listSandboxSessions(params) {
      const rows = store.listSessions
        ? await store.listSessions(params.actor.email)
        : Array.from(fallbackSessions.values()).filter(
            (s) => s.actorEmail.toLowerCase() === params.actor.email.toLowerCase(),
          )
      return rows.map((row) => ({
        id: row.id,
        actorEmail: row.actorEmail,
        actorUserID: row.actorUserID,
        ...(row.tenantID ? { tenantID: row.tenantID } : null),
        secretIDs: [...row.secretIDs],
        ...(row.label ? { label: row.label } : null),
        expiresAt: row.expiresAt,
        ...(row.revokedAt ? { revokedAt: row.revokedAt } : null),
        createdAt: row.createdAt,
      }))
    },
  }

  return service
}
