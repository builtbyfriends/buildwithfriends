import type { D1Database, RateLimit } from "@cloudflare/workers-types"

// Files in public/ are served without this Worker. It only runs for /api/*: the beta list.

interface Env {
  readonly DB: D1Database
  readonly SIGN_UPS: RateLimit
}

const MAX_EMAIL = 254
const MAX_BODY = 2048
const EMAIL = /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@.,;<>"()]{2,}$/

export function readEmail(value: unknown): string | null {
  if (typeof value !== "string") return null
  const email = value.trim().toLowerCase()
  return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null
}

async function sentEmail(body: string, isJson: boolean): Promise<string | null> {
  if (!isJson) return readEmail(new URLSearchParams(body).get("email"))
  try {
    const sent: unknown = JSON.parse(body)
    return typeof sent === "object" && sent !== null && "email" in sent ? readEmail(sent.email) : null
  } catch {
    return null
  }
}

async function joinBeta(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("origin")
  if (origin !== null && origin !== new URL(request.url).origin) return new Response(null, { status: 403 })

  const { success } = await env.SIGN_UPS.limit({ key: request.headers.get("cf-connecting-ip") ?? "" })
  if (!success) return new Response("Too many tries. Try again in a minute.", { status: 429 })

  const isJson = request.headers.get("content-type")?.startsWith("application/json") ?? false
  const body = await request.text()
  const email = body.length <= MAX_BODY ? await sentEmail(body, isJson) : null
  if (!email) return new Response("Check the email address.", { status: 400 })

  // The answer is the same for an address that is on the list already, so nobody can look up who is.
  await env.DB.prepare("INSERT INTO beta_signup (email) VALUES (?) ON CONFLICT (email) DO NOTHING").bind(email).run()
  if (isJson) return new Response(null, { status: 204 })
  return new Response(null, { status: 303, headers: { location: "/#joined" } })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/api/beta") return new Response("Not found", { status: 404 })
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
    return joinBeta(request, env)
  },
}
