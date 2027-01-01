export * as Artifacts from "./artifacts.js"

import type { GitHub } from "@bwf/schema/github"
import { Option, Schema } from "effect"
import type { GitHubRepoRead } from "../github/repo-read.js"

export interface ArtifactsToken {
  readonly id?: string
  readonly plaintext: string
  readonly scope?: "read" | "write"
  readonly expiresAt?: string
}

export interface ArtifactsCreateRepoResult {
  readonly id?: string
  readonly name?: string
  readonly remote: string
  readonly defaultBranch?: string
  readonly token?: string
}

export interface ArtifactsRepoInfo {
  readonly id?: string
  readonly name: string
  readonly remote: string
  readonly defaultBranch?: string
  readonly description?: string | null
  readonly readOnly?: boolean
}

export type ArtifactsTreeEntryType = "tree" | "blob" | "symlink" | "gitlink" | "exec"

export interface ArtifactsTreeEntry {
  readonly name: string
  readonly mode: string
  readonly hash: string
  readonly type: ArtifactsTreeEntryType
  readonly size?: number
}

export interface ArtifactsTreeListing {
  readonly treeHash: string
  readonly truncated: boolean
  readonly entries: ReadonlyArray<ArtifactsTreeEntry>
  readonly cursor?: string
}

export interface ArtifactsCommitMetadata {
  readonly hash: string
  readonly treeHash: string
  readonly message: string
  readonly author: { readonly name: string; readonly email: string }
  readonly committer: { readonly name: string; readonly email: string }
  readonly parents: ReadonlyArray<string>
  readonly authoredAt: number
  readonly committedAt: number
}

export interface ArtifactsRepo {
  info(): Promise<ArtifactsRepoInfo>
  fork(
    name: string,
    options?: { readonly description?: string; readonly defaultBranchOnly?: boolean; readonly readOnly?: boolean },
  ): Promise<ArtifactsCreateRepoResult>
  createToken(scope?: "read" | "write", ttlSeconds?: number): Promise<ArtifactsToken>
  revokeToken?(tokenOrId: string): Promise<boolean>
  log?(options?: {
    readonly ref?: string
    readonly limit?: number
    readonly offset?: number
  }): Promise<ReadonlyArray<ArtifactsCommitMetadata>>
  readCommit?(hash: string): Promise<ArtifactsCommitMetadata | null>
  readTree?(
    hashOrOpts?:
      | string
      | {
          readonly ref?: string
          readonly path?: string
          readonly recursive?: boolean
          readonly limit?: number
          readonly maxDepth?: number
        },
  ): Promise<ReadonlyArray<ArtifactsTreeEntry> | ArtifactsTreeListing | null>
  readBlob?(hash: string): Promise<Blob | null>
  readFile?(args: { readonly ref: string; readonly path: string }): Promise<Blob | null>
  [Symbol.dispose]?(): void
}

export interface ArtifactsNamespace {
  get(name: string): Promise<ArtifactsRepo>
  create(
    name: string,
    options?: { readonly description?: string; readonly readOnly?: boolean; readonly setDefaultBranch?: string },
  ): Promise<ArtifactsCreateRepoResult>
  delete?(name: string): Promise<void>
}

const ArtifactsErrorSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
})
export const decodeArtifactsError = Schema.decodeUnknownOption(ArtifactsErrorSchema)

export function isArtifactsError(err: typeof ArtifactsErrorSchema.Type, code: string): boolean {
  return err.code === code
}

export function disposeHandle(handle: { readonly [Symbol.dispose]?: () => void } | undefined): void {
  if (!handle) return
  try {
    handle[Symbol.dispose]?.()
  } catch {
    // Ignore dispose errors on already-released RPC stubs.
  }
}

const RETRYABLE_CODES = new Set(["FORK_IN_PROGRESS", "IMPORT_IN_PROGRESS"])
const RETRY_DELAYS_MS = [150, 300, 600] as const

/** Retries transient Artifacts 409 states (`FORK_IN_PROGRESS` / `IMPORT_IN_PROGRESS`) with bounded backoff. */
export async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await operation()
    } catch (error) {
      const parsed = decodeArtifactsError(error)
      const code = Option.isSome(parsed) ? parsed.value.code : undefined
      const delay = RETRY_DELAYS_MS[attempt]
      if (!code || !RETRYABLE_CODES.has(code) || delay === undefined) throw error
      attempt += 1
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay)
      })
    }
  }
}

