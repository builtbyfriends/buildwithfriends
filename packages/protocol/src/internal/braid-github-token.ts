export type BraidQuarantineIssueInput = {
  readonly repo: string
  readonly title: string
  readonly description: string
  readonly commitSha: string
  readonly labels?: readonly string[]
}

export type BraidQuarantineIssueResult =
  | { readonly filed: true; readonly issueId: string; readonly key: string; readonly url: string }
  | { readonly filed: false; readonly reason: string }

/**
 * Typed Cloudflare WorkerEntrypoint RPC contract exported by `services/api`
 * (`BraidGitHubTokenService`) and bound by `services/braid-gate` (`GITHUB_TOKEN_SERVICE`).
 */
export interface BraidGitHubTokenRpc {
  mintRepoInstallationToken(repo: string): Promise<string>
  fileQuarantineIssue?(input: BraidQuarantineIssueInput): Promise<BraidQuarantineIssueResult>
}
