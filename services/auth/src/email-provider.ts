import { detectLocale, LOCALE_HEADER, parseLocale, t } from "@bwf/i18n"
import type { Locale } from "@bwf/i18n"
import type { Provider } from "@openauthjs/openauth/provider/provider"
import { Option, Schema } from "effect"
import type { Context } from "hono"
import { EmailCode } from "./email-code.js"
import type { emailCodes } from "./email-code-do.js"

const SENDS_PER_EMAIL = 5
const SENDS_PER_NETWORK = 20
const MAX_NAME = 80

const Email = Schema.String.check(
  Schema.isMaxLength(254),
  Schema.isPattern(/^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:".]+$/u),
)
const decodeEmail = Schema.decodeUnknownOption(Email)
const decodeEmailRequest = Schema.decodeUnknownOption(Schema.Struct({ email: Schema.String }))
const decodeVerify = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.String, name: Schema.optional(Schema.String) }),
)

interface Pending {
  readonly id: string
  readonly email: string
}

export interface EmailProviderInput {
  /** Off, none of the routes exist. */
  readonly enabled: boolean
  readonly codes: ReturnType<typeof emailCodes>
  readonly send: (input: { readonly to: string; readonly code: string; readonly locale: Locale }) => Promise<void>
}

/**
 * Signs in with a six-digit code sent by email. The app draws its own screens and speaks JSON:
 *
 * 1. `GET /authorize?provider=email&…` as with any provider, and keep the cookies.
 * 2. `POST /email/code` with `{ email }` sends a code. Call it again to send another.
 * 3. `POST /email/verify` with `{ code, name? }` redirects to the redirect URI with the OAuth code.
 *
 * A failed step answers `{ error, error_description }` and keeps the sign-in open.
 */
export function EmailProvider(input: EmailProviderInput): Provider<{ email: string; name?: string }> {
  return {
    type: "email",
    init(routes, ctx) {
      if (!input.enabled) return
      routes.get("/authorize", (c) => c.json({ next: "/email/code" }))

      routes.post("/code", async (c) => {
        const locale = resolveLocale(c)
        const body = decodeEmailRequest(await c.req.json().catch(() => undefined))
        const address = Option.isSome(body) ? body.value.email.trim().toLowerCase() : undefined
        const email = decodeEmail(address)
        if (Option.isNone(email))
          return fail(c, 400, "invalid_email", t(locale, "services.auth.email.error.invalid_email"))
        const allowed =
          (await input.codes.take(`network:${network(c)}`, SENDS_PER_NETWORK)) &&
          (await input.codes.take(`email:${email.value}`, SENDS_PER_EMAIL))
        if (!allowed) return fail(c, 429, "too_many_codes", t(locale, "services.auth.email.error.too_many_codes"))
        const issued = await input.codes.create(email.value)
        const sent = await input.send({ to: email.value, code: issued.code, locale }).then(
          () => true,
          (error: unknown) => {
            console.error("sign-in email failed", error)
            return false
          },
        )
        if (!sent) return fail(c, 502, "email_failed", t(locale, "services.auth.email.error.email_failed"))
        const pending: Pending = { id: issued.id, email: email.value }
        await ctx.set(c, "email", EmailCode.CODE_TTL / 1000, pending)
        return c.json({ expires_in: EmailCode.CODE_TTL / 1000 })
      })

      routes.post("/verify", async (c) => {
        const locale = resolveLocale(c)
        const body = decodeVerify(await c.req.json().catch(() => undefined))
        if (Option.isNone(body)) return fail(c, 400, "wrong_code", t(locale, "services.auth.email.error.enter_code"))
        const pending = await ctx.get<Pending | undefined>(c, "email")
        if (!pending) return fail(c, 400, "expired_code", t(locale, "services.auth.email.error.expired_code"))
        const verdict = await input.codes.check(pending.email, { id: pending.id, code: body.value.code.trim() })
        if (verdict === "wrong") return fail(c, 400, "wrong_code", t(locale, "services.auth.email.error.wrong_code"))
        if (verdict === "expired")
          return fail(c, 400, "expired_code", t(locale, "services.auth.email.error.expired_code"))
        await ctx.unset(c, "email")
        return ctx.success(c, { email: pending.email, name: body.value.name?.trim().slice(0, MAX_NAME) || undefined })
      })
    },
  }
}

export function codeEmail(code: string, locale: Locale = "en") {
  const expiry = t(locale, "services.auth.email.code.expiry")
  return {
    subject: t(locale, "services.auth.email.code.subject", { code }),
    text: [t(locale, "services.auth.email.code.text_intro", { code }), "", expiry].join("\n"),
    html: [
      `<p>${t(locale, "services.auth.email.code.html_intro")}</p>`,
      `<p style="font-size:28px;font-weight:600;letter-spacing:4px">${code}</p>`,
      `<p>${expiry}</p>`,
    ].join(""),
  }
}

function resolveLocale(c: Context): Locale {
  return parseLocale(c.req.header(LOCALE_HEADER)) ?? detectLocale(c.req.header("accept-language"))
}

/** One home or office. IPv6 customers get a whole /64, so only that part of the address counts. */
function network(c: Context): string {
  const address = c.req.header("cf-connecting-ip") ?? "unknown"
  return address.includes(":") ? address.split(":").slice(0, 4).join(":") : address
}

function fail(c: Context, status: 400 | 429 | 502, error: string, description: string) {
  return c.json({ error, error_description: description }, status)
}
