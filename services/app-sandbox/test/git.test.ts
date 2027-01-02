import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"
import { GitHub } from "@bwf/schema/github"
import { gitRepository, gitTarget, signGitRequest } from "../src/git-gateway.js"
import { AppSandboxDO } from "../src/index.js"

const internal = (action: string, body?: unknown) =>
  new Request(`https://sandbox.internal/__bwf_internal__/${action}`, {
    method: "POST",
    headers: { "x-bwf-sandbox-internal": "1", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

function toSqliteBinding(value: unknown): SQLQueryBindings {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
    return value
  }
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return null
}

function fakeSandbox() {
  const db = new Database(":memory:")
  const execs: Array<ReadonlyArray<string>> = []
  const made: Array<string> = []
  const intercepts: Array<{ readonly addr: string; readonly installations: ReadonlyArray<number> }> = []
  const starts: Array<Readonly<Record<string, string>> | undefined> = []
  const bindingInstallations = new WeakMap<Fetcher, ReadonlyArray<number>>()
  let running = false
  const container = {
    get running() {
      return running
    },
    start(options?: { readonly env?: Readonly<Record<string, string>> }) {
      starts.push(options?.env)
      running = true
    },
    async stop() {
      running = false
    },
    async destroy() {
      running = false
    },
    async interceptOutboundHttps(addr: string, binding: Fetcher) {
      intercepts.push({
        addr,
        installations: bindingInstallations.get(binding) ?? [],
      })
    },
    getTcpPort() {
      return {
        fetch: async (request: Request) => {
          const pathname = new URL(request.url).pathname
          if (pathname === "/exec") {
            execs.push((await request.json<{ argv: ReadonlyArray<string> }>()).argv)
            return Response.json({ exitCode: 0, stdout: "", stderr: "" })
          }
          if (pathname === "/fs/mkdir") made.push((await request.json<{ path: string }>()).path)
          if (pathname === "/archive/export") return new Response(new Uint8Array([1, 2, 3]))
          return Response.json({ ok: true })
        },
      }
    },
  }
  const sandbox = new AppSandboxDO({
    id: { toString: () => "sandbox-git" },
    container,
    exports: {
      GitGateway: (options) => {
        const fetcher: Fetcher = {
          fetch: async () => new Response(null),
          connect: () => {
            throw new Error("unused")
          },
        }
        bindingInstallations.set(fetcher, options.props.installations)
        return fetcher
      },
    },
    storage: {
      sql: {
        exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
          const statement = db.query<Row, Array<SQLQueryBindings>>(query)
          const params = bindings.map(toSqliteBinding)
          if (query.trim().toUpperCase().startsWith("SELECT")) {
            return { toArray: () => statement.all(...params) }
          }
          statement.run(...params)
          return { toArray: () => [] }
        },
      },
      transactionSync: (fn) => db.transaction(fn)(),
    },
  })
  return { sandbox, execs, made, intercepts, starts }
}

const clones = (execs: Array<ReadonlyArray<string>>) => execs.filter((argv) => argv[3] === "clone")

describe("git in the sandbox", () => {
  test("routes github.com through the gateway with the tenant's installations and clones the channel's repo once", async () => {
    const fake = fakeSandbox()

    // Configuring a sleeping sandbox only stores the config; nothing starts.
    expect((await fake.sandbox.fetch(internal("git/configure", { installations: [7], repo: "acme/app" }))).status).toBe(
      200,
    )
    expect(fake.starts).toHaveLength(0)

    expect((await fake.sandbox.fetch(internal("ensure"))).status).toBe(200)
    expect(fake.intercepts).toEqual([
      { addr: "github.com", installations: [7] },
      { addr: "api.github.com", installations: [7] },
    ])
    expect(fake.starts[0]?.NODE_EXTRA_CA_CERTS).toBe("/etc/cloudflare/certs/cloudflare-containers-ca.crt")
    expect(fake.starts[0]?.GH_TOKEN).toBe("bwf-git-gateway")
    expect(fake.execs[0]?.join(" ")).toContain("update-ca-certificates")
    expect(clones(fake.execs).map((argv) => argv.slice(4))).toEqual([
      ["/workspace", "https://github.com/acme/app.git", "app"],
    ])

    // After a sleep the files come back from the snapshot: no second clone.
    expect((await fake.sandbox.fetch(internal("suspend"))).status).toBe(200)
    expect((await fake.sandbox.fetch(internal("ensure"))).status).toBe(200)
    expect(fake.starts).toHaveLength(2)
    expect(clones(fake.execs)).toHaveLength(1)

    // A new repo or installation on a running sandbox applies right away.
    expect(
      (await fake.sandbox.fetch(internal("git/configure", { installations: [7, 9], repo: "acme/api" }))).status,
    ).toBe(200)
    expect(fake.intercepts.slice(-2)).toEqual([
      { addr: "github.com", installations: [7, 9] },
      { addr: "api.github.com", installations: [7, 9] },
    ])
    expect(clones(fake.execs).map((argv) => argv[5])).toEqual([
      "https://github.com/acme/app.git",
      "https://github.com/acme/api.git",
    ])
  })

  test("clones again when the container is lost before its first snapshot", async () => {
    const fake = fakeSandbox()
    await fake.sandbox.fetch(internal("git/configure", { installations: [7], repo: "acme/app" }))
    expect((await fake.sandbox.fetch(internal("ensure"))).status).toBe(200)
    expect(clones(fake.execs)).toHaveLength(1)

    // A deploy or crash stops the container without a suspend, so nothing was saved.
    await fake.sandbox.ctx.container?.destroy()
    expect((await fake.sandbox.fetch(internal("ensure"))).status).toBe(200)
    expect(clones(fake.execs)).toHaveLength(2)
  })

  test("works in the channel's own directory, except where files already sit in the root", async () => {
    const ensure = () => internal("ensure", { directory: "/workspace/abc/workspace" })
    const configure = () => internal("git/configure", { installations: [7], repo: "acme/app" })

    const fresh = fakeSandbox()
    await fresh.sandbox.fetch(configure())
    expect((await fresh.sandbox.fetch(ensure())).status).toBe(200)
    expect(fresh.made).toEqual(["/workspace/abc/workspace"])
    expect(clones(fresh.execs).map((argv) => argv[4])).toEqual(["/workspace/abc/workspace"])

    const older = fakeSandbox()
    await older.sandbox.fetch(configure())
    await older.sandbox.fetch(internal("ensure"))
    await older.sandbox.fetch(ensure())
    await older.sandbox.ctx.container?.destroy()
    await older.sandbox.fetch(ensure())
    expect(clones(older.execs).map((argv) => argv[4])).toEqual(["/workspace", "/workspace"])
  })

  test("clones from optional baseBranch and checks out isolated thread branch once", async () => {
    const fake = fakeSandbox()
    expect(
      (
        await fake.sandbox.fetch(
          internal("git/configure", {
            installations: [7],
            repo: "acme/app",
            baseBranch: "dev",
            branch: "bwf/thd_123",
          }),
        )
      ).status,
    ).toBe(200)

    expect((await fake.sandbox.fetch(internal("ensure", { directory: "/workspace/thd/workspace" }))).status).toBe(200)
    expect(clones(fake.execs).map((argv) => argv.slice(4))).toEqual([
      ["/workspace/thd/workspace", "https://github.com/acme/app.git", "app", "dev"],
    ])
    const checkouts = fake.execs.filter((argv) => argv[3] === "checkout")
    expect(checkouts.map((argv) => argv.slice(4))).toEqual([["/workspace/thd/workspace", "app", "bwf/thd_123"]])

    // Re-ensuring after suspend does not re-clone or re-checkout the same branch.
    expect((await fake.sandbox.fetch(internal("suspend"))).status).toBe(200)
    expect((await fake.sandbox.fetch(internal("ensure", { directory: "/workspace/thd/workspace" }))).status).toBe(200)
    expect(clones(fake.execs)).toHaveLength(1)
    expect(fake.execs.filter((argv) => argv[3] === "checkout")).toHaveLength(1)
  })

  test("rejects a malformed git config", async () => {
    const fake = fakeSandbox()
    expect(
      (await fake.sandbox.fetch(internal("git/configure", { installations: [7], repo: "not a repo" }))).status,
    ).toBe(400)
  })

  test("signs only git requests to github.com and repo REST requests to api.github.com, with credentials and installations", async () => {
    expect(gitTarget(new URL("https://github.com/Acme/App.git/info/refs?service=git-upload-pack"))).toEqual({
      kind: "github",
      repository: "acme/app",
      auth: "basic",
      write: false,
    })
    expect(gitTarget(new URL("https://github.com/acme/app/git-receive-pack"))).toEqual({
      kind: "github",
      repository: "acme/app",
      auth: "basic",
      write: true,
    })
    expect(gitTarget(new URL("https://api.github.com/repos/Acme/App/pulls"))).toEqual({
      kind: "github",
      repository: "acme/app",
      auth: "bearer",
      write: false,
    })
    expect(gitTarget(new URL("https://api.github.com/repos/acme/app"))).toEqual({
      kind: "github",
      repository: "acme/app",
      auth: "bearer",
      write: false,
    })
    expect(gitRepository(new URL("https://github.com/acme/app/pulls"))).toBeUndefined()
    expect(gitRepository(new URL("http://github.com/acme/app/info/refs"))).toBeUndefined()
    expect(gitRepository(new URL("http://api.github.com/repos/acme/app/pulls"))).toBeUndefined()
    expect(gitRepository(new URL("https://api.github.com/user"))).toBeUndefined()
    expect(gitRepository(new URL("https://api.github.com/graphql"))).toBeUndefined()
    expect(gitRepository(new URL("https://api.github.com/repos/../app/pulls"))).toBeUndefined()
    expect(gitRepository(new URL("https://evil.example/acme/app/info/refs"))).toBeUndefined()

    const request = new Request("https://github.com/acme/app.git/info/refs?service=git-upload-pack")
    const apiRequest = new Request("https://api.github.com/repos/acme/app/pulls", { method: "POST" })
    const installations = [GitHub.InstallationID.make(7)]
    expect(await signGitRequest(request, {}, { installations })).toBe(request)
    expect(await signGitRequest(apiRequest, {}, { installations })).toBe(apiRequest)
    expect(
      await signGitRequest(request, { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "key" }, { installations: [] }),
    ).toBe(request)
    expect(
      await signGitRequest(apiRequest, { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "key" }, { installations: [] }),
    ).toBe(apiRequest)
  })

  test("signs only for the repositories that the space chose, in the account that they were chosen from", async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)).toBase64()
    const env = {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----`,
    }
    const github = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL) =>
          String(input instanceof Request ? input.url : input).endsWith("/access_tokens")
            ? Response.json({ token: "ghs_chosen", expires_at: "2099-01-01T00:00:00Z" }, { status: 201 })
            : Response.json({ id: 21 }),
        { preconnect: () => undefined },
      ),
    )
    const signs = async (name: string, installation: number) => {
      const request = new Request(`https://github.com/picky/${name}.git/info/refs?service=git-upload-pack`)
      const repositories = [
        {
          installation: GitHub.InstallationID.make(installation),
          name: GitHub.RepositoryName.make("Picky/App"),
        },
      ]
      return (await signGitRequest(request, env, { installations: [], repositories })) !== request
    }
    expect(await signs("app", 21)).toBe(true)
    expect(await signs("secret", 21)).toBe(false)
    expect(await signs("app", 22)).toBe(false)
    github.mockRestore()
  })
})
