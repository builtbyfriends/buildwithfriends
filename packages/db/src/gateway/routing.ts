export * as GatewayRouting from "./routing.js"

import { Channel } from "@bwf/schema/channel"
import { InviteLink } from "@bwf/schema/invite-link"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import type { Rbac } from "@bwf/core/policy/rbac"

export interface DomainConfig {
  readonly appDomain: string
  readonly previewDomain: string
}

export type RouteMatch =
  | { readonly kind: "control-plane"; readonly pathname: string }
  /**
   * A shareable invite link: `/i/<code>` is its page, `/i/<code>/join` starts the sign-in that joins,
   * and `/i/callback` is where that sign-in returns.
   */
  | { readonly kind: "invite-link"; readonly step: "page" | "join"; readonly code: InviteLink.Code }
  | { readonly kind: "invite-link"; readonly step: "callback" }
  | { readonly kind: "invite-link"; readonly step: "unknown" }
  /** The signed-in user's hub: `/u/ws`, `/u/state`, `/u/attention/action`, `/u/attention/reorder`, `/u/outbound/:id/cancel`. */
  | { readonly kind: "user-hub"; readonly target: "ws" | "state" | "attention-action" | "attention-reorder" }
  | { readonly kind: "user-hub"; readonly target: "outbound-cancel"; readonly outboundID: string }
  | {
      readonly kind: "opencode"
      readonly tenantID: Tenant.ID
      readonly targetPath: string
      readonly requiredAction: Rbac.Action
      readonly isPromptSubmission: boolean
      readonly isSessionImport: boolean
    }
  | { readonly kind: "social"; readonly tenantID: Tenant.ID; readonly targetPath: string }
  | {
      readonly kind: "preview"
      readonly channelID: Channel.ID
      readonly tenantID: Tenant.ID
      /** Port named in the preview host; absent means the sandbox's default dev-server port. */
      readonly port: number | undefined
      readonly targetPath: string
    }
  | { readonly kind: "not-found" }

const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const decodeInviteCode = Schema.decodeUnknownOption(InviteLink.Code)
const decodeChannelID = Schema.decodeUnknownOption(Channel.ID)
// Reject ASCII control characters (including tabs/CR/LF/NUL), raw unescaped semicolons, and backslashes.
// Encoded separators (`%2F`, `%3B`) inside an individual resource segment are permitted so nested
// agent IDs and filenames with semicolons work cleanly while staying a single encoded segment.
function isAsciiControl(code: number): boolean {
  return code <= 0x1f || code === 0x7f
}

function hasForbiddenRawChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (isAsciiControl(code) || code === 0x3b || code === 0x5c) return true
  }
  return false
}

function hasForbiddenDecodedChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (isAsciiControl(code) || code === 0x5c) return true
  }
  return false
}

function stripAsciiControlChars(value: string): string {
  let out = ""
  for (let i = 0; i < value.length; i += 1) {
    if (!isAsciiControl(value.charCodeAt(i))) out += value[i]
  }
  return out
}

const CHANNEL_PREFIX = "chn_"
const TENANT_PREFIX = "ten_"

/**
 * Preview origin of a Build channel's compute: `<channel suffix>-<tenant suffix>.<preview domain>`,
 * or `<port>-<channel suffix>-<tenant suffix>.<preview domain>` to reach a specific port. Without a
 * port the sandbox serves its default dev-server port. The `chn_` / `ten_` prefixes are dropped
 * because `_` is not a valid hostname character; the suffixes are lowercase base-36 with no `-`.
 */
export function previewHostname(
  channelID: Channel.ID,
  tenantID: Tenant.ID,
  previewDomain: string,
  port?: number,
): string {
  const channel = channelID.toLowerCase().slice(CHANNEL_PREFIX.length)
  const tenant = tenantID.toLowerCase().slice(TENANT_PREFIX.length)
  return `${port === undefined ? "" : `${port}-`}${channel}-${tenant}.${previewDomain.toLowerCase()}`
}

/**
 * Splits a raw URL pathname into canonical decoded segments (single-pass decode per segment).
 * Rejects control characters, unescaped semicolons, backslashes, and dot segments so route
 * classification and downstream routing operate on the exact same canonical path.
 */
export function parseCanonicalSegments(rawPathname: string): ReadonlyArray<string> | undefined {
  if (hasForbiddenRawChar(rawPathname)) return undefined
  const rawSegments = rawPathname.split("/")
  const decoded: Array<string> = []
  for (const raw of rawSegments) {
    if (raw === "") continue
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return undefined
    }
    if (segment === "." || segment === ".." || hasForbiddenDecodedChar(segment)) {
      return undefined
    }
    decoded.push(segment)
  }
  return decoded
}

export function encodeCanonicalPath(segments: ReadonlyArray<string>): string {
  if (segments.length === 0) return "/"
  return `/${segments.map(encodeURIComponent).join("/")}`
}

