import { AttentionMcp } from "@bwf/core/attention/mcp"
import { OpenAuth } from "@bwf/db/auth/openauth"
import type { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { User } from "@bwf/schema/user"
import { Effect } from "effect"
import { asRecord } from "./mcp/context.js"

export const ACCOUNT_EMAILS_PREFIX = "/api/account/emails"
const LINK_CODE_TTL_MS = 10 * 60 * 1000
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u

export interface LinkCodeEmailInput {
  readonly to: string
  readonly code: string
  readonly requesterName: string
}

export type SendLinkCodeEmail = (input: LinkCodeEmailInput) => Promise<void>

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

function generateSixDigitCode(): string {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return String(buf[0] % 1_000_000).padStart(6, "0")
}

export function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim().toLowerCase()
  if (!EMAIL_PATTERN.test(trimmed)) return undefined
  return trimmed
}

export async function requestEmailLinkCode(input: {
  readonly store: ControlPlaneStore.Interface
  readonly userID: User.ID
  readonly requesterName: string
  readonly email: string
  readonly now: number
  readonly sendLinkCodeEmail?: SendLinkCodeEmail
}): Promise<{ readonly email: string; readonly expiresAt: number; readonly sent: true }> {
  const code = generateSixDigitCode()
  const codeHash = await AttentionMcp.sha256Hex(code)
  const expiresAt = input.now + LINK_CODE_TTL_MS
  await Effect.runPromise(
    input.store.createEmailLinkCode({
      id: crypto.randomUUID(),
      userID: input.userID,
      email: input.email,
      codeHash,
      expiresAt,
      now: input.now,
    }),
  )
  if (input.sendLinkCodeEmail) {
    await input.sendLinkCodeEmail({
      to: input.email,
      code,
      requesterName: input.requesterName,
    })
  } else {
    console.info(`[account-link] verification code for ${input.email}: ${code}`)
  }
  return { email: input.email, expiresAt, sent: true }
}

export async function verifyEmailLinkCode(input: {
  readonly store: ControlPlaneStore.Interface
  readonly userID: User.ID
  readonly email: string
  readonly code: string
  readonly displayName?: string
  readonly now: number
}): Promise<
  | { readonly ok: true; readonly linked: User.LinkedEmail; readonly mergedUserID?: User.ID }
  | { readonly ok: false; readonly message: string }
> {
  const codeHash = await AttentionMcp.sha256Hex(input.code.trim())
  return Effect.runPromise(
    input.store
      .verifyAndLinkUserEmail({
        userID: input.userID,
        email: input.email,
        codeHash,
        displayName: input.displayName,
        now: input.now,
      })
      .pipe(
        Effect.match({
          onFailure: (error) => ({ ok: false as const, message: error.message }),
          onSuccess: (res) => ({ ok: true as const, linked: res.linked, mergedUserID: res.mergedUserID }),
        }),
      ),
  )
}

/** The person behind a request about their own account, or the refusal to send back. */
export async function accountCaller(input: {
  readonly request: Request
  readonly auth: OpenAuth.Interface
}): Promise<OpenAuth.VerifiedSubject | Response> {
  const rawToken = OpenAuth.extractRequestToken(input.request.headers.get("authorization"), null)
  if (!rawToken) {
    return json(401, { _tag: "Bwf.UnauthorizedError", message: "Authentication token required." })
  }
  if (AttentionMcp.isAgentToken(rawToken)) {
    return json(403, {
      _tag: "Bwf.ForbiddenError",
      message: "Scoped external agent tokens cannot access human account routes. Use POST /api/mcp.",
    })
  }

  const verified = await Effect.runPromise(
    input.auth.verifyToken(rawToken).pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false as const, message: error.message }),
        onSuccess: (subject) => ({ ok: true as const, subject }),
      }),
    ),
  )
  if (!verified.ok) {
    return json(401, { _tag: "Bwf.UnauthorizedError", message: verified.message })
  }
  return verified.subject
}

export async function handleAccountRoute(input: {
  readonly request: Request
  readonly pathname: string
  readonly auth: OpenAuth.Interface
  readonly store: ControlPlaneStore.Interface
  readonly sendLinkCodeEmail?: SendLinkCodeEmail
}): Promise<Response> {
  const caller = await accountCaller(input)
  if (caller instanceof Response) return caller
  const subject = caller
  const now = Date.now()
  const method = input.request.method.toUpperCase()

  if (input.pathname === ACCOUNT_EMAILS_PREFIX && method === "GET") {
    const emails = await Effect.runPromise(input.store.listUserEmails(subject.userID))
    return json(200, { emails })
  }

  if (input.pathname === `${ACCOUNT_EMAILS_PREFIX}/code` && method === "POST") {
    const body = asRecord(await input.request.json().catch(() => undefined))
    const email = normalizeEmail(body?.email)
    if (!email) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Enter a valid email address." })
    }
    const result = await requestEmailLinkCode({
      store: input.store,
      userID: subject.userID,
      requesterName: subject.name,
      email,
      now,
      sendLinkCodeEmail: input.sendLinkCodeEmail,
    })
    return json(200, result)
  }

  if (input.pathname === `${ACCOUNT_EMAILS_PREFIX}/verify` && method === "POST") {
    const body = asRecord(await input.request.json().catch(() => undefined))
    const email = normalizeEmail(body?.email)
    const code = typeof body?.code === "string" ? body.code.trim() : ""
    if (!email || code.length !== 6) {
      return json(400, {
        _tag: "Bwf.InvalidRequestError",
        message: "Valid email and 6-digit verification code are required.",
      })
    }
    const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : undefined
    const result = await verifyEmailLinkCode({
      store: input.store,
      userID: subject.userID,
      email,
      code,
      displayName: displayName || undefined,
      now,
    })
    if (!result.ok) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: result.message })
    }
    return json(200, { linked: result.linked, mergedUserID: result.mergedUserID })
  }

  if (input.pathname.startsWith(`${ACCOUNT_EMAILS_PREFIX}/`)) {
    const rawTarget = decodeURIComponent(input.pathname.slice(ACCOUNT_EMAILS_PREFIX.length + 1))
    const email = normalizeEmail(rawTarget)
    if (!email) {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid email path parameter." })
    }

    if (method === "PATCH") {
      const body = asRecord(await input.request.json().catch(() => undefined))
      const displayName =
        body?.displayName === null ? null : typeof body?.displayName === "string" ? body.displayName : undefined
      const isPrimary = typeof body?.isPrimary === "boolean" ? body.isPrimary : undefined
      const result = await Effect.runPromise(
        input.store
          .updateUserEmail({
            userID: subject.userID,
            email,
            displayName,
            isPrimary,
            now,
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({ ok: false as const, tag: error._tag, message: error.message }),
              onSuccess: (updated) => ({ ok: true as const, email: updated }),
            }),
          ),
      )
      if (!result.ok) {
        return json(result.tag === "Bwf.NotFoundError" ? 404 : 400, { _tag: result.tag, message: result.message })
      }
      return json(200, { email: result.email })
    }

    if (method === "DELETE") {
      const result = await Effect.runPromise(
        input.store.unlinkUserEmail(subject.userID, email).pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, message: error.message }),
            onSuccess: (removed) => ({ ok: true as const, removed }),
          }),
        ),
      )
      if (!result.ok) {
        return json(400, { _tag: "Bwf.InvalidRequestError", message: result.message })
      }
      return json(200, { removed: result.removed })
    }
  }

  return json(405, { _tag: "Bwf.InvalidRequestError", message: "Method not allowed." })
}
