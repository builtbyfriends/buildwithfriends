import { $ } from "bun"
import { existsSync } from "node:fs"
import { resolve } from "node:path"

export type MainAdvancedEvent = {
  readonly type: "main_advanced"
  readonly ref: string
  readonly sha: string
  readonly previousSha?: string | null
  readonly ts?: string
}

export type SyncOutcome =
  | { readonly action: "fast_forwarded"; readonly sha: string }
  | { readonly action: "jj_rebased"; readonly sha: string }
  | { readonly action: "deferred_dirty"; readonly sha: string; readonly reason: string }
  | { readonly action: "deferred_other_branch"; readonly sha: string; readonly branch: string }

export async function applyPushAdvance(opts: {
  readonly cwd: string
  readonly remote: string
  readonly branch: string
  readonly event: MainAdvancedEvent
}): Promise<SyncOutcome> {
  const hasJj = existsSync(resolve(opts.cwd, ".jj"))
  if (hasJj) {
    await $`jj git fetch --remote ${opts.remote}`.cwd(opts.cwd).nothrow().quiet()
    return { action: "jj_rebased", sha: opts.event.sha }
  }

  await $`git fetch ${opts.remote} ${opts.branch}`.cwd(opts.cwd).quiet()

  const currentBranch = (await $`git rev-parse --abbrev-ref HEAD`.cwd(opts.cwd).text()).trim()
  if (currentBranch !== opts.branch) {
    return { action: "deferred_other_branch", sha: opts.event.sha, branch: currentBranch }
  }

  const dirty = (await $`git status --porcelain`.cwd(opts.cwd).text()).trim()
  if (dirty.length > 0) {
    return {
      action: "deferred_dirty",
      sha: opts.event.sha,
      reason: "Working tree has uncommitted edits; fetched objects and deferred fast-forward until clean",
    }
  }

  await $`git merge --ff-only FETCH_HEAD`.cwd(opts.cwd).quiet()
  return { action: "fast_forwarded", sha: opts.event.sha }
}