export function normalizePath(rawPathname: string): string | undefined {
  const segments = parseCanonicalSegments(rawPathname)
  return segments ? encodeCanonicalPath(segments) : undefined
}

/**
 * Checks whether a preview path targets the reserved `/__bwf_internal__` sandbox control prefix
 * (even via percent-encoding, repeated slashes, or dot-segment traversal) without rewriting or
 * restricting legitimate app paths such as Vite's `/@vite/client`, trailing slashes, or semicolons.
 */
function previewTargetsInternal(rawPathname: string): boolean {
  const normalized: Array<string> = []
  for (const raw of rawPathname.replaceAll("\\", "/").split("/")) {
    if (raw === "" || raw === ".") continue
    let segment = raw
    // Unwrap nested percent-encoding purely for the internal-prefix check.
    for (let i = 0; i < 3; i++) {
      try {
        const next = decodeURIComponent(segment)
        if (next === segment) break
        segment = next
      } catch {
        break
      }
    }
    // Strip ASCII control chars and semicolon parameters when checking for the reserved prefix.
    const clean = stripAsciiControlChars(segment).split(";")[0] ?? ""
    if (clean === "..") {
      normalized.pop()
      continue
    }
    if (clean === "" || clean === ".") continue
    normalized.push(clean.toLowerCase())
  }
  return normalized[0] === "__bwf_internal__"
}

