import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { GitHubRepoRead } from "@bwf/core/github/repo-read"
import { GitHub } from "@bwf/schema/github"
import { openCassette, scrubHeaders, scrubText } from "./lib/cassette.js"

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/cassettes/${name}.json`, import.meta.url))

describe("HTTP cassettes", () => {
  test("scrubs auth headers and GitHub/Linear/Bearer tokens before writing recordings", () => {
    const cleanedHeaders = scrubHeaders({
      Authorization: "Bearer super_secret_token_123456",
      "Content-Type": "application/json",
      "Set-Cookie": "sid=secret",
      "X-Api-Key": "lin_api_secretkey123456",
    })
    expect(cleanedHeaders).toEqual({ "content-type": "application/json" })
    expect(scrubText("tok=ghs_1234567890abcdef and lin_api_abcdef123456")).toBe(
      "tok=[REDACTED_GITHUB_TOKEN] and [REDACTED_LINEAR_KEY]",
    )
  })

  test("replays GitHub repo-read listFiles, readFile, and listPullRequests without network", async () => {
    const cassette = openCassette(fixture("github-repo-read"))
    const repo = GitHub.RepositoryName.make("builtbyfriends/buildwithfriends")
    const reader = GitHubRepoRead.createReader({
      resolveToken: async () => "ghs_test_only_token",
      fetch: cassette.fetch,
    })

    const files = await reader.listFiles({ repo, path: "packages", ref: "main" })
    expect(files.map((f) => f.path)).toEqual(["packages/core", "packages/schema"])

    const slice = await reader.readFile({ repo, path: "README.md", ref: "main", startLine: 1, endLine: 2 })
    expect(slice.content).toBe("# BWF\nline 2")
    expect(slice.totalLines).toBe(4)

    const prs = await reader.listPullRequests({ repo, state: "open", perPage: 10, page: 1 })
    expect(prs).toHaveLength(1)
    expect(prs[0]).toMatchObject({ number: 42, headBranch: "tear-ci-dos", baseBranch: "main" })
    cassette.finish()
  })
})
