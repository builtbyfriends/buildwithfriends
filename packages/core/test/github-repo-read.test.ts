import { describe, expect, test } from "bun:test"
import { GitHubRepoRead } from "@bwf/core/github/repo-read"
import { GitHub } from "@bwf/schema/github"

const REPO = GitHub.RepositoryName.make("builtbyfriends/buildwithfriends")

function stubFetch(routes: Record<string, { readonly status?: number; readonly body: unknown }>): {
  readonly calls: Array<{ readonly url: string; readonly auth: string | null }>
  readonly fetch: typeof fetch
} {
  const calls: Array<{ readonly url: string; readonly auth: string | null }> = []
  const fetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
      const headers = new Headers(init?.headers)
      calls.push({ url, auth: headers.get("authorization") })
      const key = url.replace("https://api.github.com", "")
      const match = routes[key]
      if (!match) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
      return new Response(JSON.stringify(match.body), {
        status: match.status ?? 200,
        headers: { "content-type": "application/json" },
      })
    },
    { preconnect: fetch.preconnect },
  )
  return { calls, fetch: fetcher }
}

describe("GitHubRepoRead", () => {
  test("lists directory entries and encodes path segments and refs", async () => {
    const stub = stubFetch({
      "/repos/builtbyfriends/buildwithfriends/contents/packages/bwf-core?ref=dev": {
        body: [
          { name: "package.json", path: "packages/bwf-core/package.json", type: "file", size: 412 },
          { name: "src", path: "packages/bwf-core/src", type: "dir", size: 0 },
        ],
      },
    })
    const reader = GitHubRepoRead.createReader({
      resolveToken: async () => "ghs_test_token",
      fetch: stub.fetch,
    })

    const entries = await reader.listFiles({ repo: REPO, path: "/packages/bwf-core/", ref: "dev" })
    expect(entries).toEqual([
      { name: "package.json", path: "packages/bwf-core/package.json", type: "file", size: 412 },
      { name: "src", path: "packages/bwf-core/src", type: "dir", size: 0 },
    ])
    expect(stub.calls[0]?.auth).toBe("token ghs_test_token")
  })

  test("reads and slices base64 UTF-8 files without waking a sandbox", async () => {
    const rawText = ["line 1", "line 2 — café", "line 3", "line 4"].join("\n")
    const bytes = new TextEncoder().encode(rawText)
    const encoded = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    const stub = stubFetch({
      "/repos/builtbyfriends/buildwithfriends/contents/README.md": {
        body: {
          type: "file",
          path: "README.md",
          sha: "abc1234",
          encoding: "base64",
          content: `${encoded.slice(0, 12)}\n${encoded.slice(12)}`,
        },
      },
    })
    const reader = GitHubRepoRead.createReader({
      resolveToken: async () => "ghs_test_token",
      fetch: stub.fetch,
    })

    const slice = await reader.readFile({ repo: REPO, path: "README.md", startLine: 2, endLine: 3 })
    expect(slice).toEqual({
      path: "README.md",
      sha: "abc1234",
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      content: "line 2 — café\nline 3",
    })
  })

  test("searches code and lists pull requests", async () => {
    const stub = stubFetch({
      "/search/code?q=TenantOpenCodeDO%20repo%3Abuiltbyfriends%2Fbuildwithfriends&per_page=5": {
        body: {
          items: [
            {
              path: "services/tenant-opencode/src/index.ts",
              sha: "deadbeef",
              html_url:
                "https://github.com/builtbyfriends/buildwithfriends/blob/dev/services/tenant-opencode/src/index.ts",
            },
          ],
        },
      },
      "/repos/builtbyfriends/buildwithfriends/pulls?state=open&per_page=10": {
        body: [
          {
            number: 65,
            title: "feat(coordinator): add project coordinator",
            state: "open",
            draft: false,
            html_url: "https://github.com/builtbyfriends/buildwithfriends/pull/65",
            user: { login: "zack" },
            head: { ref: "project-coordinator" },
            base: { ref: "dev" },
          },
        ],
      },
    })
    const reader = GitHubRepoRead.createReader({
      resolveToken: async () => "ghs_test_token",
      fetch: stub.fetch,
    })

    const hits = await reader.searchCode({ repo: REPO, query: "TenantOpenCodeDO", perPage: 5 })
    expect(hits).toEqual([
      {
        path: "services/tenant-opencode/src/index.ts",
        sha: "deadbeef",
        url: "https://github.com/builtbyfriends/buildwithfriends/blob/dev/services/tenant-opencode/src/index.ts",
      },
    ])

    const prs = await reader.listPullRequests({ repo: REPO, state: "open", perPage: 10 })
    expect(prs).toEqual([
      {
        number: 65,
        title: "feat(coordinator): add project coordinator",
        state: "open",
        draft: false,
        headBranch: "project-coordinator",
        baseBranch: "dev",
        author: "zack",
        url: "https://github.com/builtbyfriends/buildwithfriends/pull/65",
      },
    ])
  })
})
