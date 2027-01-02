import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const OAUTH_CLIENT_ID = "bwf-desktop"
const OAUTH_REDIRECT = "http://127.0.0.1/callback"
const QA_MAILBOX_URL = "https://qa-mailbox.bwf.chat"

export type TargetMode = "local" | "prod"

export interface TokenPair {
  readonly accessToken: string
  readonly refreshToken?: string
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readEntry(obj: object, key: string): string | number | boolean | object | undefined {
  for (const [k, raw] of Object.entries(obj)) {
    if (k !== key) continue
    const v: unknown = raw
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v
    if (typeof v === "object" && v !== null) return v
    return undefined
  }
  return undefined
}

function readString(obj: object, key: string): string | undefined {
  const value = readEntry(obj, key)
  return typeof value === "string" ? value : undefined
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

function parseSetCookies(headers: Headers): Map<string, string> {
  const cookies = new Map<string, string>()
  const rawList = headers.getSetCookie ? headers.getSetCookie() : []
  for (const raw of rawList) {
    const first = raw.split(";")[0]?.trim()
    if (!first) continue
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim())
  }
  return cookies
}

function cookieHeader(cookies: ReadonlyMap<string, string>): string {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}

async function readLocalOtp(stateDir: string, email: string, afterMs: number): Promise<string> {
  const authLogPath = join(stateDir, "auth.log")
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(authLogPath)) {
      const text = readFileSync(authLogPath, "utf8")
      const blocks = text.split("To: ")
      for (let i = blocks.length - 1; i >= 1; i -= 1) {
        const block = blocks[i]
        if (!block) continue
        const firstLine = block.split("\n")[0]?.trim().toLowerCase() ?? ""
        if (firstLine !== email.toLowerCase()) continue
        const txtMatch = /Text:\s+(\S+\.txt)/u.exec(block)
        const txtPath = txtMatch?.[1]
        if (!txtPath || !existsSync(txtPath)) continue
        const stat = Bun.file(txtPath).lastModified
        if (stat + 2000 < afterMs) continue
        const body = readFileSync(txtPath, "utf8")
        const codeMatch = /\b(\d{6})\b/u.exec(body)
        if (codeMatch?.[1]) return codeMatch[1]
      }
    }
    await Bun.sleep(150)
  }
  throw new Error(`Timed out waiting for local sign-in code for ${email} in ${authLogPath}`)
}

async function readQaMailboxOtp(email: string, afterMs: number, token: string): Promise<string> {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const res = await fetch(
      `${QA_MAILBOX_URL}/code?email=${encodeURIComponent(email)}&after=${Math.max(0, afterMs - 5000)}`,
      { headers: { authorization: `Bearer ${token}` } },
    )
    if (res.ok) {
      const raw: unknown = await res.json()
      if (isObject(raw) && readEntry(raw, "found") === true) {
        const code = readString(raw, "code")
        if (code) return code
      }
    }
    await Bun.sleep(750)
  }
  throw new Error(`Timed out waiting for QA mailbox code for ${email}`)
}

async function promptOtp(email: string): Promise<string> {
  process.stdout.write(`Enter the 6-digit code sent to ${email}: `)
  for await (const line of console) {
    const trimmed = line.trim()
    if (/^\d{6}$/u.test(trimmed)) return trimmed
    process.stdout.write("Please enter a 6-digit code: ")
  }
  throw new Error(`No code provided on stdin for ${email}`)
}

export async function signInWithEmailCode(input: {
  readonly authUrl: string
  readonly email: string
  readonly name: string
  readonly mode: TargetMode
  readonly devStateDir: string
  readonly qaMailboxToken?: string
}): Promise<TokenPair> {
  const verifier = base64url(randomBytes(32))
  const state = base64url(randomBytes(24))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  const cookies = new Map<string, string>()

  const authQuery = new URLSearchParams({
    provider: "email",
    client_id: OAUTH_CLIENT_ID,
    response_type: "code",
    redirect_uri: OAUTH_REDIRECT,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })

  const step1 = await fetch(`${input.authUrl}/authorize?${authQuery.toString()}`, { redirect: "manual" })
  for (const [k, v] of parseSetCookies(step1.headers)) cookies.set(k, v)
  if (step1.status !== 302) {
    throw new Error(`Auth /authorize returned ${step1.status}: ${await step1.text()}`)
  }

  const requestedAt = Date.now()
  const step2 = await fetch(`${input.authUrl}/email/code`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: cookieHeader(cookies),
    },
    body: JSON.stringify({ email: input.email }),
  })
  for (const [k, v] of parseSetCookies(step2.headers)) cookies.set(k, v)
  if (!step2.ok) {
    throw new Error(`Auth /email/code for ${input.email} returned ${step2.status}: ${await step2.text()}`)
  }

  const isQaMailbox = input.mode === "prod" && /^qa-[a-z0-9._-]+@bwf\.chat$/iu.test(input.email)
  const code =
    input.mode === "local"
      ? await readLocalOtp(input.devStateDir, input.email, requestedAt)
      : isQaMailbox && input.qaMailboxToken
        ? await readQaMailboxOtp(input.email, requestedAt, input.qaMailboxToken)
        : await promptOtp(input.email)

  const step3 = await fetch(`${input.authUrl}/email/verify`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      cookie: cookieHeader(cookies),
    },
    body: JSON.stringify({ code, name: input.name }),
  })
  const location = step3.headers.get("location")
  if (step3.status >= 400 || !location) {
    throw new Error(`Auth /email/verify for ${input.email} failed (${step3.status}): ${await step3.text()}`)
  }
  const redirectUrl = new URL(location)
  if (redirectUrl.searchParams.get("state") !== state) {
    throw new Error(`OAuth state mismatch for ${input.email}`)
  }
  const authCode = redirectUrl.searchParams.get("code")
  if (!authCode) {
    throw new Error(`Missing OAuth code in redirect for ${input.email}`)
  }

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: OAUTH_REDIRECT,
    code: authCode,
    code_verifier: verifier,
  })
  const step4 = await fetch(`${input.authUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenForm.toString(),
  })
  if (!step4.ok) {
    throw new Error(`Auth /token for ${input.email} failed (${step4.status}): ${await step4.text()}`)
  }
  const raw: unknown = await step4.json()
  const accessToken = isObject(raw) ? readString(raw, "access_token") : undefined
  if (!accessToken) {
    throw new Error(`Auth /token for ${input.email} did not return access_token`)
  }
  return {
    accessToken,
    refreshToken: isObject(raw) ? readString(raw, "refresh_token") : undefined,
  }
}

export async function refreshAccessToken(input: {
  readonly authUrl: string
  readonly refreshToken: string
}): Promise<TokenPair | undefined> {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    refresh_token: input.refreshToken,
  })
  const res = await fetch(`${input.authUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  })
  if (!res.ok) return undefined
  const raw: unknown = await res.json()
  if (!isObject(raw)) return undefined
  const accessToken = readString(raw, "access_token")
  if (!accessToken) return undefined
  return {
    accessToken,
    refreshToken: readString(raw, "refresh_token") ?? input.refreshToken,
  }
}
