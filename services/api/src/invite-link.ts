import { OpenAuth } from "@bwf/db/auth/openauth"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { GatewayRouting } from "@bwf/db/gateway/routing"
import { detectLocale, LOCALE_COOKIE, parseLocale, t } from "@bwf/i18n"
import type { Locale } from "@bwf/i18n"
import { InviteLink } from "@bwf/schema/invite-link"
import { Clock, Effect, Schema } from "effect"
import { joinWithInviteLink, previewInviteLinkWithPresence } from "./handlers.js"
import { readCookie } from "./html.js"
import { inviteProblemPage, invitePage, joinedPage } from "./invite-page.js"
import type { DesktopDownloads } from "./invite-page.js"

export interface InviteLinkOptions {
  readonly signIn: OpenAuth.WebSignIn
  readonly downloads: () => Promise<DesktopDownloads>
}

/** Ties the browser that comes back from Google to the one that left, and to the link it left from. */
const SIGN_IN_COOKIE = "__Host-bwf_invite"
/** The last link this browser joined with, so its page keeps showing the way into the app. */
const JOINED_COOKIE = "__Host-bwf_joined"
const COOKIE_ATTRIBUTES = "HttpOnly; Secure; SameSite=Lax; Path=/"

function deadLinkMessage(
  locale: Locale,
  preview: InviteLink.Preview,
  state: Exclude<InviteLink.State, "live">,
): string {
  const inviter = preview.invitedByName.trim()
  if (state === "paused") {
    return inviter
      ? t(locale, "services.invite.error.paused_by", { space: preview.tenantName, inviter })
      : t(locale, "services.invite.error.paused", { space: preview.tenantName })
  }
  if (!inviter) {
    if (state === "expired") return t(locale, "services.invite.error.expired")
    if (state === "used_up") return t(locale, "services.invite.error.used_up")
    return t(locale, "services.invite.error.cancelled")
  }
  if (state === "expired") return t(locale, "services.invite.error.expired_by", { inviter })
  if (state === "used_up") return t(locale, "services.invite.error.used_up_by", { inviter })
  return t(locale, "services.invite.error.cancelled_by", { inviter })
}

const PendingSignIn = Schema.fromJsonString(
  Schema.Struct({ code: InviteLink.Code, state: Schema.String, verifier: Schema.String }),
)
const encodePending = Schema.encodeSync(PendingSignIn)
const decodePending = Schema.decodeUnknownOption(PendingSignIn)

