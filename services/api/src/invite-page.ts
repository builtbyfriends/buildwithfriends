import { dir, t, tag } from "@bwf/i18n"
import type { Locale } from "@bwf/i18n"
import type { InviteLink } from "@bwf/schema/invite-link"
import { BWF_MARK } from "./bwf-mark.js"
import { escapeHtml } from "./html.js"

/** Where to download the desktop app; a platform is absent when the feed has no build for it. */
export interface DesktopDownloads {
  readonly mac?: string
  readonly linuxX64?: string
  readonly linuxArm64?: string
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f4f5;--card:#fff;--line:#e4e4e7;--text:#18181b;--dim:#63636e;--strong:#18181b;--on-strong:#fff;--live:#22c55e}
@media(prefers-color-scheme:dark){:root{--bg:#0e0e10;--card:#18181b;--line:#2a2a2f;--text:#f4f4f5;--dim:#a1a1aa;--strong:#f4f4f5;--on-strong:#18181b;--live:#4ade80}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:400px;padding:36px 32px 32px;border:1px solid var(--line);border-radius:16px;background:var(--card);text-align:center}
main>img{display:block;width:88px;height:auto;margin:0 auto 24px}
p{margin:0;color:var(--dim);overflow-wrap:anywhere}
h1{margin:4px 0 6px;font-size:26px;line-height:1.25;letter-spacing:-.01em;overflow-wrap:anywhere}
.presence{display:inline-flex;align-items:center;justify-content:center;gap:7px;margin-top:10px;font-size:13px;color:var(--dim)}
.dot{width:8px;height:8px;border-radius:999px;background:var(--dim);flex:none}
.dot.live{background:var(--live)}
.actions{display:grid;gap:10px;margin-top:28px}
.button{display:flex;align-items:center;justify-content:center;gap:10px;min-height:46px;padding:10px 16px;border:1px solid var(--line);border-radius:10px;color:var(--text);font-weight:600;text-decoration:none}
.button.primary{border-color:var(--strong);background:var(--strong);color:var(--on-strong)}
.button:hover{opacity:.88}
.button:focus-visible,.note a:focus-visible{outline:2px solid #4c8dff;outline-offset:2px}
.button svg{width:18px;height:18px;flex:none}
.note{margin-top:20px;font-size:13px}
.note a{color:inherit}
`

const GOOGLE_LOGO = `<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`

/** `body` is HTML the caller already escaped. */
function page(input: {
  readonly status: number
  readonly locale: Locale
  readonly title: string
  readonly summary?: string
  readonly body: string
  readonly retryAfterSeconds?: number
}) {
  const title = escapeHtml(input.title)
  const summary = input.summary ? `<meta property="og:description" content="${escapeHtml(input.summary)}">` : ""
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  }
  if (input.retryAfterSeconds !== undefined && input.retryAfterSeconds > 0) {
    headers["retry-after"] = String(input.retryAfterSeconds)
  }
  return new Response(
    `<!doctype html><html lang="${tag(input.locale)}" dir="${dir(input.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><meta property="og:title" content="${title}"><meta property="og:site_name" content="Build with Friends">${summary}<style>${STYLE}</style></head><body><main><img src="${BWF_MARK}" alt="Build with Friends">${input.body}</main></body></html>`,
    {
      status: input.status,
      headers,
    },
  )
}

const appLink = (code: InviteLink.Code) => `bwf://invite/${code}`

/** Text and voice channels read as a name; only a text channel wears the `#`. */
const channelName = (channel: NonNullable<InviteLink.Preview["channel"]>) =>
  channel.kind === "text" ? `#${channel.name}` : channel.name

function presenceLine(preview: InviteLink.Preview, locale: Locale): string {
  const parts: Array<string> = []
  const live = (preview.inVoiceCount ?? 0) > 0 || (preview.onlineCount ?? 0) > 0
  if (preview.channel?.kind === "voice" && preview.inVoiceCount && preview.inVoiceCount > 0) {
    parts.push(
      t(locale, "services.invite.page.talking_in", {
        count: String(preview.inVoiceCount),
        channel: escapeHtml(preview.channel.name),
      }),
    )
  }
  if (preview.onlineCount && preview.onlineCount > 0) {
    parts.push(t(locale, "services.invite.page.online", { count: String(preview.onlineCount) }))
  }
  if (parts.length === 0 && preview.memberCount && preview.memberCount > 0) {
    parts.push(
      preview.memberCount === 1
        ? t(locale, "services.invite.page.member_one")
        : t(locale, "services.invite.page.members", { count: String(preview.memberCount) }),
    )
  }
  if (parts.length === 0) return ""
  const dotClass = live ? "dot live" : "dot"
  return `<p class="presence"><span class="${dotClass}" aria-hidden="true"></span><span>${parts.join(" · ")}</span></p>`
}

/** What the link leads to, before joining: one button, and the way in for people who have the app. */
export function invitePage(preview: InviteLink.Preview, locale: Locale = "en") {
  const place = preview.channel
    ? `<p>${t(locale, "services.invite.page.starts_in", { channel: escapeHtml(channelName(preview.channel)) })}</p>`
    : ""
  const presence = presenceLine(preview, locale)
  return page({
    status: 200,
    locale,
    title: t(locale, "services.invite.page.title", { space: preview.tenantName }),
    summary: t(locale, "services.invite.page.summary", { inviter: preview.invitedByName, space: preview.tenantName }),
    body: `<p>${t(locale, "services.invite.page.invited_by", { inviter: escapeHtml(preview.invitedByName) })}</p><h1>${escapeHtml(preview.tenantName)}</h1>${place}${presence}<div class="actions"><a class="button" href="/i/${preview.code}/join">${GOOGLE_LOGO}${t(locale, "services.invite.page.continue_with_google")}</a></div><p class="note">${t(locale, "services.invite.page.already_have_app")} <a href="${appLink(preview.code)}">${t(locale, "services.invite.page.open_in_app")}</a></p>`,
  })
}

/** After joining: open the app, or get it first. */
export function joinedPage(
  preview: InviteLink.Preview,
  downloads: DesktopDownloads,
  userAgent: string,
  locale: Locale = "en",
) {
  const isPhone = /android|iphone|ipad|mobile/iu.test(userAgent)
  const isLinux = !isPhone && /linux/iu.test(userAgent)
  const isMac = !isPhone && /macintosh/iu.test(userAgent)
  const isArm = /aarch64|arm64/iu.test(userAgent)
  const links = [
    { url: downloads.mac, label: t(locale, "services.invite.joined.download.mac"), fits: isMac },
    { url: downloads.linuxX64, label: t(locale, "services.invite.joined.download.linux_x64"), fits: isLinux && !isArm },
    {
      url: downloads.linuxArm64,
      label: t(locale, "services.invite.joined.download.linux_arm64"),
      fits: isLinux && isArm,
    },
  ].flatMap((item) => (item.url ? [{ ...item, url: escapeHtml(item.url) }] : []))
  const buttons = links.flatMap((item) =>
    item.fits
      ? [
          `<a class="button" href="${item.url}">${t(locale, "services.invite.joined.download_for_platform", { platform: item.label })}</a>`,
        ]
      : [],
  )
  const others = links.flatMap((item) => (!item.fits ? [`<a href="${item.url}">${item.label}</a>`] : []))
  const open = `<a class="button primary" href="${appLink(preview.code)}">${t(locale, "services.invite.joined.open_app")}</a>`
  const desktopHint = preview.channel
    ? t(locale, "services.invite.joined.desktop_hint_channel", { channel: escapeHtml(channelName(preview.channel)) })
    : t(locale, "services.invite.joined.desktop_hint")
  const next = isPhone
    ? `<p>${t(locale, "services.invite.joined.phone_hint")}</p>`
    : `<p>${desktopHint}</p><div class="actions">${open}${buttons.join("")}</div>`
  const othersNote =
    others.length > 0
      ? `<p class="note">${t(locale, buttons.length > 0 ? "services.invite.joined.also_for" : "services.invite.joined.download_for")} ${others.join(", ")}</p>`
      : ""
  return page({
    status: 200,
    locale,
    title: t(locale, "services.invite.joined.title", { space: preview.tenantName }),
    body: `<p>${t(locale, "services.invite.joined.eyebrow")}</p><h1>${escapeHtml(preview.tenantName)}</h1>${next}${othersNote}`,
  })
}

/** A link that can't be used, or a sign-in that didn't finish. */
export function inviteProblemPage(input: {
  readonly status: number
  readonly locale?: Locale
  readonly title: string
  readonly message: string
  readonly retry?: InviteLink.Code
  /** A link that no longer lets people in, but still leads the ones who joined with it into the app. */
  readonly member?: InviteLink.Code
  readonly retryAfterSeconds?: number
}) {
  const locale = input.locale ?? "en"
  const retry = input.retry
    ? `<div class="actions"><a class="button" href="/i/${input.retry}">${t(locale, "services.invite.problem.back_to_invite")}</a></div>`
    : ""
  const member = input.member
    ? `<p class="note">${t(locale, "services.invite.problem.already_joined")} <a href="${appLink(input.member)}">${t(locale, "services.invite.problem.open_app")}</a></p>`
    : ""
  return page({
    status: input.status,
    locale,
    title: input.title,
    body: `<h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>${retry}${member}`,
    retryAfterSeconds: input.retryAfterSeconds,
  })
}
