import { BraidGateCore } from "../src/braid-gate-core.js"
import { handleBraidGateRequest } from "../src/braid-gate-router.js"
import type { ArtifactsNamespace, ArtifactsRepo, BraidGateEnv, R2BucketLike, SqlStorageLike } from "../src/types.js"

interface DurableObjectContextLike {
  readonly storage: {
    readonly sql: SqlStorageLike
    getAlarm(): Promise<number | null>
    setAlarm(at: number): Promise<void>
  }
  getWebSockets(): Array<{ send(msg: string): void }>
}

function createFakeR2(initial: Record<string, string>): R2BucketLike {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    head: async (key: string) => {
      const val = store.get(key)
      return val === undefined ? null : { key, size: val.length, etag: `etag:${key}` }
    },
    get: async (key: string) => {
      const val = store.get(key)
      if (val === undefined) return null
      return { key, size: val.length, etag: `etag:${key}`, text: async () => val }
    },
    put: async (key: string, value: string | ArrayBuffer | ArrayBufferView) => {
      const text = typeof value === "string" ? value : new TextDecoder().decode(value)
      store.set(key, text)
    },
  }
}

function createFakeArtifacts(): ArtifactsNamespace {
  const repos = new Map<string, { remote: string; defaultBranch: string }>([
    ["bwf", { remote: "https://acct.artifacts.cloudflare.net/git/bbf/bwf.git", defaultBranch: "main" }],
  ])
  const makeRepo = (name: string): ArtifactsRepo => ({
    info: async () => {
      const meta = repos.get(name)
      if (!meta) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" })
      return { name, remote: meta.remote, defaultBranch: meta.defaultBranch }
    },
    fork: async (forkName: string) => {
      const remote = `https://acct.artifacts.cloudflare.net/git/bbf/${forkName}.git`
      repos.set(forkName, { remote, defaultBranch: "main" })
      return { name: forkName, remote, defaultBranch: "main", token: `art_v2_${forkName}` }
    },
    createToken: async (scope: "read" | "write", ttl: number) => ({
      plaintext: `art_v2_${scope}_${name}`,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    }),
    [Symbol.dispose]: () => {},
  })
  return {
    get: async (name: string) => {
      if (!repos.has(name)) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" })
      return makeRepo(name)
    },
    create: async (name: string) => {
      const remote = `https://acct.artifacts.cloudflare.net/git/bbf/${name}.git`
      repos.set(name, { remote, defaultBranch: "main" })
      return { name, remote, defaultBranch: "main", token: `art_v2_${name}` }
    },
  }
}

export class BraidGateDO {
  private readonly core: BraidGateCore

  constructor(ctx: DurableObjectContextLike, env: BraidGateEnv) {
    const fullEnv: BraidGateEnv = {
      ...env,
      CANONICAL_REPO: "bwf",
      ARTIFACTS: createFakeArtifacts(),
      PROOF_BUCKET: createFakeR2({ "api.log": "ok" }),
      CONTEXT_BUCKET: createFakeR2({ chat_sha_1: '{"messages":[]}' }),
    }
    this.core = new BraidGateCore(
      ctx.storage.sql,
      fullEnv,
      () => ctx.getWebSockets().map((ws) => ({ send: (msg) => ws.send(msg) })),
      async (delayMs) => {
        const current = await ctx.storage.getAlarm()
        const target = Date.now() + delayMs
        if (current === null || current > target) {
          await ctx.storage.setAlarm(target)
        }
      },
    )
  }

  async alarm(): Promise<void> {
    await this.core.tick()
  }

  fetch(request: Request): Promise<Response> {
    return handleBraidGateRequest(this.core, request)
  }
}

interface DurableObjectIdLike {
  readonly name?: string
}

interface Env {
  readonly BRAID_GATE: {
    idFromName(name: string): DurableObjectIdLike
    get(id: DurableObjectIdLike): { fetch(request: Request): Promise<Response> }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.BRAID_GATE.get(env.BRAID_GATE.idFromName("default"))
    return stub.fetch(request)
  },
}
