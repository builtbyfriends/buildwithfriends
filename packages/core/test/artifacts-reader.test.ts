import { describe, expect, test } from "bun:test"
import { Artifacts } from "@bwf/core/changes/artifacts"
import { GitHub } from "@bwf/schema/github"

describe("Artifacts.createRepoReader (direct edge reads)", () => {
  test("reads trees, slices files, searches code, and reads commit history directly via Artifacts binding", async () => {
    const disposed: Array<string> = []
    const files = new Map<string, string>([
      ["README.md", "line 1\nline 2\nline 3\nline 4"],
      ["src/main.ts", 'export function greet() {\n  return "hello artifacts"\n}\n'],
    ])
    const mockArtifacts: Artifacts.ArtifactsNamespace = {
      get: async (name) => ({
        info: async () => ({
          name,
          remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git`,
          defaultBranch: "main",
        }),
        fork: async (forkName) => ({
          name: forkName,
          remote: `https://bbf.artifacts.cloudflare.net/bbf/${forkName}.git`,
        }),
        createToken: async (scope) => ({
          plaintext: `tok_${name}_${scope}?expires=1999999999`,
          expiresAt: "2033-05-18T03:33:19.000Z",
        }),
        readTree: async (opts) => {
          const dir = typeof opts === "object" && opts?.path ? opts.path : ""
          if (dir === "src") {
            return {
              treeHash: "11".repeat(20),
              truncated: false,
              entries: [{ name: "main.ts", mode: "100644", hash: "22".repeat(20), type: "blob", size: 55 }],
            }
          }
          if (typeof opts === "object" && opts?.recursive) {
            return {
              treeHash: "00".repeat(20),
              truncated: false,
              entries: [
                { name: "README.md", mode: "100644", hash: "33".repeat(20), type: "blob", size: 28 },
                { name: "src/main.ts", mode: "100644", hash: "22".repeat(20), type: "blob", size: 55 },
              ],
            }
          }
          return {
            treeHash: "00".repeat(20),
            truncated: false,
            entries: [
              { name: "src", mode: "040000", hash: "11".repeat(20), type: "tree" },
              { name: "README.md", mode: "100644", hash: "33".repeat(20), type: "blob", size: 28 },
            ],
          }
        },
        readFile: async ({ path }) => {
          const content = files.get(path)
          return content !== undefined ? new Blob([content], { type: "text/plain" }) : null
        },
        log: async () => [
          {
            hash: "aa".repeat(20),
            treeHash: "00".repeat(20),
            message: "feat: initial edge commit\n\nBody text",
            author: { name: "Zack", email: "zack@bwf.dev" },
            committer: { name: "Zack", email: "zack@bwf.dev" },
            parents: [],
            authoredAt: 1_700_000_000,
            committedAt: 1_700_000_000,
          },
        ],
        [Symbol.dispose]: () => {
          disposed.push(name)
        },
      }),
      create: async (name) => ({
        name,
        remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git`,
      }),
    }

    const repo = GitHub.RepositoryName.make("builtbyfriends/buildwithfriends")
    const reader = Artifacts.createRepoReader({
      artifacts: mockArtifacts,
      repoMap: new Map([[repo, "bwf"]]),
      hubUrl: "https://braid.buildwithfriends.dev",
    })

    expect(await reader.listFiles({ repo })).toEqual([
      { name: "src", path: "src", type: "dir", size: 0 },
      { name: "README.md", path: "README.md", type: "file", size: 28 },
    ])
    expect(await reader.listFiles({ repo, path: "src" })).toEqual([
      { name: "main.ts", path: "src/main.ts", type: "file", size: 55 },
    ])
    expect(await reader.readFile({ repo, path: "README.md", startLine: 2, endLine: 3 })).toMatchObject({
      path: "README.md",
      sha: "aa".repeat(20),
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      content: "line 2\nline 3",
    })
    expect(await reader.searchCode({ repo, query: "hello artifacts" })).toEqual([
      {
        path: "src/main.ts",
        sha: "22".repeat(20),
        url: "https://braid.buildwithfriends.dev/code/bwf?path=src%2Fmain.ts",
      },
    ])
    expect(await reader.listPullRequests({ repo })).toMatchObject([
      {
        title: "feat: initial edge commit",
        author: "Zack",
        url: `https://braid.buildwithfriends.dev/changes/${"aa".repeat(20)}`,
      },
    ])
    // Every capability handle was cleanly disposed
    expect(disposed.length).toBe(5)
  })
})
