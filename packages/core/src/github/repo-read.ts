export * as GitHubRepoRead from "./repo-read.js"

import type { GitHub } from "@bwf/schema/github"
import { Schema } from "effect"
import { GitHubApp } from "./app.js"

const API = "https://api.github.com"
const TOKEN_REFRESH_BUFFER_MS = 60_000

export interface ReaderOptions {
  readonly credentials?: GitHubApp.Credentials
  readonly resolveToken?: (repo: GitHub.RepositoryName) => Promise<string>
  readonly fetch?: typeof fetch
  readonly now?: () => number
}

export interface DirectoryEntry {
  readonly name: string
  readonly path: string
  readonly type: "file" | "dir" | "symlink" | "submodule"
  readonly size: number
}

export interface FileSlice {
  readonly path: string
  readonly sha: string
  readonly ref?: string
  readonly totalLines: number
  readonly startLine: number
  readonly endLine: number
  readonly content: string
}

export interface CodeSearchHit {
  readonly path: string
  readonly sha: string
  readonly url: string
}

export interface PullRequestSummary {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly draft: boolean
  readonly headBranch: string
  readonly baseBranch: string
  readonly author: string
  readonly url: string
}

export interface Reader {
  readonly listFiles: (input: {
    readonly repo: GitHub.RepositoryName
    readonly path?: string
    readonly ref?: string
  }) => Promise<ReadonlyArray<DirectoryEntry>>
  readonly readFile: (input: {
    readonly repo: GitHub.RepositoryName
    readonly path: string
    readonly ref?: string
    readonly startLine?: number
    readonly endLine?: number
  }) => Promise<FileSlice>
  readonly searchCode: (input: {
    readonly repo: GitHub.RepositoryName
    readonly query: string
    readonly perPage?: number
    readonly page?: number
  }) => Promise<ReadonlyArray<CodeSearchHit>>
  readonly listPullRequests: (input: {
    readonly repo: GitHub.RepositoryName
    readonly state?: "open" | "closed" | "all"
    readonly perPage?: number
    readonly page?: number
  }) => Promise<ReadonlyArray<PullRequestSummary>>
}

const DirectoryEntrySchema = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.Literals(["file", "dir", "symlink", "submodule"]),
  size: Schema.Number,
})

const FileContentSchema = Schema.Struct({
  type: Schema.Literal("file"),
  path: Schema.String,
  sha: Schema.String,
  encoding: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
})

const CodeSearchResponseSchema = Schema.Struct({
  total_count: Schema.optional(Schema.Number),
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      sha: Schema.String,
      html_url: Schema.String,
    }),
  ),
})

const PullRequestSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  state: Schema.String,
  draft: Schema.optional(Schema.Boolean),
  html_url: Schema.String,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
})

const decodeDirectory = Schema.decodeUnknownSync(Schema.Array(DirectoryEntrySchema))
const decodeFile = Schema.decodeUnknownSync(FileContentSchema)
const decodeSearch = Schema.decodeUnknownSync(CodeSearchResponseSchema)
const decodePullRequests = Schema.decodeUnknownSync(Schema.Array(PullRequestSchema))

/**
 * Read-only GitHub App API client for the container-less Project Coordinator.
 * Mints and caches per-installation tokens in memory so repo reads stay fast without waking sandboxes.
 */
