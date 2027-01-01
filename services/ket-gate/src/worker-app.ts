import { Option, Schema } from "effect"
import { Hono } from "hono"
import type { KetGateEnv } from "./types.js"

const decodeQueueRepoName = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.optional(Schema.Struct({ repoName: Schema.optional(Schema.String) })),
  }),
)

const app = new Hono<{ Bindings: KetGateEnv }>()

/** What the read-only gateway token opens. */
const READABLE = /^\/(?:landings|landings\/[0-9a-f]{40})$/
const SAFE_REPO_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

type TimingSafeSubtle = SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean
}

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ])
  const subtle: TimingSafeSubtle = crypto.subtle
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(da, db)
  }
  const ab = new Uint8Array(da)
  const bb = new Uint8Array(db)
  let diff = 0
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i]
  }
  return diff === 0
}

export function resolveAllowedRepo(requested: string | undefined, env: KetGateEnv): string | null {
  const canonical = env.CANONICAL_REPO?.trim() || "bwf"
  const candidate = requested?.trim() || canonical
  if (!SAFE_REPO_KEY_RE.test(candidate)) return null
  const allowed = new Set<string>([canonical])
  const allowedRepos = env.KET_ALLOWED_REPOS?.trim()
  if (allowedRepos) {
    for (const item of allowedRepos.split(",")) {
      const trimmed = item.trim()
      if (trimmed) allowed.add(trimmed)
    }
  }
  return allowed.has(candidate) ? candidate : null
}

function forwardWithContextAcl(raw: Request, allowContextAcl: boolean): Request {
  const headers = new Headers(raw.headers)
  const clientOptOut = headers.get("X-Ket-Context-ACL") === "none"
  headers.set("X-Ket-Context-ACL", allowContextAcl && !clientOptOut ? "allow" : "none")
  return new Request(raw, { headers })
}

app.get("/health", (c) => c.json({ ok: true, service: "bwf-ket-gate" }))

app.get("/releases/watch", (c) => {
  const repoKey = resolveAllowedRepo(c.req.header("X-Ket-Repo"), c.env)
  if (!repoKey) return c.json({ error: "Repository not allowed" }, 403)
  const stub = c.env.KET_GATE.get(c.env.KET_GATE.idFromName(repoKey))
  return stub.fetch(c.req.raw)
})

app.all("/*", async (c) => {
  const expectedToken = c.env.KET_AUTH_TOKEN?.trim()
  if (!expectedToken) {
    return c.json({ error: "KET_AUTH_TOKEN is not configured" }, 503)
  }

  const auth = c.req.header("Authorization") ?? ""

  if (c.req.method === "POST" && c.req.path === "/events/artifacts") {
    const artifactsSecret = c.env.KET_ARTIFACTS_SECRET?.trim()
    if (!artifactsSecret) {
      return c.json({ error: "Artifacts webhook secret is not configured" }, 403)
    }
    const headerSecret = c.req.header("X-Ket-Artifacts-Secret") ?? ""
    const secretOk =
      (await timingSafeEqual(headerSecret, artifactsSecret)) ||
      (await timingSafeEqual(auth, `Bearer ${artifactsSecret}`))
    if (!secretOk) {
      return c.json({ error: "Forbidden" }, 403)
    }
    const repoKey = resolveAllowedRepo(c.req.header("X-Ket-Repo"), c.env)
    if (!repoKey) return c.json({ error: "Repository not allowed" }, 403)
    const stub = c.env.KET_GATE.get(c.env.KET_GATE.idFromName(repoKey))
    const headers = new Headers(c.req.raw.headers)
    headers.set("X-Ket-Artifacts-Secret", artifactsSecret)
    headers.set("X-Ket-Context-ACL", "none")
    return stub.fetch(new Request(c.req.raw, { headers }))
  }

  if (c.req.method === "POST" && c.req.path === "/bundles/promote") {
    const promoteToken = c.env.KET_PROMOTE_TOKEN?.trim()
    if (promoteToken) {
      const promoteOk = await timingSafeEqual(auth, `Bearer ${promoteToken}`)
      if (!promoteOk) {
        return c.json({ error: "Forbidden: KET_PROMOTE_TOKEN required" }, 403)
      }
      const repoKey = resolveAllowedRepo(c.req.header("X-Ket-Repo"), c.env)
      if (!repoKey) return c.json({ error: "Repository not allowed" }, 403)
      const stub = c.env.KET_GATE.get(c.env.KET_GATE.idFromName(repoKey))
      return stub.fetch(forwardWithContextAcl(c.req.raw, false))
    }
  }

  const readToken = c.env.KET_READ_TOKEN?.trim()
  const reads = Boolean(readToken && c.req.method === "GET" && READABLE.test(c.req.path))
  const known = await timingSafeEqual(auth, `Bearer ${expectedToken}`)
  const readAllowed = reads && readToken ? await timingSafeEqual(auth, `Bearer ${readToken}`) : false
  if (!known && !readAllowed) {
    return c.json({ error: "Unauthorized" }, 401)
  }

  const repoKey = resolveAllowedRepo(c.req.header("X-Ket-Repo"), c.env)
  if (!repoKey) return c.json({ error: "Repository not allowed" }, 403)
  const stub = c.env.KET_GATE.get(c.env.KET_GATE.idFromName(repoKey))
  return stub.fetch(forwardWithContextAcl(c.req.raw, known))
})

export const ketGateWorker = {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: KetGateEnv, ctx: ExecutionContext) {
    const repoKey = env.CANONICAL_REPO ?? "bwf"
    const stub = env.KET_GATE.get(env.KET_GATE.idFromName(repoKey))
    ctx.waitUntil(
      stub.fetch(new Request("https://ket-gate.internal/train/tick", { method: "POST" })).then((res) => res.text()),
    )
  },
  async queue(batch: MessageBatch<unknown>, env: KetGateEnv) {
    const defaultRepo = env.CANONICAL_REPO ?? "bwf"
    const artifactsSecret = env.KET_ARTIFACTS_SECRET?.trim()
    for (const message of batch.messages) {
      const parsed = decodeQueueRepoName(message.body)
      const rawRepo = Option.isSome(parsed) ? parsed.value.source?.repoName : undefined
      const repoName = resolveAllowedRepo(rawRepo, env) ?? defaultRepo
      const stub = env.KET_GATE.get(env.KET_GATE.idFromName(repoName))
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (artifactsSecret) headers["X-Ket-Artifacts-Secret"] = artifactsSecret
      const res = await stub.fetch(
        new Request("https://ket-gate.internal/events/artifacts", {
          method: "POST",
          headers,
          body: JSON.stringify(message.body),
        }),
      )
      if (res.ok) {
        message.ack()
        continue
      }
      message.retry()
    }
  },
}
