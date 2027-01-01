import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { Change } from "@bwf/schema/change"
import { GitHub } from "@bwf/schema/github"
import { Effect } from "effect"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Core Braid & GitHubApp security regressions", () => {
  test("H3: askGate sets redirect: 'manual' to prevent open redirect token leakage", async () => {
    const gateInits: RequestInit[] = []
    const sha = "a".repeat(40)
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith("https://gate.example")) {
        gateInits.push(init ?? {})
        return new Response("Not Found", { status: 404 })
      }
      if (url.endsWith("/api/get_change")) {
        return Response.json({
          id: "chg_1",
          repo: "bwf",
          title: "Test",
          state: "admitted",
          agent: "opencode",
          author: "zack",
          commit: sha,
          branch: "main",
          landed_at: 1_700_000_000_000,
          added: 1,
          removed: 0,
          files: 1,
          body: "",
          commits: [],
          checks: [],
          diff: "",
          guide: [],
          findings: [],
          notes: [],
          transcript: "",
        })
      }
      if (url.endsWith("/api/list_changes")) return Response.json([])
      if (url.endsWith("/api/list_runs")) return Response.json({ runs: [], locks: [] })
      return new Response("Not Found", { status: 404 })
    }
    globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect })

    const client = Braid.make({
      url: "https://braid.example",
      key: "braid-key",
      gate: {
        url: "https://gate.example",
        key: "gate-key",
        repo: GitHub.RepositoryName.make("acme/bwf"),
        showsChats: false,
      },
    })
    const repo = { name: "bwf", fullName: GitHub.RepositoryName.make("acme/bwf") }
    await Effect.runPromise(client.change([repo], Change.ID.make("chg_1")))

    expect(gateInits.length).toBeGreaterThan(0)
    for (const init of gateInits) {
      expect(init.redirect).toBe("manual")
    }
  })

  test("M2: GitHubApp.installationToken scopes repositories and permissions when provided", async () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    let seenBody: string | undefined
    const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenBody = typeof init?.body === "string" ? init.body : undefined
      return Response.json({ token: "ghs_scoped", expires_at: "2027-01-01T00:00:00Z" }, { status: 201 })
    }
    globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect })

    const minted = await GitHubApp.installationToken({ appID: "12345", privateKey }, GitHub.InstallationID.make(99), {
      repositories: ["buildwithfriends"],
      permissions: { contents: "write" },
    })
    expect(minted.token).toBe("ghs_scoped")
    expect(seenBody).toBeDefined()
    expect(JSON.parse(seenBody ?? "{}")).toEqual({
      repositories: ["buildwithfriends"],
      permissions: { contents: "write" },
    })
  })
})
