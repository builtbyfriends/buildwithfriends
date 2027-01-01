import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { AuthSubjects } from "@bwf/db/auth/subjects"
import type { SocialEngine } from "@bwf/core/social/engine"
import { User } from "@bwf/schema/user"
import type { ExecutionContext } from "@cloudflare/workers-types"
import { issuer } from "@openauthjs/openauth"
import { MemoryStorage } from "@openauthjs/openauth/storage/memory"
import { Schema } from "effect"
import { EmailCodeDO, emailCodes } from "../src/email-code-do.js"
import type { EmailCodeId, EmailCodeNamespace } from "../src/email-code-do.js"
import { EmailProvider } from "../src/email-provider.js"
import auth from "../src/index.js"
import type { AuthEnv } from "../src/index.js"
import { issuerStorage } from "../src/storage.js"
import type { AuthKVNamespace, KVJsonObject, KVJsonValue } from "../src/storage.js"

const ORIGIN = "https://auth.bwf.example"
const REDIRECT = "http://127.0.0.1:43123/callback"

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new Error(`Unsupported SQLite binding type: ${typeof value}`)
}

function sqliteAdapter(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const rows = db.query<Row, Array<SQLQueryBindings>>(query).all(...bindings.map(toSqlBinding))
      return { toArray: () => rows }
    },
  }
}

function makeNamespace(): EmailCodeNamespace {
  const objects = new Map<string, EmailCodeDO>()
  return {
    idFromName: (name) => name,
    get: (id: EmailCodeId) => {
      const key = id.toString()
      const object =
        objects.get(key) ??
        new EmailCodeDO({ storage: { sql: sqliteAdapter(), setAlarm: async () => {}, deleteAll: async () => {} } })
      objects.set(key, object)
      return object
    },
  }
}

function makeServer(options: { readonly failing?: boolean } = {}) {
  const mail: Array<{ readonly to: string; readonly code: string; readonly locale: string }> = []
  const app = issuer({
    storage: MemoryStorage(),
    subjects: AuthSubjects.subjects,
    providers: {
      email: EmailProvider({
        enabled: true,
        codes: emailCodes(makeNamespace()),
        send: async (input) => {
          if (options.failing) throw new Error("mail is down")
          mail.push(input)
        },
      }),
    },
    allow: async () => true,
    success: async (ctx, value) =>
      ctx.subject("user", {
        userID: User.ID.make("usr_alice1"),
        email: value.email,
        name: value.name ?? "none",
      }),
  })
  return { app, mail, lastCode: () => mail.at(-1)!.code }
}

type Server = ReturnType<typeof makeServer>

