import { Artifacts } from "@bwf/core/changes/artifacts"
import { readEntry } from "@bwf/core/changes/entry"
import type { Entry, Shown } from "@bwf/core/changes/entry"
import { Option, Schema } from "effect"
import { evaluateAdmission, parseChatRefKey, parseProofRefKey, verifyReceiptSignature } from "./admission.js"
import { evaluateBayesianCulprit, nextAimdWindow } from "./aimd-bisect.js"
import type { BisectObservation } from "./aimd-bisect.js"
import { scrubChatBundle, sha256Hex } from "./chat-provenance.js"
import type { ChatBundleInput } from "./chat-provenance.js"
import { syncGitHubRef } from "./github-mirror.js"
import { planMergeCascade } from "./merge-cascade.js"
import type { MergePlanRequest } from "./merge-cascade.js"
import {
  decodeCheckReceipts,
  decodeMergedParts,
  decodeParts,
  decodeProofArtifacts,
  decodeScrubbedChatBundle,
  decodeUndone,
} from "./schemas.js"
import type {
  ArtifactsEventPayload,
  ArtifactsNamespace,
  ArtifactsRepo,
  FetchFn,
  ForkRequest,
  Landing,
  LandRequest,
  MirrorJob,
  Part,
  PromoteRequest,
  QuarantineRequest,
  SqlRow,
  SqlStorageLike,
  BraidGateCoreEnv,
} from "./types.js"

const ReceiptSummary = Schema.Struct({
  exitCode: Schema.Number,
  treeSha: Schema.String,
})
const decodeReceiptSummaries = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ReceiptSummary)))
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

export type LandingLookup = {
  readonly landing: Landing | null
  readonly parts: Part[] | null
}

const SHADOW_MAIN_REF = "refs/heads/shadow-main"
const MAIN_REF = "refs/heads/main"
const HEX_SHA_RE = /^[0-9a-f]{40}$/
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const MAX_ERROR_CHARS = 512
const MAX_PARTS = 400
const MAX_REASON = 4_000
const MAX_MERGED_LANDINGS = 20
const MAX_SAID = 2_000

function truncateError(text: string): string {
  if (text.length <= MAX_ERROR_CHARS) return text
  return `${text.slice(0, MAX_ERROR_CHARS - 3)}...`
}

export type PushSocketLike = {
  send(message: string): void
}

export type ScheduleAlarmFn = (delayMs: number) => Promise<void>

/** All but the Durable Object's own binding, which only the Worker needs. */
export type CoreEnv = BraidGateCoreEnv

export type ReleaseNotifyPayload = {
  readonly channel?: string
  readonly version?: string
  readonly build_number?: string
  readonly sha?: string
  readonly url?: string
}

export class BraidGateCore {
  readonly sql: SqlStorageLike
  readonly env: BraidGateCoreEnv
  readonly getSockets: () => PushSocketLike[]
  private readonly getReleaseSockets: () => PushSocketLike[]
  private readonly scheduleAlarm?: ScheduleAlarmFn
  private drainInFlight: ReturnType<BraidGateCore["drainMirrorJobsOnce"]> | null = null

  constructor(
    sql: SqlStorageLike,
    env: BraidGateCoreEnv,
    getSockets: () => PushSocketLike[],
    scheduleAlarm?: ScheduleAlarmFn,
    getReleaseSockets: () => PushSocketLike[] = () => [],
  ) {
    this.sql = sql
    this.env = env
    this.getSockets = getSockets
    this.getReleaseSockets = getReleaseSockets
    this.scheduleAlarm = scheduleAlarm
    this.initSchema()
  }

  notifyRelease(body: ReleaseNotifyPayload) {
    const payload = JSON.stringify({
      type: "release.published",
      ...body,
      ts: new Date().toISOString(),
    })
    let delivered = 0
    for (const ws of this.getReleaseSockets()) {
      try {
        ws.send(payload)
        delivered += 1
      } catch {
        // Ignore dead/closed sockets.
      }
    }
    return { ok: true as const, delivered }
  }

  private async requestAlarm(delayMs: number) {
    if (!this.scheduleAlarm) return
    await this.scheduleAlarm(delayMs)
  }

