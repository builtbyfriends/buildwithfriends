import { describe, expect, test } from "bun:test"
import { Artifacts } from "@bwf/core/changes/artifacts"
import { gitTarget, signGitRequest } from "../src/git-gateway.js"

describe("Artifacts git proxy and fork lifecycle", () => {
  test("recognizes Artifacts git smart-HTTP URLs and distinguishes read vs write", () => {
    const read = gitTarget(
      new URL("https://bbf.artifacts.cloudflare.net/bbf/bwf.git/info/refs?service=git-upload-pack"),
    )
    expect(read).toEqual({ kind: "artifacts", repository: "bwf", auth: "basic", write: false })

    const push = gitTarget(
      new URL("https://bbf.artifacts.cloudflare.net/bbf/task-thr-1.git/info/refs?service=git-receive-pack"),
    )
    expect(push).toEqual({ kind: "artifacts", repository: "task-thr-1", auth: "basic", write: true })

    const receive = gitTarget(new URL("https://bbf.artifacts.cloudflare.net/bbf/task-thr-1.git/git-receive-pack"))
    expect(receive).toEqual({ kind: "artifacts", repository: "task-thr-1", auth: "basic", write: true })
  })

  test("signs authorized Artifacts requests with stripped ?expires= Basic auth and fails closed on read-only writes", async () => {
    const minted: Array<{ readonly repo: string; readonly scope: string }> = []
    let disposedCount = 0
    const mockArtifacts: Artifacts.ArtifactsNamespace = {
      get: async (name) => ({
        info: async () => ({ name, remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git` }),
        fork: async (forkName) => ({
          name: forkName,
          remote: `https://bbf.artifacts.cloudflare.net/bbf/${forkName}.git`,
        }),
        createToken: async (scope = "write") => {
          minted.push({ repo: name, scope })
          return {
            plaintext: `art_${name}_${scope}_secret?expires=1999999999`,
            expiresAt: "2033-05-18T03:33:19.000Z",
          }
        },
        [Symbol.dispose]: () => {
          disposedCount += 1
        },
      }),
      create: async (name) => ({ name, remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git` }),
    }

    const props = {
      installations: [],
      artifactsRepos: [
        { name: "bwf", scope: "read" as const },
        { name: "task-thr-1", scope: "write" as const },
      ],
    }

    // Read on baseline is signed with stripped ?expires= password
    const readReq = await signGitRequest(
      new Request("https://bbf.artifacts.cloudflare.net/bbf/bwf.git/info/refs?service=git-upload-pack"),
      { ARTIFACTS: mockArtifacts },
      props,
    )
    expect(readReq.headers.get("authorization")).toBe(`Basic ${btoa("x-access-token:art_bwf_read_secret")}`)

    // Write on read-only baseline is NOT signed (fails closed)
    const blockedPush = await signGitRequest(
      new Request("https://bbf.artifacts.cloudflare.net/bbf/bwf.git/git-receive-pack", { method: "POST" }),
      { ARTIFACTS: mockArtifacts },
      props,
    )
    expect(blockedPush.headers.get("authorization")).toBeNull()

    // Write on task fork is signed with write token
    const allowedPush = await signGitRequest(
      new Request("https://bbf.artifacts.cloudflare.net/bbf/task-thr-1.git/git-receive-pack", { method: "POST" }),
      { ARTIFACTS: mockArtifacts },
      props,
    )
    expect(allowedPush.headers.get("authorization")).toBe(`Basic ${btoa("x-access-token:art_task-thr-1_write_secret")}`)

    // Unauthorized repo is NOT signed
    const otherRepo = await signGitRequest(
      new Request("https://bbf.artifacts.cloudflare.net/bbf/other-repo.git/info/refs?service=git-upload-pack"),
      { ARTIFACTS: mockArtifacts },
      props,
    )
    expect(otherRepo.headers.get("authorization")).toBeNull()

    expect(minted).toEqual([
      { repo: "bwf", scope: "read" },
      { repo: "task-thr-1", scope: "write" },
    ])
    expect(disposedCount).toBe(2)
  })

  test("ensureFork retries FORK_IN_PROGRESS, reuses ALREADY_EXISTS, and deleteFork ignores NOT_FOUND", async () => {
    let attempts = 0
    const deleted: Array<string> = []
    const mockArtifacts: Artifacts.ArtifactsNamespace = {
      get: async (name) => ({
        info: async () => ({ name, remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git` }),
        fork: async (forkName) => {
          attempts += 1
          if (attempts === 1) throw Object.assign(new Error("busy"), { code: "FORK_IN_PROGRESS", status: 409 })
          if (attempts === 2) throw Object.assign(new Error("exists"), { code: "ALREADY_EXISTS", status: 409 })
          return { name: forkName, remote: `https://bbf.artifacts.cloudflare.net/bbf/${forkName}.git` }
        },
        createToken: async () => ({ plaintext: "tok" }),
      }),
      create: async (name) => ({ name, remote: `https://bbf.artifacts.cloudflare.net/bbf/${name}.git` }),
      delete: async (name) => {
        if (name === "task-missing") throw Object.assign(new Error("missing"), { code: "NOT_FOUND", status: 404 })
        deleted.push(name)
      },
    }

    const ensured = await Artifacts.ensureFork(mockArtifacts, "bwf", "task-retry-1")
    expect(ensured).toEqual({
      forkName: "task-retry-1",
      remote: "https://bbf.artifacts.cloudflare.net/bbf/task-retry-1.git",
    })
    expect(attempts).toBe(2)
    expect(await Artifacts.deleteFork(mockArtifacts, "task-retry-1")).toBe(true)
    expect(await Artifacts.deleteFork(mockArtifacts, "task-missing")).toBe(false)
    expect(deleted).toEqual(["task-retry-1"])
  })
})
