export type KetQuarantineIssueInput = {
  readonly repo: string
  readonly title: string
  readonly description: string
  readonly commitSha: string
  readonly labels?: readonly string[]
}

export type KetQuarantineIssueResult =
  | { readonly filed: true; readonly issueId: string; readonly key: string; readonly url: string }
  | { readonly filed: false; readonly reason: string }

/**
 * Typed Cloudflare WorkerEntrypoint RPC contract exported by `services/api`
 * (`KetGitHubTokenService`) and bound by `services/ket-gate` (`GITHUB_TOKEN_SERVICE`).
 */
export interface KetGitHubTokenRpc {
  mintRepoInstallationToken(repo: string): Promise<string>
  fileQuarantineIssue?(input: KetQuarantineIssueInput): Promise<KetQuarantineIssueResult>
}