  private initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS refs (
        ref_name TEXT PRIMARY KEY,
        sha TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bundles (
        id TEXT PRIMARY KEY,
        commit_sha TEXT NOT NULL,
        parent_sha TEXT NOT NULL,
        tree_sha TEXT NOT NULL,
        base_test_suite_sha TEXT NOT NULL,
        domain TEXT NOT NULL,
        state TEXT NOT NULL,
        intent TEXT NOT NULL,
        author TEXT NOT NULL,
        agent TEXT NOT NULL,
        chat_ref TEXT,
        proofs_json TEXT NOT NULL,
        receipts_json TEXT NOT NULL,
        receipt_diverged INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        merges_json TEXT,
        undone_json TEXT
      );
      CREATE TABLE IF NOT EXISTS commit_entries (
        commit_sha TEXT PRIMARY KEY,
        entry_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commit_parts (
        commit_sha TEXT PRIMARY KEY,
        parts_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mirror_jobs (
        id TEXT PRIMARY KEY,
        ref_name TEXT NOT NULL,
        sha TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS train_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bundles_commit ON bundles (commit_sha);
      CREATE INDEX IF NOT EXISTS bundles_created ON bundles (created_at DESC);
      CREATE INDEX IF NOT EXISTS bundles_state_created ON bundles (state, created_at ASC);
      CREATE INDEX IF NOT EXISTS mirror_jobs_created ON mirror_jobs (created_at DESC);
    `)
  }

  private runTx<T>(fn: () => T): T {
    return this.sql.transactionSync ? this.sql.transactionSync(fn) : fn()
  }

  getAimdWindow(): number {
    const rows = this.sql.exec("SELECT value FROM train_meta WHERE key = 'aimd_window'").toArray()
    const raw = rows[0]?.value
    const parsed = raw === null || raw === undefined ? Number.NaN : Number(raw)
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 4
  }

  private setAimdWindow(next: number) {
    this.sql.exec(
      "INSERT INTO train_meta (key, value) VALUES ('aimd_window', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(next),
    )
  }

  getRef(refName: string): string | undefined {
    const rows = this.sql.exec("SELECT sha FROM refs WHERE ref_name = ?", refName).toArray()
    const sha = rows[0]?.sha
    return sha === null || sha === undefined ? undefined : String(sha)
  }

  private setRefCas(refName: string, nextSha: string, expectedSha?: string) {
    const current = this.getRef(refName)
    if (expectedSha !== undefined && current !== expectedSha) {
      return { ok: false as const, current }
    }
    const now = new Date().toISOString()
    this.sql.exec(
      "INSERT INTO refs (ref_name, sha, updated_at) VALUES (?, ?, ?) ON CONFLICT(ref_name) DO UPDATE SET sha = excluded.sha, updated_at = excluded.updated_at",
      refName,
      nextSha,
      now,
    )
    return { ok: true as const, previous: current }
  }

  isGitHubMirrorEnabled(): boolean {
    return Boolean(this.env.GITHUB_TOKEN_SERVICE)
  }

  private enqueueMirror(refName: string, sha: string) {
    if (!this.isGitHubMirrorEnabled()) return null
    const now = new Date().toISOString()
    const id = `mir_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    this.sql.exec(
      "INSERT INTO mirror_jobs (id, ref_name, sha, status, attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, NULL, ?, ?)",
      id,
      refName,
      sha,
      now,
      now,
    )
    return id
  }

  private broadcastMainAdvance(refName: string, sha: string, previousSha?: string) {
    const payload = JSON.stringify({
      type: "main_advanced",
      ref: refName,
      sha,
      previousSha: previousSha ?? null,
      ts: new Date().toISOString(),
    })
    const sockets = this.getSockets()
    let delivered = 0
    for (const ws of sockets) {
      try {
        ws.send(payload)
        delivered += 1
      } catch {
        // Ignore dead/closed sockets so one broken client never aborts promotion.
      }
    }
    return delivered
  }

  listRefs() {
    return this.sql.exec("SELECT ref_name, sha, updated_at FROM refs ORDER BY ref_name ASC LIMIT 1000").toArray()
  }

  listBundles(limit = 50) {
    const clamped = Math.min(Math.max(Math.trunc(limit), 1), 200)
    return this.sql
      .exec("SELECT * FROM bundles ORDER BY created_at DESC LIMIT ?", clamped)
      .toArray()
      .map((row) => ({
        id: String(row.id),
        commitSha: String(row.commit_sha),
        parentSha: String(row.parent_sha),
        treeSha: String(row.tree_sha),
        baseTestSuiteSha: String(row.base_test_suite_sha),
        domain: String(row.domain),
        state: String(row.state),
        intent: String(row.intent),
        author: String(row.author),
        agent: String(row.agent),
        chatRef: row.chat_ref ? String(row.chat_ref) : null,
        receiptDiverged: Number(row.receipt_diverged) === 1,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }))
  }

  async status() {
    const refs = this.listRefs()
    const counts = this.sql.exec("SELECT state, COUNT(*) AS count FROM bundles GROUP BY state").toArray()
    const mirrorCounts = this.sql.exec("SELECT status, COUNT(*) AS count FROM mirror_jobs GROUP BY status").toArray()
    return {
      refs,
      bundles: counts,
      mirrorJobs: mirrorCounts,
      aimdWindow: this.getAimdWindow(),
      pushSubscribers: this.getSockets().length,
    }
  }

  async getCanonicalRepoInfo() {
    const artifacts = this.env.ARTIFACTS
    if (!artifacts) {
      return { status: 503 as const, body: { error: "ARTIFACTS binding is not configured" } }
    }
    const canonicalName = this.env.CANONICAL_REPO ?? "bwf"
    const repo = await this.getOrCreateCanonicalRepo(artifacts, canonicalName)
    try {
      const info = await Artifacts.withRetry(() => repo.info())
      return {
        status: 200 as const,
        body: {
          repo: canonicalName,
          remote: info.remote,
          defaultBranch: info.defaultBranch ?? "main",
        },
      }
    } finally {
      Artifacts.disposeHandle(repo)
    }
  }

  async mintCanonicalRepoToken(req: { readonly scope?: "read" | "write"; readonly ttlSeconds?: number }) {
    const artifacts = this.env.ARTIFACTS
    if (!artifacts) {
      return { status: 503 as const, body: { error: "ARTIFACTS binding is not configured" } }
    }
    const scope = req.scope === "write" ? "write" : "read"
    const ttl = clampTtlSeconds(req.ttlSeconds)
    const canonicalName = this.env.CANONICAL_REPO ?? "bwf"
    const repo = await this.getOrCreateCanonicalRepo(artifacts, canonicalName)
    try {
      const info = await Artifacts.withRetry(() => repo.info())
      const token = await Artifacts.withRetry(() => repo.createToken(scope, ttl))
      return {
        status: 201 as const,
        body: {
          repo: canonicalName,
          remote: info.remote,
          defaultBranch: info.defaultBranch ?? "main",
          scope,
          token: token.plaintext,
          expiresAt: token.expiresAt ?? null,
        },
      }
    } finally {
      Artifacts.disposeHandle(repo)
    }
  }

  async createTaskFork(req: ForkRequest) {
    const artifacts = this.env.ARTIFACTS
    if (!artifacts) {
      return { status: 503 as const, body: { error: "ARTIFACTS binding is not configured" } }
    }
    const cleanId = req.taskId
      .trim()
      .toLowerCase()
      .replaceAll(/[^a-z0-9-]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
    if (!cleanId) return { status: 400 as const, body: { error: "Invalid taskId" } }

    const canonicalName = this.env.CANONICAL_REPO ?? "bwf"
    const forkName = `task-${cleanId}`
    const ttl = clampTtlSeconds(req.ttlSeconds)
    const baseline = await this.getOrCreateCanonicalRepo(artifacts, canonicalName)
    Artifacts.disposeHandle(baseline)
    const ensured = await Artifacts.ensureFork(
      artifacts,
      canonicalName,
      forkName,
      `Isolated Braid agent fork for ${cleanId}`,
    )
    const forkedRepo = await Artifacts.withRetry(() => artifacts.get(forkName))
    try {
      const token = await Artifacts.withRetry(() => forkedRepo.createToken("write", ttl))
      return {
        status: 201 as const,
        body: {
          forkName: ensured.forkName,
          remote: ensured.remote,
          token: token.plaintext,
          expiresAt: token.expiresAt ?? null,
          canonicalRepo: canonicalName,
        },
      }
    } finally {
      Artifacts.disposeHandle(forkedRepo)
    }
  }

  async deleteTaskFork(forkName: string) {
    if (!this.env.ARTIFACTS) {
      return { status: 503, body: { error: "ARTIFACTS binding is not configured" } }
    }
    const clean = forkName.trim().toLowerCase()
    if (!clean.startsWith("task-") || !/^task-[a-z0-9-]+$/u.test(clean)) {
      return { status: 400, body: { error: "Only ephemeral task-* forks may be deleted" } }
    }
    const deleted = await Artifacts.deleteFork(this.env.ARTIFACTS, clean)
    return { status: 200, body: { forkName: clean, deleted } }
  }

  /**
   * Handles Cloudflare Artifacts Event Subscription messages (`cf.artifacts.repo.pushed`, etc.).
   * On `refs/heads/main` pushes, updates local ref tracking and broadcasts to all WebSocket subscribers.
   */
  handleArtifactsEvent(event: ArtifactsEventPayload) {
    if (event.type === "cf.artifacts.repo.pushed") {
      const ref = event.payload?.ref
      const after = event.payload?.after
      const before = event.payload?.before
      if (ref === MAIN_REF && after && /^[0-9a-f]{40}$/iu.test(after)) {
        const previous = this.getRef(MAIN_REF)
        if (previous !== after) {
          const now = new Date().toISOString()
          this.sql.exec(
            "INSERT INTO refs (ref_name, sha, updated_at) VALUES (?, ?, ?) ON CONFLICT(ref_name) DO UPDATE SET sha = excluded.sha, updated_at = excluded.updated_at",
            MAIN_REF,
            after,
            now,
          )
          const delivered = this.broadcastMainAdvance(MAIN_REF, after, before ?? previous ?? undefined)
          return { status: 200, body: { handled: true, type: event.type, ref, sha: after, delivered } }
        }
        return { status: 200, body: { handled: true, type: event.type, ref, sha: after, duplicate: true } }
      }
    }
    return { status: 200, body: { handled: false, type: event.type } }
  }

  private async getOrCreateCanonicalRepo(ns: ArtifactsNamespace, name: string): Promise<ArtifactsRepo> {
    try {
      return await Artifacts.withRetry(() => ns.get(name))
    } catch (error) {
      if (!Option.exists(Artifacts.decodeArtifactsError(error), (e) => e.code === "NOT_FOUND")) throw error
    }
    try {
      await Artifacts.withRetry(() => ns.create(name, { description: "Canonical Braid + BWF repository" }))
    } catch (error) {
      if (!Option.exists(Artifacts.decodeArtifactsError(error), (e) => e.code === "ALREADY_EXISTS")) throw error
    }
    return await Artifacts.withRetry(() => ns.get(name))
  }

  async landBundle(req: LandRequest) {
    if (!SAFE_ID_RE.test(req.id) || !SAFE_ID_RE.test(req.domain)) {
      return { status: 400, body: { error: "Invalid bundle id or domain" } }
    }
    if (
      !HEX_SHA_RE.test(req.commitSha) ||
      !HEX_SHA_RE.test(req.parentSha) ||
      !HEX_SHA_RE.test(req.treeSha) ||
      !HEX_SHA_RE.test(req.baseTestSuiteSha)
    ) {
      return { status: 400, body: { error: "Invalid SHA format in bundle request" } }
    }

    const proofOrigin = this.env.BRAID_PROOF_ORIGIN
    const admission = await evaluateAdmission({
      request: req,
      harnessPubkeys: this.env.BRAID_HARNESS_PUBKEYS,
      proofOrigin,
      proofBucket: this.env.PROOF_BUCKET,
      contextBucket: this.env.CONTEXT_BUCKET,
    })
    if (!admission.ok) {
      return { status: 422, body: admission }
    }

    const entry = readEntry(req.entry ?? "", (media) =>
      parseProofRefKey(media, proofOrigin) ? undefined : "invalid proof url",
    )
    const txResult = this.runTx(() => {
      const existing = this.sql.exec("SELECT id, state FROM bundles WHERE id = ?", req.id).toArray()[0]
      if (existing) {
        return {
          ok: false as const,
          status: 409 as const,
          body: {
            error: "bundle_already_exists",
            bundleId: req.id,
            state: String(existing.state),
          },
        }
      }

      const cas = this.setRefCas(SHADOW_MAIN_REF, req.commitSha, req.expectedShadowMainSha)
      if (!cas.ok) {
        return {
          ok: false as const,
          status: 409 as const,
          body: {
            error: "shadow_main_cas_conflict",
            expected: req.expectedShadowMainSha,
            current: cas.current,
          },
        }
      }

      const now = new Date().toISOString()
      this.sql.exec(
        `INSERT INTO bundles (
          id, commit_sha, parent_sha, tree_sha, base_test_suite_sha, domain, state,
          intent, author, agent, chat_ref, proofs_json, receipts_json, receipt_diverged, created_at, updated_at, merges_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'admitted', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        req.id,
        req.commitSha,
        req.parentSha,
        req.treeSha,
        req.baseTestSuiteSha,
        req.domain,
        req.intent,
        req.author,
        req.agent,
        req.chatRef ?? null,
        JSON.stringify(req.proofs),
        JSON.stringify(req.receipts),
        now,
        now,
        JSON.stringify(req.merges ?? []),
      )
      // Kept as its fields, so that later rules can't make an entry that already landed unreadable.
      if (entry.ok) {
        this.sql.exec(
          "INSERT INTO commit_entries (commit_sha, entry_json) VALUES (?, ?) ON CONFLICT(commit_sha) DO UPDATE SET entry_json = excluded.entry_json",
          req.commitSha,
          JSON.stringify(entry.entry),
        )
      }
      if (req.parts) this.saveParts(req.commitSha, req.parts)

      const mirrorJobId = this.enqueueMirror(SHADOW_MAIN_REF, req.commitSha)
      return { ok: true as const, mirrorJobId }
    })
    if (!txResult.ok) return { status: txResult.status, body: txResult.body }

    await this.requestAlarm(2_000)
    return {
      status: 201,
      body: {
        admitted: true,
        bundleId: req.id,
        shadowMainSha: req.commitSha,
        requiredChecks: admission.requiredChecks,
        mirrorJobId: txResult.mirrorJobId,
      },
    }
  }

  async promoteMain(
    req: PromoteRequest,
    opts?: { readonly internal?: boolean; readonly extraDomains?: readonly string[] },
  ) {
    if (!HEX_SHA_RE.test(req.sha) || !SAFE_ID_RE.test(req.domain)) {
      return { status: 400 as const, body: { error: "Invalid sha or domain" } }
    }
    if (
      req.centralReceipt.trustTier !== "central_trusted" ||
      req.centralReceipt.exitCode !== 0 ||
      !req.centralReceipt.signature.trim()
    ) {
      return {
        status: 403 as const,
        body: { error: "Only a signed passing central_trusted receipt may advance main and refs/lkgr/*" },
      }
    }

    const headRow = this.landingRow(req.sha)
    if (!headRow || String(headRow.state) !== "admitted") {
      return {
        status: 403 as const,
        body: { error: "Promoted commit must correspond to an admitted bundle" },
      }
    }
    const headBundleId = String(headRow.id)
    if (String(headRow.tree_sha) !== req.centralReceipt.treeSha) {
      return {
        status: 403 as const,
        body: { error: "centralReceipt.treeSha does not match promoted commit treeSha" },
      }
    }

    const uniqueBundleIds = [...new Set(req.bundleIds)]
    if (uniqueBundleIds.length === 0 || !uniqueBundleIds.includes(headBundleId)) {
      return {
        status: 403 as const,
        body: { error: "bundleIds must be non-empty and include the promoted head bundle" },
      }
    }

    const domains = new Set<string>([req.domain, ...(opts?.extraDomains ?? [])])
    for (const bundleId of uniqueBundleIds) {
      const row = this.sql
        .exec("SELECT id, domain FROM bundles WHERE id = ? AND state = 'admitted'", bundleId)
        .toArray()[0]
      if (!row) {
        return {
          status: 403 as const,
          body: { error: `Bundle ${bundleId} is not in admitted state` },
        }
      }
      if (row.domain && SAFE_ID_RE.test(String(row.domain))) domains.add(String(row.domain))
    }

    if (req.centralReceipt.bundleId !== undefined && !uniqueBundleIds.includes(req.centralReceipt.bundleId)) {
      return {
        status: 403 as const,
        body: { error: "centralReceipt.bundleId does not match promoted bundleIds" },
      }
    }

    const centralPubkeys = this.env.BRAID_CENTRAL_PUBKEYS?.trim()
    if (centralPubkeys && !opts?.internal) {
      if (req.centralReceipt.bundleId !== headBundleId) {
        return {
          status: 403 as const,
          body: { error: "centralReceipt.bundleId must match promoted head bundle" },
        }
      }
      const verified = await verifyReceiptSignature(req.centralReceipt, centralPubkeys)
      if (!verified) {
        return {
          status: 403 as const,
          body: { error: "centralReceipt failed Ed25519 signature verification" },
        }
      }
    }

    const promoteResult = this.runTx(() => {
      // Re-verify admitted state synchronously after await verifyReceiptSignature to prevent TOCTOU races.
      for (const bundleId of uniqueBundleIds) {
        const stillAdmitted = this.sql
          .exec("SELECT id FROM bundles WHERE id = ? AND state = 'admitted'", bundleId)
          .toArray()[0]
        if (!stillAdmitted) {
          return {
            ok: false as const,
            status: 409 as const,
            body: { error: `Bundle ${bundleId} is no longer in admitted state` },
          }
        }
      }

      const cas = this.setRefCas(MAIN_REF, req.sha, req.expectedMainSha)
      if (!cas.ok) {
        return {
          ok: false as const,
          status: 409 as const,
          body: { error: "main_cas_conflict", expected: req.expectedMainSha, current: cas.current },
        }
      }

      const now = new Date().toISOString()
      for (const bundleId of uniqueBundleIds) {
        this.sql.exec(
          "UPDATE bundles SET state = 'verified', updated_at = ? WHERE id = ? AND state = 'admitted'",
          now,
          bundleId,
        )
      }

      const mainMirrorJobId = this.enqueueMirror(MAIN_REF, req.sha)
      const mirrorJobs = [mainMirrorJobId]
      for (const domain of domains) {
        const ref = `refs/lkgr/${domain}`
        this.setRefCas(ref, req.sha)
        mirrorJobs.push(this.enqueueMirror(ref, req.sha))
      }

      const aimdWindow = nextAimdWindow(this.getAimdWindow(), true)
      this.setAimdWindow(aimdWindow)
      return { ok: true as const, previous: cas.previous, aimdWindow, mirrorJobs }
    })
    if (!promoteResult.ok) return { status: promoteResult.status, body: promoteResult.body }

    const lkgrRef = `refs/lkgr/${req.domain}`
    const pushedSubscribers = this.broadcastMainAdvance(MAIN_REF, req.sha, promoteResult.previous)
    if (this.isGitHubMirrorEnabled()) await this.requestAlarm(2_000)

    return {
      status: 200 as const,
      body: {
        promoted: true,
        mainSha: req.sha,
        lkgrRef,
        aimdWindow: promoteResult.aimdWindow,
        verifiedBundles: req.bundleIds.length,
        pushedSubscribers,
        mirrorJobs: promoteResult.mirrorJobs.filter((id): id is string => Boolean(id)),
      },
    }
  }

  saveParts(commitSha: string, parts: Part[]) {
    this.sql.exec(
      "INSERT INTO commit_parts (commit_sha, parts_json) VALUES (?, ?) ON CONFLICT(commit_sha) DO UPDATE SET parts_json = excluded.parts_json",
      commitSha,
      JSON.stringify(parts.slice(0, MAX_PARTS)),
    )
  }

  private landingRow(commitSha: string) {
    return this.sql
      .exec(
        `SELECT bundles.*, commit_entries.entry_json FROM bundles LEFT JOIN commit_entries USING (commit_sha)
         WHERE commit_sha = ? ORDER BY created_at DESC LIMIT 1`,
        commitSha,
      )
      .toArray()[0]
  }

  /** The newest ones, with only what a list shows. */
  listLandings() {
    return this.sql
      .exec(
        `SELECT commit_sha, proofs_json, entry_json FROM bundles LEFT JOIN commit_entries USING (commit_sha)
         ORDER BY created_at DESC LIMIT 100`,
      )
      .toArray()
      .map((row) => ({
        commitSha: String(row.commit_sha),
        proofs: [...Option.getOrElse(decodeProofArtifacts(JSON.parse(String(row.proofs_json))), () => [])],
        entry: entryOf(row),
      }))
  }

  /** What is known about one commit. Both are null for one that nobody landed or read. */
  getLanding(commitSha: string): LandingLookup {
    const saved = this.sql.exec("SELECT parts_json FROM commit_parts WHERE commit_sha = ?", commitSha).toArray()[0]
    const row = this.landingRow(commitSha)
    const parts = saved ? Option.getOrNull(decodeParts(JSON.parse(String(saved.parts_json)))) : null
    return { landing: row ? landingOf(row) : null, parts: parts ? [...parts] : null }
  }

  /**
   * Takes note that a commit was taken back out of the main branch, and files an issue for it. The caller did the
   * reverting: only one of Braid's parts may change the main branch at a time.
   */
  async quarantineBundle(commitSha: string, req: QuarantineRequest) {
    const row = this.landingRow(commitSha)
    if (!row) return { status: 404 as const, body: { error: `Landing not found: ${commitSha}` } }
    const landing = landingOf(row)
    if (landing.undone) {
      return {
        status: 200 as const,
        body: { quarantined: true as const, already: true as const, issue: landing.undone.issue },
      }
    }

    const claimedPass = landing.checks.some((check) => check.name === req.failingCheckName && check.passed)
    const reason = req.reason.slice(-MAX_REASON)
    const quarantineRef = `refs/braid/quarantine/${String(row.id)}`
    const aimdWindow = this.runTx(() => {
      this.setRefCas(quarantineRef, commitSha)
      const nextWindow = nextAimdWindow(this.getAimdWindow(), false)
      this.setAimdWindow(nextWindow)
      this.sql.exec(
        "UPDATE bundles SET state = 'quarantined', receipt_diverged = ?, undone_json = ?, updated_at = ? WHERE id = ?",
        claimedPass ? 1 : 0,
        JSON.stringify({ by: req.revertSha, check: req.failingCheckName, reason, issue: null }),
        new Date().toISOString(),
        String(row.id),
      )
      this.enqueueMirror(quarantineRef, commitSha)
      return nextWindow
    })
    if (this.isGitHubMirrorEnabled()) await this.requestAlarm(2_000)

    const repo = this.env.GITHUB_REPO ?? "builtbyfriends/buildwithfriends"
    const customHub = this.env.BRAID_HUB_URL?.trim()
    const useHubLinks = Boolean(customHub) || (!this.isGitHubMirrorEnabled() && !this.env.GITHUB_REPO?.trim())
    const hubBase = (customHub || "https://braid.buildwithfriends.dev").replace(/\/+$/u, "")
    const commits = useHubLinks ? `${hubBase}/changes` : `https://github.com/${repo}/commit`
    const issuePayload = {
      repo,
      commitSha,
      title: `[Braid] Fix and land again: ${landing.reason.slice(0, 72)}`,
      description: [
        `Commit \`${commitSha}\` broke the main branch and was taken back out of it.`,
        "",
        `- **Failing check:** \`${req.failingCheckName}\``,
        `- **Passed on the author's machine:** ${claimedPass ? "yes" : "it wasn't run there"}`,
        `- **Commit:** ${commits}/${commitSha}`,
        `- **Taken out by:** ${commits}/${req.revertSha}`,
        "",
        "```",
        reason.replaceAll("```", "` ` `"),
        "```",
      ].join("\n"),
      labels: ["braid-quarantine", landing.domain],
    }
    const issueSignal = this.env.GITHUB_TOKEN_SERVICE?.fileQuarantineIssue
      ? await this.env.GITHUB_TOKEN_SERVICE.fileQuarantineIssue(issuePayload).catch((error: unknown) => ({
          filed: false as const,
          reason: error instanceof Error ? error.message : String(error),
        }))
      : { filed: false as const, reason: "GITHUB_TOKEN_SERVICE.fileQuarantineIssue is not configured" }
    const issue = issueSignal.filed ? { key: issueSignal.key, url: issueSignal.url } : null
    if (issue) {
      this.sql.exec(
        "UPDATE bundles SET undone_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify({ by: req.revertSha, check: req.failingCheckName, reason, issue }),
        new Date().toISOString(),
        String(row.id),
      )
    }
    return {
      status: 200 as const,
      body: {
        quarantined: true as const,
        already: false as const,
        commitSha,
        aimdWindow,
        receiptDiverged: claimedPass,
        issuePayload,
        issueSignal,
        issue,
      },
    }
  }

  /** Tells the agent that merges what each side wanted, and what was said when the code was written, where that is known. */
  async planMerge(req: MergePlanRequest) {
    const landings = (req.mainCommits ?? []).slice(0, MAX_MERGED_LANDINGS).flatMap((sha) => {
      const { landing } = this.getLanding(sha)
      return landing ? [landing] : []
    })
    const before = await Promise.all(
      landings.map(async (landing) => ({
        commitSha: landing.commitSha,
        reason: landing.reason,
        said: await this.saidAbout(landing.chatRef, req.conflicts),
      })),
    )
    return planMergeCascade(req, before)
  }

  /** The messages that wrote the parts that collide. */
  private async saidAbout(chatRef: string | null, conflicts: MergePlanRequest["conflicts"]) {
    const bundle = chatRef ? await this.readChat(parseChatRefKey(chatRef)) : undefined
    if (!bundle) return []
    const wrote = bundle.entityMap.filter((item) =>
      conflicts.some((conflict) => conflict.file === item.file && conflict.entityName === item.entity),
    )
    return bundle.turns
      .filter((turn) => turn.role !== "tool" && wrote.some((item) => item.turnId === turn.id))
      .map((turn) => turn.text.slice(0, MAX_SAID))
  }

  private async readChat(sha256: string) {
    const found = await this.env.CONTEXT_BUCKET?.get?.(sha256)
    if (!found) return undefined
    return Option.getOrUndefined(decodeScrubbedChatBundle(JSON.parse(await found.text())))
  }

  evaluateTier2Bisection(opts: {
    bundleIds: string[]
    observations: BisectObservation[]
    confidenceThreshold?: number
  }) {
    const bisect = evaluateBayesianCulprit(opts)
    return {
      ...bisect,
      recommendedAction: bisect.readyToRevert ? "auto_quarantine_and_file_issue" : "bisect_next_split",
    }
  }

  getBundle(bundleId: string) {
    const rows = this.sql.exec("SELECT * FROM bundles WHERE id = ?", bundleId).toArray()
    const row = rows[0]
    if (!row) return undefined
    return {
      id: String(row.id),
      commitSha: String(row.commit_sha),
      parentSha: String(row.parent_sha),
      treeSha: String(row.tree_sha),
      baseTestSuiteSha: String(row.base_test_suite_sha),
      domain: String(row.domain),
      state: String(row.state),
      intent: String(row.intent),
      author: String(row.author),
      agent: String(row.agent),
      chatRef: row.chat_ref ? String(row.chat_ref) : null,
      proofs: [
        ...Option.getOrElse(Option.flatMap(decodeJsonUnknown(String(row.proofs_json)), decodeProofArtifacts), () => []),
      ],
      receipts: [
        ...Option.getOrElse(
          Option.flatMap(decodeJsonUnknown(String(row.receipts_json)), decodeCheckReceipts),
          () => [],
        ),
      ],
      receiptDiverged: Number(row.receipt_diverged) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  async uploadChatContext(input: ChatBundleInput) {
    if (!this.env.CONTEXT_BUCKET?.put) {
      return { status: 503 as const, body: { error: "CONTEXT_BUCKET binding is not configured" } }
    }
    const scrubbed = await scrubChatBundle(input, this.env.CONTEXT_HMAC_SALT?.trim() || undefined)
    const serialized = JSON.stringify(scrubbed)
    const sha256 = await sha256Hex(serialized)
    await this.env.CONTEXT_BUCKET.put(sha256, serialized)
    return {
      status: 201 as const,
      body: {
        sha256,
        chatRef: `r2://bwf-context/${sha256}`,
        trailer: `Chat-Ref: r2://bwf-context/${sha256}`,
        turnCount: scrubbed.turns.length,
        entityCount: scrubbed.entityMap.length,
        redactions: scrubbed.redactions,
        truncatedToolOutputs: scrubbed.truncatedToolOutputs,
      },
    }
  }

  async getChatContextSummary(sha256: string, hasContextAcl: boolean) {
    if (!hasContextAcl) {
      return {
        status: 200 as const,
        body: {
          private: true as const,
          stub: "Private thread",
          chatRef: `r2://bwf-context/${sha256}`,
        },
      }
    }
    if (!this.env.CONTEXT_BUCKET?.get) {
      return { status: 503 as const, body: { error: "CONTEXT_BUCKET binding is not configured" } }
    }
    const bundle = await this.readChat(sha256)
    if (!bundle) return { status: 404 as const, body: { error: `Context not found: ${sha256}` } }
    return {
      status: 200 as const,
      body: {
        private: false as const,
        chatRef: `r2://bwf-context/${sha256}`,
        sessionId: bundle.sessionId,
        agent: bundle.agent,
        intent: bundle.intent,
        entityMap: bundle.entityMap,
        redactions: bundle.redactions,
        turns: bundle.turns.map((t) => ({
          id: t.id,
          parentTurnId: t.parentTurnId,
          role: t.role,
          toolName: t.toolName ?? null,
          ts: t.ts,
          preview: t.text.slice(0, 160),
        })),
      },
    }
  }

  async fetchChatTurn(sha256: string, turnId: string, hasContextAcl: boolean) {
    if (!hasContextAcl) {
      return { status: 403 as const, body: { error: "Missing context read ACL", stub: "Private thread" } }
    }
    if (!this.env.CONTEXT_BUCKET?.get) {
      return { status: 503 as const, body: { error: "CONTEXT_BUCKET binding is not configured" } }
    }
    const bundle = await this.readChat(sha256)
    if (!bundle) return { status: 404 as const, body: { error: `Context not found: ${sha256}` } }
    const turn = bundle.turns.find((t) => t.id === turnId)
    if (!turn) return { status: 404 as const, body: { error: `Turn not found: ${turnId}` } }
    return { status: 200 as const, body: { chatRef: `r2://bwf-context/${sha256}`, turn } }
  }

  /** What a person and an agent said to each other, and which message wrote what. */
  async getChatMessages(sha256: string, hasContextAcl = false) {
    if (!hasContextAcl) {
      return { status: 403 as const, body: { error: "Missing context read ACL", stub: "Private thread" } }
    }
    const bundle = await this.readChat(sha256)
    if (!bundle) return { status: 404, body: { error: `Context not found: ${sha256}` } }
    const said = bundle.turns.filter((turn) => turn.role !== "tool")
    return {
      status: 200,
      body: {
        agent: bundle.agent,
        messages: said.map((turn) => ({ id: turn.id, role: turn.role, text: turn.text, at: turn.ts })),
        wrote: bundle.entityMap
          .filter((item) => said.some((turn) => turn.id === item.turnId))
          .map((item) => ({ path: item.file, name: item.entity, message: item.turnId })),
      },
    }
  }

  listMirrorJobs(): MirrorJob[] {
    return this.sql
      .exec("SELECT * FROM mirror_jobs ORDER BY created_at DESC LIMIT 100")
      .toArray()
      .map((row) => ({
        id: String(row.id),
        refName: String(row.ref_name),
        sha: String(row.sha),
        status: parseMirrorStatus(String(row.status)),
        attempts: Number(row.attempts),
        lastError: row.last_error ? String(row.last_error) : null,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }))
  }

  private requiresExternalPromotion(): boolean {
    return Boolean(this.env.BRAID_CENTRAL_PUBKEYS?.trim() || this.env.BRAID_PROMOTE_TOKEN?.trim())
  }

  async promotePendingBundles() {
    if (this.requiresExternalPromotion()) {
      const remainingRows = this.sql.exec("SELECT COUNT(*) AS count FROM bundles WHERE state = 'admitted'").toArray()
      return {
        promoted: false,
        promotedCount: 0,
        remainingAdmitted: Number(remainingRows[0]?.count ?? 0),
      }
    }

    const windowSize = this.getAimdWindow()
    const admitted = this.sql
      .exec(
        "SELECT id, commit_sha, parent_sha, tree_sha, base_test_suite_sha, domain, receipts_json FROM bundles WHERE state = 'admitted' ORDER BY created_at ASC LIMIT ?",
        windowSize,
      )
      .toArray()

    if (admitted.length === 0) {
      return { promoted: false, promotedCount: 0, remainingAdmitted: 0 }
    }

    const now = new Date().toISOString()
    const currentMain = this.getRef(MAIN_REF)
    const valid: SqlRow[] = []
    for (const row of admitted) {
      const parsed = decodeReceiptSummaries(String(row.receipts_json))
      const treeSha = String(row.tree_sha)
      const allPassed = Option.isSome(parsed) && parsed.value.every((r) => r.exitCode === 0 && r.treeSha === treeSha)
      if (!allPassed) {
        this.sql.exec("UPDATE bundles SET state = 'needs_hil', updated_at = ? WHERE id = ?", now, String(row.id))
        continue
      }
      const parentSha = String(row.parent_sha)
      if (valid.length === 0) {
        if (currentMain !== undefined && parentSha !== currentMain) {
          this.sql.exec("UPDATE bundles SET state = 'needs_hil', updated_at = ? WHERE id = ?", now, String(row.id))
          continue
        }
        valid.push(row)
        continue
      }
      const prevCommitSha = String(valid[valid.length - 1].commit_sha)
      if (parentSha !== prevCommitSha) break
      valid.push(row)
    }

    const head = valid.at(-1)
    if (!head) {
      const remainingRows = this.sql.exec("SELECT COUNT(*) AS count FROM bundles WHERE state = 'admitted'").toArray()
      return { promoted: false, promotedCount: 0, remainingAdmitted: Number(remainingRows[0]?.count ?? 0) }
    }
    const headSha = String(head.commit_sha)
    const headTreeSha = String(head.tree_sha)
    const headBaseSuite = String(head.base_test_suite_sha)
    const domain = String(head.domain)
    const bundleIds = valid.map((r) => String(r.id))
    const extraDomains = valid.map((r) => String(r.domain))

    const result = await this.promoteMain(
      {
        sha: headSha,
        expectedMainSha: currentMain,
        domain,
        bundleIds,
        centralReceipt: {
          id: `tier2_${Date.now().toString(36)}`,
          checkName: "tier2:gate-verify",
          command: "braid-gate:tier2",
          treeSha: headTreeSha,
          baseTestSuiteSha: headBaseSuite,
          exitCode: 0,
          logDigest: `sha256:${headTreeSha}`,
          runnerId: "braid-gate-do",
          trustTier: "central_trusted",
          signature: "gate:central-verified",
        },
      },
      { internal: true, extraDomains },
    )

    const remainingRows = this.sql.exec("SELECT COUNT(*) AS count FROM bundles WHERE state = 'admitted'").toArray()
    const remainingAdmitted = Number(remainingRows[0]?.count ?? 0)
    return {
      promoted: result.status === 200,
      promotedCount: result.status === 200 ? bundleIds.length : 0,
      mainSha: result.status === 200 ? headSha : undefined,
      remainingAdmitted,
    }
  }

  async drainMirrorJobs(fetcher: FetchFn = fetch) {
    if (this.drainInFlight) return this.drainInFlight
    const promise = this.drainMirrorJobsOnce(fetcher).finally(() => {
      if (this.drainInFlight === promise) {
        this.drainInFlight = null
      }
    })
    this.drainInFlight = promise
    return promise
  }

  private async drainMirrorJobsOnce(fetcher: FetchFn = fetch) {
    const repo = this.env.GITHUB_REPO ?? "builtbyfriends/buildwithfriends"
    const tokenService = this.env.GITHUB_TOKEN_SERVICE
    if (!tokenService) {
      return {
        status: 200 as const,
        body: { disabled: true as const, processed: 0, mirrored: 0, coalesced: 0, failed: 0, retryableRemaining: 0 },
      }
    }
    const pending = this.sql
      .exec(
        "SELECT id, ref_name, sha, attempts FROM mirror_jobs WHERE status IN ('pending', 'failed') AND attempts < 5 ORDER BY created_at ASC, rowid ASC LIMIT 100",
      )
      .toArray()

    if (pending.length === 0) {
      return { status: 200, body: { processed: 0, mirrored: 0, coalesced: 0, failed: 0, retryableRemaining: 0 } }
    }

    let accessToken: string
    try {
      accessToken = await tokenService.mintRepoInstallationToken(repo)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        status: 503,
        body: { error: `GitHub token service failed: ${message}`, retryableRemaining: pending.length },
      }
    }
    const config = { accessToken, repo }

    const byRef = new Map<string, SqlRow[]>()
    for (const row of pending) {
      const ref = String(row.ref_name)
      const list = byRef.get(ref) ?? []
      list.push(row)
      byRef.set(ref, list)
    }

    let mirrored = 0
    let coalesced = 0
    let failed = 0
    let retryableRemaining = 0

    for (const [refName, jobs] of byRef.entries()) {
      const latest = jobs.at(-1)
      if (!latest) continue
      const latestId = String(latest.id)
      const latestSha = String(latest.sha)
      const attempts = Number(latest.attempts) + 1
      let outcome
      try {
        outcome = await syncGitHubRef(config, refName, latestSha, fetcher)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        outcome = { ok: false as const, retryable: true, error: truncateError(`GitHub mirror fetch error: ${message}`) }
      }
      const now = new Date().toISOString()

      if (outcome.ok) {
        this.sql.exec(
          "UPDATE mirror_jobs SET status = 'mirrored', attempts = ?, last_error = NULL, updated_at = ? WHERE id = ?",
          attempts,
          now,
          latestId,
        )
        mirrored += 1
        for (const older of jobs.slice(0, -1)) {
          this.sql.exec(
            "UPDATE mirror_jobs SET status = 'mirrored', last_error = NULL, updated_at = ? WHERE id = ?",
            now,
            String(older.id),
          )
          coalesced += 1
        }
        continue
      }

      const terminalFailure = !outcome.retryable || attempts >= 5
      const storedAttempts = terminalFailure ? Math.max(attempts, 5) : attempts
      this.sql.exec(
        "UPDATE mirror_jobs SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
        storedAttempts,
        truncateError(outcome.error),
        now,
        latestId,
      )
      if (terminalFailure) {
        for (const older of jobs.slice(0, -1)) {
          this.sql.exec(
            "UPDATE mirror_jobs SET status = 'failed', attempts = 5, last_error = ?, updated_at = ? WHERE id = ?",
            `Superseded by failed newer mirror job ${latestId} (${latestSha})`,
            now,
            String(older.id),
          )
        }
      }
      failed += 1
      if (!terminalFailure) {
        retryableRemaining += 1
      }
    }

    return {
      status: 200,
      body: { processed: byRef.size, mirrored, coalesced, failed, retryableRemaining },
    }
  }

  async tick(fetcher: FetchFn = fetch) {
    const promotion = await this.promotePendingBundles()
    const mirror = await this.drainMirrorJobs(fetcher)
    const retryableRemaining = ("retryableRemaining" in mirror.body ? mirror.body.retryableRemaining : 0) ?? 0

    if (!this.requiresExternalPromotion() && promotion.remainingAdmitted > 0) {
      await this.requestAlarm(5_000)
    } else if (retryableRemaining > 0) {
      await this.requestAlarm(15_000)
    }

    return {
      promotion,
      mirror: { status: mirror.status, ...mirror.body },
    }
  }
}

function clampTtlSeconds(value?: number): number {
  const raw = value !== undefined && Number.isFinite(value) ? value : 3600
  return Math.min(Math.max(Math.trunc(raw), 300), 86400)
}

const ShownSchema = Schema.Struct({
  text: Schema.String,
  media: Schema.optional(Schema.String),
  missing: Schema.optional(Schema.String),
})

const EntrySchema = Schema.Struct({
  title: Schema.String,
  audience: Schema.Literals(["people", "docs", "nobody"]),
  unnoticed: Schema.optional(Schema.String),
  why: Schema.Struct({
    words: Schema.String,
    who: Schema.String,
    link: Schema.optional(Schema.String),
  }),
  before: Schema.optional(ShownSchema),
  now: Schema.Array(ShownSchema),
  tried: Schema.Array(Schema.Struct({ text: Schema.String, evidence: Schema.String })),
  spotlight: Schema.optional(
    Schema.Array(Schema.Struct({ title: Schema.String, text: Schema.String, media: Schema.String })),
  ),
  partOf: Schema.optional(Schema.String),
})

const decodeEntry = Schema.decodeUnknownOption(EntrySchema)

function toShown(shown: { readonly text: string; readonly media?: string; readonly missing?: string }): Shown {
  return { text: shown.text, media: shown.media, missing: shown.missing }
}

function entryOf(row: SqlRow): Entry | null {
  if (!row.entry_json) return null
  const parsed = decodeEntry(JSON.parse(String(row.entry_json)))
  if (Option.isNone(parsed)) return null
  const entry = parsed.value
  return {
    title: entry.title,
    audience: entry.audience,
    unnoticed: entry.unnoticed,
    why: { words: entry.why.words, who: entry.why.who, link: entry.why.link },
    before: entry.before ? toShown(entry.before) : undefined,
    now: entry.now.map(toShown),
    tried: entry.tried.map((item) => ({ text: item.text, evidence: item.evidence })),
    // Entries from before Spotlight have none.
    spotlight: entry.spotlight ?? [],
    partOf: entry.partOf,
  }
}

function parseMirrorStatus(value: string): MirrorJob["status"] {
  if (value === "mirrored" || value === "failed") return value
  return "pending"
}

function landingOf(row: SqlRow): Landing {
  const receipts = Option.getOrElse(decodeCheckReceipts(JSON.parse(String(row.receipts_json))), () => [])
  return {
    commitSha: String(row.commit_sha),
    reason: String(row.intent),
    entry: entryOf(row),
    agent: String(row.agent),
    author: String(row.author),
    domain: String(row.domain),
    landedAt: String(row.created_at),
    checks: receipts.map((receipt) => ({
      name: receipt.checkName,
      command: receipt.command,
      passed: receipt.exitCode === 0,
      durationMs: receipt.durationMs ?? null,
    })),
    proofs: [...Option.getOrElse(decodeProofArtifacts(JSON.parse(String(row.proofs_json))), () => [])],
    merges: row.merges_json
      ? [...Option.getOrElse(decodeMergedParts(JSON.parse(String(row.merges_json))), () => [])]
      : [],
    chatRef: row.chat_ref ? String(row.chat_ref) : null,
    undone: row.undone_json ? Option.getOrNull(decodeUndone(JSON.parse(String(row.undone_json)))) : null,
  }
}