/**
 * Strips the `?expires=<unix_seconds>` suffix from an Artifacts plaintext token when using HTTP
 * Basic auth (`x-access-token:<password>`), per Cloudflare's Git protocol specification.
 */
export function basicAuthPassword(plaintext: string): string {
  const queryIndex = plaintext.indexOf("?")
  return queryIndex >= 0 ? plaintext.slice(0, queryIndex) : plaintext
}

/** Ensures a copy-on-write fork exists from `baselineName`, retrying `FORK_IN_PROGRESS` and reusing `ALREADY_EXISTS`. */
export async function ensureFork(
  ns: ArtifactsNamespace,
  baselineName: string,
  forkName: string,
  description?: string,
): Promise<{ readonly forkName: string; readonly remote: string }> {
  const baseline = await withRetry(() => ns.get(baselineName))
  try {
    const forked = await withRetry(() =>
      baseline.fork(forkName, {
        description: description ?? `Isolated fork ${forkName} from ${baselineName}`,
        defaultBranchOnly: true,
      }),
    )
    return { forkName, remote: forked.remote }
  } catch (error) {
    const parsed = decodeArtifactsError(error)
    if (!Option.isSome(parsed) || parsed.value.code !== "ALREADY_EXISTS") throw error
  } finally {
    disposeHandle(baseline)
  }
  const existing = await withRetry(() => ns.get(forkName))
  try {
    const info = await withRetry(() => existing.info())
    return { forkName, remote: info.remote }
  } finally {
    disposeHandle(existing)
  }
}

/** Best-effort deletes an ephemeral Artifacts fork, ignoring `NOT_FOUND`. */
export async function deleteFork(ns: ArtifactsNamespace, forkName: string): Promise<boolean> {
  if (!ns.delete) return false
  try {
    await ns.delete(forkName)
    return true
  } catch (error) {
    const parsed = decodeArtifactsError(error)
    if (Option.isSome(parsed) && parsed.value.code === "NOT_FOUND") return false
    throw error
  }
}

function mapEntryType(type: ArtifactsTreeEntryType): GitHubRepoRead.DirectoryEntry["type"] {
  if (type === "tree") return "dir"
  if (type === "symlink") return "symlink"
  if (type === "gitlink") return "submodule"
  return "file"
}

function normalizePath(raw?: string): string {
  return (raw ?? "").trim().replaceAll(/^\/+|\/+$/gu, "")
}

async function resolveTreeEntries(
  repo: ArtifactsRepo,
  ref: string,
  dirPath: string,
): Promise<{ readonly entries: ReadonlyArray<ArtifactsTreeEntry>; readonly sha: string }> {
  if (!repo.readTree) return { entries: [], sha: "" }
  const clean = normalizePath(dirPath)
  const listing = await repo.readTree({ ref, path: clean, recursive: false, limit: 1000 })
  if (listing && "treeHash" in listing) {
    return { entries: listing.entries, sha: listing.treeHash }
  }
  if (Array.isArray(listing)) {
    return { entries: listing, sha: "" }
  }
  return { entries: [], sha: "" }
}

/**
 * Creates a zero-container, in-network `GitHubRepoRead.Reader` backed directly by Cloudflare
 * `env.ARTIFACTS`. Falls back to `fallback` (e.g. Braid Hub or GitHub) for repositories outside
 * `repoMap` or full-text search when a fallback is available.
 */