const redirect = (location: string, cookies: ReadonlyArray<string> = []) => {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" })
  cookies.forEach((cookie) => headers.append("set-cookie", cookie))
  return new Response(null, { status: 302, headers })
}

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${encodeURIComponent(value)}; Max-Age=${maxAge}; ${COOKIE_ATTRIBUTES}`

function resolveLocale(request: Request, url: URL): Locale {
  return (
    parseLocale(url.searchParams.get("lang")) ??
    parseLocale(readCookie(request.headers.get("cookie"), LOCALE_COOKIE)) ??
    detectLocale(request.headers.get("accept-language"))
  )
}

/** Serves an invite link's pages. Nobody is signed in here: holding the code is enough to look. */
export const serveInviteLink = Effect.fn("EdgeGateway.serveInviteLink")(function* (input: {
  readonly route: Extract<GatewayRouting.RouteMatch, { readonly kind: "invite-link" }>
  readonly request: Request
  readonly url: URL
  readonly options: InviteLinkOptions | undefined
}) {
  const { route, request, url, options } = input
  const locale = resolveLocale(request, url)

  return yield* Effect.gen(function* () {
    const cookies = request.headers.get("cookie")
    const redirectURI = `${url.origin}/i/callback`

    if (route.step === "unknown") {
      return inviteProblemPage({
        status: 404,
        locale,
        title: t(locale, "services.invite.error.not_found_title"),
        message: t(locale, "services.invite.error.not_found_message"),
      })
    }

    if (route.step === "page") {
      const preview = yield* previewInviteLinkWithPresence(route.code)
      if (readCookie(cookies, JOINED_COOKIE) === route.code) {
        const downloads = yield* Effect.tryPromise({
          try: async () => (options ? await options.downloads() : {}),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            Effect.sync((): DesktopDownloads => {
              console.error("Failed to read the desktop release feed:", error)
              return {}
            }),
          ),
        )
        return joinedPage(preview, downloads, request.headers.get("user-agent") ?? "", locale)
      }
      if (preview.state !== "live") {
        return inviteProblemPage({
          status: 410,
          locale,
          title: t(locale, "services.invite.error.dead_title"),
          message: deadLinkMessage(locale, preview, preview.state),
          member: route.code,
        })
      }
      return invitePage(preview, locale)
    }

    if (!options) {
      return inviteProblemPage({
        status: 503,
        locale,
        title: t(locale, "services.invite.error.signin_unavailable_title"),
        message: t(locale, "services.invite.error.signin_unavailable_message"),
      })
    }

    if (route.step === "join") {
      // Joining starts from our own page. Another site linking straight here gets the page instead,
      // so it can't put someone in a space without them seeing which one.
      const site = request.headers.get("sec-fetch-site")
      if (site !== null && site !== "same-origin") return redirect(`/i/${route.code}`)
      const started = yield* options.signIn.start(redirectURI)
      return redirect(started.url, [
        setCookie(
          SIGN_IN_COOKIE,
          encodePending({ code: route.code, state: started.state, verifier: started.verifier }),
          15 * 60,
        ),
      ])
    }

    const pending = decodePending(readCookie(cookies, SIGN_IN_COOKIE))
    const forget = setCookie(SIGN_IN_COOKIE, "", 0)
    if (pending._tag === "None" || pending.value.state !== url.searchParams.get("state")) {
      return inviteProblemPage({
        status: 400,
        locale,
        title: t(locale, "services.invite.error.signin_ended_title"),
        message: t(locale, "services.invite.error.signin_ended_message"),
      })
    }
    const code = url.searchParams.get("code")
    // They backed out at Google.
    if (!code) return redirect(`/i/${pending.value.code}`, [forget])

    return yield* Effect.gen(function* () {
      const auth = yield* OpenAuth.Service
      const store = yield* ControlPlaneStore.Service
      const token = yield* options.signIn.finish({ code, redirectURI, verifier: pending.value.verifier })
      const subject = yield* auth.verifyToken(token)
      const now = yield* Clock.currentTimeMillis
      yield* store.upsertUser({
        id: subject.userID,
        email: subject.email,
        name: subject.name,
        avatarURL: subject.avatarURL,
        now,
      })
      yield* joinWithInviteLink(subject.userID, pending.value.code)
      return redirect(`/i/${pending.value.code}`, [forget, setCookie(JOINED_COOKIE, pending.value.code, 24 * 60 * 60)])
    }).pipe(
      Effect.catchTag("Bwf.UnauthorizedError", (error) =>
        Effect.succeed(
          inviteProblemPage({
            status: 401,
            locale,
            title: t(locale, "services.invite.error.signin_failed_title"),
            message: error.message,
            retry: pending.value.code,
          }),
        ),
      ),
    )
  }).pipe(
    Effect.catchTags({
      "Bwf.NotFoundError": (error) =>
        Effect.succeed(
          inviteProblemPage({
            status: 404,
            locale,
            title: t(locale, "services.invite.error.not_found_title"),
            message: error.message,
          }),
        ),
      "Bwf.ForbiddenError": (error) =>
        Effect.succeed(
          inviteProblemPage({
            status: 403,
            locale,
            title: t(locale, "services.invite.error.forbidden_title"),
            message: error.message,
          }),
        ),
      "Bwf.InvalidRequestError": (error) =>
        Effect.succeed(
          inviteProblemPage({
            status: 410,
            locale,
            title: t(locale, "services.invite.error.dead_title"),
            message: error.message,
          }),
        ),
      "Bwf.ServiceUnavailableError": (error) =>
        Effect.succeed(
          inviteProblemPage({
            status: 503,
            locale,
            title: t(locale, "services.invite.error.generic_title"),
            message: error.message,
          }),
        ),
    }),
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        console.error("Invite link page failed:", defect)
        return inviteProblemPage({
          status: 503,
          locale,
          title: t(locale, "services.invite.error.generic_title"),
          message: t(locale, "services.invite.error.generic_message"),
        })
      }),
    ),
  )
})