/** One signed-out app: it keeps cookies, and does not follow redirects. */
function makeClient(server: Server, address = "203.0.113.7") {
  const cookies = new Map<string, string>()
  const send = async (path: string, body?: unknown) => {
    const response = await server.app.request(`${ORIGIN}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "cf-connecting-ip": address,
        cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    response.headers.getSetCookie().forEach((cookie) => {
      const [pair = ""] = cookie.split(";")
      cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1))
    })
    return response
  }
  return {
    send,
    start: () =>
      send(
        `/authorize?${new URLSearchParams({ provider: "email", client_id: "bwf-desktop", response_type: "code", redirect_uri: REDIRECT, state: "s1" })}`,
      ),
  }
}

const errorOf = async (response: Response) => (await response.json<{ error: string }>()).error
const wrongFor = (code: string) => (code === "000000" ? "000001" : "000000")
const decodeTokenClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      properties: Schema.Struct({
        email: Schema.String,
        name: Schema.String,
      }),
    }),
  ),
)

describe("sign in with an emailed code", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  test("sends a code and trades it for tokens", async () => {
    const server = makeServer()
    const client = makeClient(server)
    expect((await client.start()).headers.get("location")).toBe("/email/authorize")
    expect((await client.send("/email/code", { email: " Alice@BWF.example " })).status).toBe(200)
    expect(server.mail).toEqual([{ to: "alice@bwf.example", code: expect.stringMatching(/^\d{6}$/), locale: "en" }])

    const wrong = await client.send("/email/verify", { code: wrongFor(server.lastCode()) })
    expect(wrong.status).toBe(400)
    expect(await errorOf(wrong)).toBe("wrong_code")

    const verified = await client.send("/email/verify", { code: server.lastCode(), name: " Alice " })
    expect(verified.status).toBe(302)
    const location = new URL(verified.headers.get("location")!)
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get("state")).toBe("s1")

    const token = await server.app.request(`${ORIGIN}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id: "bwf-desktop",
      }),
    })
    const tokens = await token.json<{ access_token: string }>()
    const payload = (tokens.access_token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/")
    const claims = decodeTokenClaims(atob(payload))
    expect(claims.properties).toMatchObject({ email: "alice@bwf.example", name: "Alice" })
  })

  test("a used code, an old code and a code guessed wrong five times stop working", async () => {
    const server = makeServer()
    const client = makeClient(server)
    await client.start()

    await client.send("/email/code", { email: "a@bwf.example" })
    const used = makeClient(server)
    await used.start()
    await used.send("/email/code", { email: "a@bwf.example" })
    const usedCode = server.lastCode()
    expect((await used.send("/email/verify", { code: usedCode })).status).toBe(302)
    expect(await errorOf(await used.send("/email/verify", { code: usedCode }))).toBe("expired_code")

    await client.send("/email/code", { email: "a@bwf.example" })
    jest.setSystemTime(Date.now() + 10 * 60 * 1000)
    expect(await errorOf(await client.send("/email/verify", { code: server.lastCode() }))).toBe("expired_code")

    await client.send("/email/code", { email: "a@bwf.example" })
    const guesses = await Promise.all(
      Array.from({ length: 5 }, () => client.send("/email/verify", { code: wrongFor(server.lastCode()) })),
    )
    // Sent in parallel they are answered in any order, but only one of them can be the fifth.
    expect((await Promise.all(guesses.map(errorOf))).toSorted()).toEqual([
      "expired_code",
      "wrong_code",
      "wrong_code",
      "wrong_code",
      "wrong_code",
    ])
    expect(await errorOf(await client.send("/email/verify", { code: server.lastCode() }))).toBe("expired_code")
  })

  test("a code works only for the app that asked for it, and others asking don't void it", async () => {
    const server = makeServer()
    const owner = makeClient(server)
    await owner.start()
    await owner.send("/email/code", { email: "a@bwf.example" })
    const code = server.lastCode()

    const other = makeClient(server, "198.51.100.1")
    await other.start()
    expect(await errorOf(await other.send("/email/verify", { code }))).toBe("expired_code")
    await other.send("/email/code", { email: "a@bwf.example" })

    expect((await owner.send("/email/verify", { code })).status).toBe(302)
  })

  test("limits codes per address and per network, until an hour has passed", async () => {
    const server = makeServer()
    const client = makeClient(server)
    await client.start()
    const ask = async (email: string) => (await client.send("/email/code", { email })).status
    for (const _ of Array.from({ length: 5 })) expect(await ask("a@bwf.example")).toBe(200)
    expect(await ask("a@bwf.example")).toBe(429)
    for (const index of Array.from({ length: 14 }, (_, at) => at)) expect(await ask(`b${index}@bwf.example`)).toBe(200)
    expect(await ask("c@bwf.example")).toBe(429)
    expect(server.mail).toHaveLength(19)

    jest.setSystemTime(Date.now() + 60 * 60 * 1000)
    expect(await ask("a@bwf.example")).toBe(200)
  })

  test("refuses what is not one address, and says when the email failed", async () => {
    const server = makeServer({ failing: true })
    const client = makeClient(server)
    await client.start()
    for (const email of ["", "alice", "a@b", "a@b.c, d@e.f", "a@b.c\nBcc: d@e.f", 5, null])
      expect(await errorOf(await client.send("/email/code", { email }))).toBe("invalid_email")
    const failed = await client.send("/email/code", { email: "a@bwf.example" })
    expect(failed.status).toBe(502)
    expect(await errorOf(failed)).toBe("email_failed")
  })
})