export function createRepoReader(options: {
  readonly artifacts: ArtifactsNamespace
  /** Maps `owner/repo` -> Artifacts repository name (e.g. `"builtbyfriends/buildwithfriends"` -> `"bwf"`). */
  readonly repoMap: ReadonlyMap<string, string>
  readonly hubUrl?: string
  readonly fallback?: GitHubRepoRead.Reader
}): GitHubRepoRead.Reader {
  const baseUrl = (options.hubUrl ?? "https://braid.buildwithfriends.dev").replace(/\/+$/u, "")

  const resolveName = (repo: GitHub.RepositoryName): string | undefined =>
    options.repoMap.get(repo) ?? options.repoMap.get(repo.toLowerCase())

  return {
    listFiles: async ({ repo, path, ref }) => {
      const name = resolveName(repo)
      if (!name) {
        if (options.fallback) return options.fallback.listFiles({ repo, path, ref })
        throw new Error(`Repository ${repo} is not mapped in Cloudflare Artifacts.`)
      }
      const handle = await withRetry(() => options.artifacts.get(name))
      try {
        const clean = normalizePath(path)
        const { entries } = await resolveTreeEntries(handle, ref ?? "main", clean)
        return entries.map((entry) => ({
          name: entry.name,
          path: clean ? `${clean}/${entry.name}` : entry.name,
          type: mapEntryType(entry.type),
          size: entry.size ?? 0,
        }))
      } finally {
        disposeHandle(handle)
      }
    },

    readFile: async ({ repo, path, ref, startLine, endLine }) => {
      const name = resolveName(repo)
      if (!name) {
        if (options.fallback) return options.fallback.readFile({ repo, path, ref, startLine, endLine })
        throw new Error(`Repository ${repo} is not mapped in Cloudflare Artifacts.`)
      }
      const handle = await withRetry(() => options.artifacts.get(name))
      try {
        const clean = normalizePath(path)
        const targetRef = ref ?? "main"
        if (!handle.readFile) throw new Error("Artifacts binding does not support readFile.")
        const blob = await handle.readFile({ ref: targetRef, path: clean })
        if (!blob) throw new Error(`File not found: ${clean}`)
        const text = await blob.text()
        const lines = text.split("\n")
        const totalLines = lines.length
        const start = Math.max(1, Math.trunc(startLine ?? 1))
        const end = Math.min(totalLines, Math.trunc(endLine ?? Math.min(totalLines, start + 249)))
        const content = start > totalLines ? "" : lines.slice(start - 1, end).join("\n")
        const commits = handle.log ? await handle.log({ ref: targetRef, limit: 1 }) : []
        return {
          path: clean,
          sha: commits[0]?.hash ?? targetRef,
          ref,
          totalLines,
          startLine: start,
          endLine: Math.max(start, end),
          content,
        }
      } finally {
        disposeHandle(handle)
      }
    },

    searchCode: async ({ repo, query, perPage }) => {
      if (options.fallback) return options.fallback.searchCode({ repo, query, perPage })
      const name = resolveName(repo)
      if (!name) throw new Error(`Repository ${repo} is not mapped in Cloudflare Artifacts.`)
      const handle = await withRetry(() => options.artifacts.get(name))
      try {
        if (!handle.readTree || !handle.readFile) return []
        const listing = await handle.readTree({ ref: "main", path: "", recursive: true, limit: 500 })
        const entries = listing && "treeHash" in listing ? listing.entries : []
        const needle = query.trim().toLowerCase()
        if (!needle) return []
        const cap = Math.min(50, Math.max(1, perPage ?? 20))
        const hits: Array<GitHubRepoRead.CodeSearchHit> = []
        for (const entry of entries) {
          if (hits.length >= cap) break
          if (entry.type !== "blob" && entry.type !== "exec") continue
          if ((entry.size ?? 0) > 128_000) continue
          const blob = await handle.readFile({ ref: "main", path: entry.name })
          if (!blob) continue
          const text = await blob.text()
          if (text.toLowerCase().includes(needle)) {
            hits.push({
              path: entry.name,
              sha: entry.hash,
              url: `${baseUrl}/code/${encodeURIComponent(name)}?path=${encodeURIComponent(entry.name)}`,
            })
          }
        }
        return hits
      } finally {
        disposeHandle(handle)
      }
    },

    listPullRequests: async ({ repo, state, perPage }) => {
      if (options.fallback) return options.fallback.listPullRequests({ repo, state, perPage })
      const name = resolveName(repo)
      if (!name) throw new Error(`Repository ${repo} is not mapped in Cloudflare Artifacts.`)
      const handle = await withRetry(() => options.artifacts.get(name))
      try {
        const commits = handle.log ? await handle.log({ ref: "main", limit: perPage ?? 20 }) : []
        return commits.map((commit, idx) => ({
          number: idx + 1,
          title: commit.message.split("\n")[0] ?? commit.hash.slice(0, 12),
          state: "merged",
          draft: false,
          headBranch: "main",
          baseBranch: "main",
          author: commit.author.name,
          url: `${baseUrl}/changes/${commit.hash}`,
        }))
      } finally {
        disposeHandle(handle)
      }
    },
  }
}