export function createReader(options: ReaderOptions): Reader {
  const fetcher = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const installations = new Map<string, GitHub.InstallationID>()
  const tokens = new Map<GitHub.InstallationID, { readonly token: string; readonly expiresAt: number }>()

  async function resolveToken(repo: GitHub.RepositoryName): Promise<string> {
    if (options.resolveToken) return options.resolveToken(repo)
    if (!options.credentials) {
      throw new Error("GitHub App credentials are not configured on this server.")
    }
    const cachedInstallation = installations.get(repo)
    const installationID = cachedInstallation ?? (await GitHubApp.repositoryInstallation(options.credentials, repo))
    if (installationID === undefined) {
      throw new Error(`GitHub App has no installation with access to ${repo}.`)
    }
    installations.set(repo, installationID)

    const cached = tokens.get(installationID)
    if (cached && cached.expiresAt - now() > TOKEN_REFRESH_BUFFER_MS) {
      return cached.token
    }
    const fresh = await GitHubApp.installationToken(options.credentials, installationID)
    tokens.set(installationID, fresh)
    return fresh.token
  }

  async function requestJson<T>(
    repo: GitHub.RepositoryName,
    pathname: string,
    decode: (raw: unknown) => T,
  ): Promise<T> {
    const token = await resolveToken(repo)
    const response = await fetcher(`${API}${pathname}`, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `token ${token}`,
        "user-agent": "build-with-friends",
        "x-github-api-version": "2022-11-28",
      },
    })
    if (!response.ok) {
      throw new Error(`GitHub API ${pathname} failed (${response.status}).`)
    }
    return decode(await response.json())
  }

  return {
    listFiles: async ({ repo, path = "", ref }) => {
      const cleanPath = normalizeRepoPath(path)
      const encodedPath = cleanPath ? `/${encodeRepoPath(cleanPath)}` : ""
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
      return requestJson(repo, `/repos/${repo}/contents${encodedPath}${query}`, (raw) => {
        if (!Array.isArray(raw)) {
          const single = decodeFile(raw)
          return [{ name: single.path.split("/").pop() ?? single.path, path: single.path, type: "file", size: 0 }]
        }
        return decodeDirectory(raw)
      })
    },

    readFile: async ({ repo, path, ref, startLine, endLine }) => {
      const cleanPath = normalizeRepoPath(path)
      if (!cleanPath) {
        throw new Error("File path must not be empty.")
      }
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
      const file = await requestJson(repo, `/repos/${repo}/contents/${encodeRepoPath(cleanPath)}${query}`, (raw) => {
        if (Array.isArray(raw)) {
          throw new Error(`Path "${cleanPath}" is a directory, not a file.`)
        }
        return decodeFile(raw)
      })
      const text = file.encoding === "base64" && file.content ? decodeBase64Utf8(file.content) : (file.content ?? "")
      const lines = text.split("\n")
      const from = Math.max(1, startLine ?? 1)
      const to = Math.min(lines.length, endLine ?? lines.length)
      return {
        path: file.path,
        sha: file.sha,
        ...(ref === undefined ? null : { ref }),
        totalLines: lines.length,
        startLine: from,
        endLine: to,
        content: lines.slice(from - 1, to).join("\n"),
      }
    },

    searchCode: async ({ repo, query, perPage = 100, page }) => {
      const q = encodeURIComponent(`${query} repo:${repo}`)
      const count = Math.min(Math.max(1, Math.floor(perPage)), 100)
      const results: Array<CodeSearchHit> = []
      const startPage = page === undefined ? 1 : Math.max(1, Math.floor(page))
      for (let current = startPage; ; current++) {
        const pageParam = page === undefined && current === 1 ? "" : `&page=${current}`
        const decoded = await requestJson(repo, `/search/code?q=${q}&per_page=${count}${pageParam}`, decodeSearch)
        results.push(
          ...decoded.items.map((item) => ({
            path: item.path,
            sha: item.sha,
            url: item.html_url,
          })),
        )
        if (
          page !== undefined ||
          decoded.items.length < count ||
          (decoded.total_count !== undefined && results.length >= decoded.total_count) ||
          results.length >= 1000
        ) {
          return results
        }
      }
    },

    listPullRequests: async ({ repo, state = "open", perPage = 100, page }) => {
      const count = Math.min(Math.max(1, Math.floor(perPage)), 100)
      const results: Array<PullRequestSummary> = []
      const startPage = page === undefined ? 1 : Math.max(1, Math.floor(page))
      for (let current = startPage; ; current++) {
        const pageParam = page === undefined && current === 1 ? "" : `&page=${current}`
        const batch = await requestJson(
          repo,
          `/repos/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=${count}${pageParam}`,
          decodePullRequests,
        )
        results.push(
          ...batch.map((pr) => ({
            number: pr.number,
            title: pr.title,
            state: pr.state,
            draft: pr.draft ?? false,
            headBranch: pr.head.ref,
            baseBranch: pr.base.ref,
            author: pr.user?.login ?? "unknown",
            url: pr.html_url,
          })),
        )
        if (page !== undefined || batch.length < count) {
          return results
        }
      }
    },
  }
}

function normalizeRepoPath(input: string): string {
  return input.replace(/^\/+/u, "").replace(/\/+$/u, "")
}

function encodeRepoPath(cleanPath: string): string {
  return cleanPath.split("/").map(encodeURIComponent).join("/")
}

function decodeBase64Utf8(encoded: string): string {
  const binary = atob(encoded.replaceAll(/\s+/gu, ""))
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}