const testExecutionContext: Pick<ExecutionContext, "waitUntil" | "passThroughOnException" | "props"> = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
}

const makeWorkerEnv = (flags: string, reads: number[] = []): AuthEnv => ({
  BWF_FLAGS: flags,
  APP_DOMAIN: "app.bwf.example",
  AUTH_STORAGE: makeKV(reads),
  HYPERDRIVE: { connectionString: "" },
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "test",
  EMAIL_CODE: makeNamespace(),
  EMAIL: { send: async () => {} },
})

const getWorker = (env: AuthEnv, path: string) => auth.fetch(new Request(`${ORIGIN}${path}`), env, testExecutionContext)

describe("the worker", () => {
  const authorize = `/authorize?${new URLSearchParams({ client_id: "bwf-desktop", response_type: "code", redirect_uri: REDIRECT })}`

  test("loads all issuer key pages in bounded bulk reads, preserving order and prefix", async () => {
    const reads: number[] = []
    const storage = issuerStorage(makeWorkerEnv("tenants", reads).AUTH_STORAGE)
    const keys = Array.from({ length: 155 }, (_, i) => ["signing:key", `key-${i}`])
    await Promise.all(keys.map((key) => storage.set(key, { id: key[1] })))
    await storage.set(["signing:key-other", "other"], { id: "other" })
    const entries = await Array.fromAsync(storage.scan(["signing:key"]))
    expect(entries).toEqual(keys.map((key) => [key, { id: key[1] }]))
    expect(reads).toEqual([100, 55])
  })

  test("still sends an app that names no provider to Google, with its sign-in state", async () => {
    for (const flags of ["", "email-sign-in"]) {
      const response = await getWorker(makeWorkerEnv(flags), authorize)
      expect(response.status).toBe(302)
      expect(response.headers.get("location")).toBe("/google/authorize")
      expect(response.headers.get("set-cookie")).toContain("authorization=")
    }
  })

  test("has no email routes until the flag is on", async () => {
    expect((await getWorker(makeWorkerEnv(""), "/email/authorize")).status).toBe(404)
    expect((await getWorker(makeWorkerEnv("email-sign-in"), "/email/authorize")).status).toBe(200)
  })
})

function isKVJsonValue(value: unknown): value is KVJsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true
  }
  if (Array.isArray(value)) return value.every(isKVJsonValue)
  if (typeof value === "object") return Object.values(value).every(isKVJsonValue)
  return false
}

function parseKVObject(raw: string | undefined): KVJsonObject | null {
  if (raw === undefined) return null
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const out: Record<string, KVJsonValue> = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (isKVJsonValue(v)) out[k] = v
  }
  return out
}

function makeKV(reads: number[]): AuthKVNamespace {
  const entries = new Map<string, string>()
  async function get(key: string, type: "json"): Promise<KVJsonObject | null>
  async function get(keys: Array<string>, type: "json"): Promise<Map<string, KVJsonObject | null>>
  async function get(
    key: string | Array<string>,
    _type: "json",
  ): Promise<KVJsonObject | null | Map<string, KVJsonObject | null>> {
    if (typeof key === "string") return parseKVObject(entries.get(key))
    reads.push(key.length)
    return new Map(key.map((name) => [name, parseKVObject(entries.get(name))]))
  }
  return {
    get,
    put: async (key: string, value: string) => {
      entries.set(key, value)
    },
    delete: async (key: string) => {
      entries.delete(key)
    },
    list: async (options?: { prefix?: string; cursor?: string; limit?: number }) => {
      const prefix = options?.prefix ?? ""
      const names = Array.from(entries.keys()).filter((name) => name.startsWith(prefix))
      const start = Number(options?.cursor ?? 0)
      const end = start + (options?.limit ?? 1000)
      return {
        keys: names.slice(start, end).map((name) => ({ name })),
        list_complete: end >= names.length,
        cursor: String(end),
      }
    },
  }
}