export function classifyRequest(url: URL, method: string, domains: DomainConfig): RouteMatch {
  const host = url.hostname.toLowerCase()
  const previewSuffix = `.${domains.previewDomain.toLowerCase()}`
  if (host.endsWith(previewSuffix)) {
    return matchPreview(host.slice(0, -previewSuffix.length), url.pathname)
  }

  const segments = parseCanonicalSegments(url.pathname)
  if (!segments) return { kind: "not-found" }
  const lower = segments.map((segment) => segment.toLowerCase())

  if (lower[0] === "i" && (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD")) {
    if (lower.length === 2 && lower[1] === "callback") return { kind: "invite-link", step: "callback" }
    const code = decodeInviteCode(lower[1])
    if (code._tag === "None" || lower.length > 3 || (lower.length === 3 && lower[2] !== "join")) {
      return { kind: "invite-link", step: "unknown" }
    }
    return { kind: "invite-link", step: lower.length === 3 ? "join" : "page", code: code.value }
  }

  if (lower[0] === "api") {
    return { kind: "control-plane", pathname: encodeCanonicalPath(segments) }
  }

  if (lower.length === 2 && lower[0] === "u" && (lower[1] === "ws" || lower[1] === "state")) {
    return { kind: "user-hub", target: lower[1] === "ws" ? "ws" : "state" }
  }
  if (lower.length === 3 && lower[0] === "u" && lower[1] === "attention") {
    if (lower[2] === "action") return { kind: "user-hub", target: "attention-action" }
    if (lower[2] === "reorder") return { kind: "user-hub", target: "attention-reorder" }
  }
  if (lower.length === 4 && lower[0] === "u" && lower[1] === "outbound" && lower[3] === "cancel" && segments[2]) {
    return { kind: "user-hub", target: "outbound-cancel", outboundID: segments[2] }
  }

  if (lower.length < 3 || lower[0] !== "t") return { kind: "not-found" }

  const tenantOpt = decodeTenantID(lower[1])
  if (tenantOpt._tag === "None") return { kind: "not-found" }
  const tenantID = tenantOpt.value
  const restSegments = segments.slice(2)
  const restLower = lower.slice(2)

  if (restLower[0] === "social") {
    const socialSegments = restSegments.slice(1)
    if (socialSegments[0]?.toLowerCase() === "internal") {
      return { kind: "not-found" }
    }
    return {
      kind: "social",
      tenantID,
      targetPath: encodeCanonicalPath(socialSegments),
    }
  }

  if (restLower[0] === "api") {
    const classified = classifyOpenCodeAction(restLower, method)
    return {
      kind: "opencode",
      tenantID,
      targetPath: encodeCanonicalPath(restSegments),
      requiredAction: classified.action,
      isPromptSubmission: classified.isPromptSubmission,
      isSessionImport: classified.isSessionImport,
    }
  }

  return { kind: "not-found" }
}

function matchPreview(label: string, rawPathname: string): RouteMatch {
  if (label.includes(".")) return { kind: "not-found" }
  const match = /^(?:(\d{1,5})-)?([a-z0-9]+)-([a-z0-9]+)$/u.exec(label.toLowerCase())
  if (!match) return { kind: "not-found" }
  const channelOpt = decodeChannelID(`${CHANNEL_PREFIX}${match[2]}`)
  const tenantOpt = decodeTenantID(`${TENANT_PREFIX}${match[3]}`)
  if (channelOpt._tag === "None" || tenantOpt._tag === "None") return { kind: "not-found" }
  const port = match[1] === undefined ? undefined : Number.parseInt(match[1], 10)
  if (port !== undefined && (port < 1 || port > 65535)) return { kind: "not-found" }
  if (previewTargetsInternal(rawPathname)) {
    return { kind: "not-found" }
  }
  // Preserve the original preview pathname untouched so Vite (`/@vite/client`), trailing slashes,
  // and user app routes work identically to direct dev-server access.
  return {
    kind: "preview",
    channelID: channelOpt.value,
    tenantID: tenantOpt.value,
    port,
    targetPath: rawPathname || "/",
  }
}

function classifyOpenCodeAction(
  lowerSegments: ReadonlyArray<string>,
  method: string,
): {
  readonly action: Rbac.Action
  readonly isPromptSubmission: boolean
  readonly isSessionImport: boolean
} {
  // lowerSegments[0] is always "api".
  const upper = method.toUpperCase()
  const s1 = lowerSegments[1] ?? ""
  const s2 = lowerSegments[2] ?? ""
  const s3 = lowerSegments[3] ?? ""
  const s4 = lowerSegments[4] ?? ""

  const isExperimental = s1 === "experimental"
  const group = isExperimental ? s2 : s1

  // CLI runner routes: login and auth management require tenant admin; shared interactive PTY and member CLI proxy tunnels require prompt permission.
  if (isExperimental && s2 === "agent-cli-runner") {
    if (s3 === "auth" || s4 === "login") {
      return { action: "tenant.manage", isPromptSubmission: false, isSessionImport: false }
    }
    if (s3 === "tunnel" || s4 === "pty") {
      return { action: "agent.prompt", isPromptSubmission: false, isSessionImport: false }
    }
  }

  // Whoever may prompt the agent can already run any command in the channel's sandbox, and its terminals run nowhere
  // else. Stopping or handing over the terminal service itself is not among these paths.
  const isChannelTerminal =
    isExperimental && ((s2 === "session" && s4 === "terminal") || (s2 === "persistent-pty" && s3.startsWith("pty_")))
  if (isChannelTerminal) {
    return { action: "agent.prompt", isPromptSubmission: false, isSessionImport: false }
  }

  // Secrets, credentials, every other terminal route, machine linking, browser tunnel, and debug/heap-dump endpoints
  // require tenant admin on ALL methods.
  const isAdminEveryMethod =
    group === "credential" ||
    group === "secret" ||
    group === "pty" ||
    group === "persistent-pty" ||
    group === "machine" ||
    group === "debug" ||
    group === "browser" ||
    (s1 === "session" && (s3 === "terminal" || s3 === "pty")) ||
    (isExperimental && s2 === "session" && s4 === "pty")

  if (isAdminEveryMethod) {
    return { action: "tenant.manage", isPromptSubmission: false, isSessionImport: false }
  }

  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    return { action: "agent.read", isPromptSubmission: false, isSessionImport: false }
  }

  // Everyday MCP app tool calls and resource reads remain accessible to regular members.
  const isMcpAppRuntime =
    isExperimental && s2 === "mcp" && s4 === "app" && (lowerSegments[5] === "call" || lowerSegments[5] === "resource")
  if (isMcpAppRuntime) {
    return { action: "agent.prompt", isPromptSubmission: false, isSessionImport: false }
  }

  // Tenant-wide configuration, provider, integration, MCP server management, plugin, pairing,
  // and saved-permission mutations require tenant admin.
  const isAdminWrite =
    group === "config" ||
    group === "integration" ||
    group === "mcp" ||
    group === "client-mcp" ||
    group === "plugin" ||
    group === "provider" ||
    group === "auth" ||
    group === "global" ||
    s1 === "pair" ||
    (s1 === "permission" && s2 === "saved")

  if (isAdminWrite) {
    return { action: "tenant.manage", isPromptSubmission: false, isSessionImport: false }
  }

  // Permission approvals (top-level or session-scoped).
  if (s1 === "permission" || (s1 === "session" && s3 === "permission")) {
    return { action: "agent.approve_permission", isPromptSubmission: false, isSessionImport: false }
  }

  // Session imports must have forged nested bwfAuthor metadata stripped.
  const isSessionImport = upper === "POST" && isExperimental && s2 === "session" && s3 === "import"
  if (isSessionImport) {
    return { action: "agent.prompt", isPromptSubmission: false, isSessionImport: true }
  }

  // Message-creating prompt routes that require verified author metadata stamping.
  const isPrompt =
    upper === "POST" &&
    ((s1 === "session" &&
      s2.length > 0 &&
      (s3 === "prompt" || s3 === "synthetic" || s3 === "command" || s3 === "shell")) ||
      (isExperimental && s2 === "session" && s3.length > 0 && s4 === "skill"))

  return { action: "agent.prompt", isPromptSubmission: isPrompt, isSessionImport: false }
}
