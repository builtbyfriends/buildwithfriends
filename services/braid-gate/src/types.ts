import type { Entry } from "@bwf/core/changes/entry"
import type {
  BraidGitHubTokenRpc,
  BraidQuarantineIssueInput,
  BraidQuarantineIssueResult,
} from "@bwf/protocol/internal/braid-github-token"
export type TrustTier = "self_reported" | "harness_attested" | "central_trusted"

export type BundleState = "admitted" | "verified" | "quarantined" | "fix_forward" | "needs_hil"

export type CheckReceipt = {
  id: string
  bundleId?: string
  checkName: string
  command: string
  treeSha: string
  baseTestSuiteSha: string
  exitCode: number
  durationMs?: number
  logDigest: string
  runnerId: string
  trustTier: TrustTier
  signature: string
}

export type ProofArtifact = {
  label: string
  url: string
  sha256?: string
}

/** Something with a name that a commit changed, such as a function. Braid's semantic layer finds them. */
export type Part = {
  change: "added" | "changed" | "renamed" | "moved" | "removed"
  kind: string
  /** With its owner in front, such as "App.open". */
  name: string
  previousName?: string
  path: string
  previousPath?: string
  /** In the new file, or in the old one for what was removed. */
  line: number
  endLine: number
}

/** What Git couldn't merge by itself, and what did. */
export type MergedPart = {
  path: string
  name: string
  by: "function" | "agent"
}

export type LandRequest = {
  id: string
  commitSha: string
  parentSha: string
  expectedShadowMainSha?: string
  treeSha: string
  baseTestSuiteSha: string
  domain: string
  touchedPaths: string[]
  intent: string
  /** The lines of the changelog entry, which admission reads. */
  entry?: string
  author: string
  agent: string
  chatRef?: string
  proofs: ProofArtifact[]
  receipts: CheckReceipt[]
  parts?: Part[]
  merges?: MergedPart[]
  irreversible?: boolean
}

export type IssueLink = { key: string; url: string }

/** What Braid keeps about a commit that landed. */
export type Landing = {
  commitSha: string
  reason: string
  /** None for what landed before entries were required. */
  entry: Entry | null
  agent: string
  author: string
  domain: string
  landedAt: string
  checks: { name: string; command: string; passed: boolean; durationMs: number | null }[]
  proofs: ProofArtifact[]
  merges: MergedPart[]
  chatRef: string | null
  undone: { by: string; check: string; reason: string; issue: IssueLink | null } | null
}

export type PromoteRequest = {
  sha: string
  expectedMainSha?: string
  domain: string
  bundleIds: string[]
  centralReceipt: CheckReceipt
}

export type QuarantineRequest = {
  reason: string
  failingCheckName: string
  /** The commit on the main branch that takes it back out. */
  revertSha: string
}

export type ForkRequest = {
  taskId: string
  ttlSeconds?: number
}

export type MirrorJob = {
  id: string
  refName: string
  sha: string
  status: "pending" | "mirrored" | "failed"
  attempts: number
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export type ArtifactsToken = {
  plaintext: string
  expiresAt?: string
}

export type ArtifactsCreateRepoResult = {
  name?: string
  remote: string
  defaultBranch?: string
  token?: string
}

export type ArtifactsRepoInfo = {
  name: string
  remote: string
  defaultBranch?: string
}

export type ArtifactsRepo = {
  info(): Promise<ArtifactsRepoInfo>
  fork(
    name: string,
    options?: { description?: string; defaultBranchOnly?: boolean },
  ): Promise<ArtifactsCreateRepoResult>
  createToken(scope: "read" | "write", ttlSeconds: number): Promise<ArtifactsToken>
  revokeToken?(tokenOrId: string): Promise<boolean>
  [Symbol.dispose]?(): void
}

export type ArtifactsNamespace = {
  get(name: string): Promise<ArtifactsRepo>
  create(name: string, options?: { description?: string }): Promise<ArtifactsCreateRepoResult>
  delete?(name: string): Promise<void>
}

export type ArtifactsEventPayload = {
  readonly type: string
  readonly source?: {
    readonly type?: string
    readonly namespace?: string
    readonly repoName?: string
  }
  readonly payload?: {
    readonly ref?: string
    readonly before?: string
    readonly after?: string
    readonly repoName?: string
  }
}

export type R2HeadResult = {
  key: string
  size: number
}

export type R2ObjectLike = {
  text(): Promise<string>
}

export type R2BucketLike = {
  head(key: string): Promise<R2HeadResult | null>
  get?(key: string): Promise<R2ObjectLike | null>
  put?(key: string, value: string | ArrayBuffer | Uint8Array): Promise<R2ObjectLike | null | void>
}

export type SqlRowValue = string | number | boolean | null | undefined | ArrayBuffer | Uint8Array

export type SqlRow = Record<string, SqlRowValue>

export type SqlCursorLike = {
  toArray(): SqlRow[]
}

export type SqlStorageLike = {
  exec(query: string, ...bindings: SqlRowValue[]): SqlCursorLike
  transactionSync?<T>(fn: () => T): T
}

export type BwfQuarantineIssueInput = BraidQuarantineIssueInput

export type BwfQuarantineIssueResult = BraidQuarantineIssueResult

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export type BraidGateCoreEnv = Omit<BraidGateEnv, "BRAID_GATE">

export type BraidGateStubLike = {
  fetch(request: Request): Promise<Response>
}

export type BraidGateNamespaceLike = {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): BraidGateStubLike
}

export type BraidGateEnv = {
  readonly BRAID_AUTH_TOKEN?: string
  /** Opens only what pages show about landings. */
  readonly BRAID_READ_TOKEN?: string
  readonly BRAID_PROMOTE_TOKEN?: string
  readonly BRAID_ARTIFACTS_SECRET?: string
  readonly BRAID_ALLOWED_REPOS?: string
  readonly BRAID_HARNESS_PUBKEYS?: string
  readonly BRAID_CENTRAL_PUBKEYS?: string
  readonly BRAID_HUB_URL?: string
  readonly BRAID_PROOF_ORIGIN?: string
  readonly CONTEXT_HMAC_SALT?: string
  readonly GITHUB_REPO?: string
  readonly CANONICAL_REPO?: string
  readonly BRAID_GATE: DurableObjectNamespace | BraidGateNamespaceLike
  readonly GITHUB_TOKEN_SERVICE?: BraidGitHubTokenRpc
  readonly ARTIFACTS?: ArtifactsNamespace
  readonly PROOF_BUCKET?: R2BucketLike
  readonly CONTEXT_BUCKET?: R2BucketLike
}
