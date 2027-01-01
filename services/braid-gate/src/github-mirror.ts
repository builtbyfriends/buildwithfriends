import type { FetchFn } from "./types.js"

export type GitHubMirrorConfig = {
  readonly accessToken: string
  readonly repo: string
}

export type GitHubMirrorOutcome =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly retryable?: boolean; readonly error: string }

const HEX_SHA_RE = /^[0-9a-f]{40}$/
const GITHUB_REPO_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/
const ALLOWED_GITHUB_REF_RE =
  /^refs\/(?:heads\/(?:main|shadow-main)|lkgr\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}|braid\/quarantine\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/
const GITHUB_FETCH_TIMEOUT_MS = 10_000
const MAX_ERROR_CHARS = 512

function truncateError(text: string): string {
  if (text.length <= MAX_ERROR_CHARS) return text
  return `${text.slice(0, MAX_ERROR_CHARS - 3)}...`
}

function hasUnsafeUrlChars(value: string): boolean {
  return value.includes("..") || value.includes("%") || value.includes("?") || value.includes("#")
}

function isRetryableGitHubStatus(status: number, headers: Headers, body: string): boolean {
  if (status >= 500 || status === 429) return true
  if (status !== 403) return false
  if (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")) return true
  return /rate limit/i.test(body)
}

function shouldForceRef(refName: string) {
  return refName === "refs/heads/shadow-main" || refName.startsWith("refs/braid/quarantine/")
}

/**
 * Mirrors a canonical ref (`refs/heads/shadow-main`, `refs/heads/main`, `refs/lkgr/*`,
 * `refs/braid/quarantine/*`) one-way to GitHub via the Git Data Refs API with commit-object
 * verification and explicit retryable error reporting.
 */
export async function syncGitHubRef(
  config: GitHubMirrorConfig,
  refName: string,
  sha: string,
  fetcher: FetchFn = fetch,
): Promise<GitHubMirrorOutcome> {
  if (!GITHUB_REPO_RE.test(config.repo) || hasUnsafeUrlChars(config.repo)) {
    return { ok: false, retryable: false, error: truncateError(`Invalid GitHub repository: ${config.repo}`) }
  }
  if (!HEX_SHA_RE.test(sha)) {
    return { ok: false, retryable: false, error: truncateError(`Invalid commit SHA: ${sha}`) }
  }
  const fullRef = refName.startsWith("refs/") ? refName : `refs/${refName}`
  if (hasUnsafeUrlChars(fullRef) || !ALLOWED_GITHUB_REF_RE.test(fullRef)) {
    return { ok: false, retryable: false, error: truncateError(`Disallowed GitHub ref: ${fullRef}`) }
  }

  const shortRef = fullRef.slice("refs/".length)
  const headers = {
    Authorization: `Bearer ${config.accessToken}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "bwf-braid-gate",
  }

  const commitRes = await fetcher(`https://api.github.com/repos/${config.repo}/git/commits/${sha}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  })
  if (commitRes.status === 404) {
    return {
      ok: false,
      retryable: true,
      error: `Commit ${sha} is not yet present on GitHub (awaiting git object push)`,
    }
  }
  if (!commitRes.ok) {
    const body = await commitRes.text()
    return {
      ok: false,
      retryable: isRetryableGitHubStatus(commitRes.status, commitRes.headers, body),
      error: truncateError(`GitHub commit lookup failed (${commitRes.status}): ${body}`),
    }
  }

  const force = shouldForceRef(fullRef)
  const updateRes = await fetcher(`https://api.github.com/repos/${config.repo}/git/refs/${shortRef}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ sha, force }),
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  })
  if (updateRes.ok) return { ok: true, status: updateRes.status }

  const updateErr = await updateRes.text()
  if (
    updateRes.status === 404 ||
    (updateRes.status === 422 && updateErr.toLowerCase().includes("reference does not exist"))
  ) {
    const createRes = await fetcher(`https://api.github.com/repos/${config.repo}/git/refs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ref: fullRef, sha }),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    })
    if (createRes.ok) return { ok: true, status: createRes.status }
    const createErr = await createRes.text()
    return {
      ok: false,
      retryable: isRetryableGitHubStatus(createRes.status, createRes.headers, createErr),
      error: truncateError(`GitHub ref create failed (${createRes.status}): ${createErr}`),
    }
  }

  return {
    ok: false,
    retryable: isRetryableGitHubStatus(updateRes.status, updateRes.headers, updateErr),
    error: truncateError(`GitHub ref update failed (${updateRes.status}): ${updateErr}`),
  }
}
