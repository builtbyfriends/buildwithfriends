import { AttentionMcp } from "@bwf/core/attention/mcp"
import { AttentionMemory } from "@bwf/core/attention/memory"
import { AttentionStt } from "./attention/stt.js"
import { AttentionTriage } from "./attention/triage.js"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { PromptAuthor } from "@bwf/core/gateway/author"
import { MemberGate } from "@bwf/core/gateway/member-gate"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { GatewayRouting } from "@bwf/db/gateway/routing"
import { HubEngine } from "@bwf/core/hub/engine"
import { Rbac } from "@bwf/core/policy/rbac"
import { AgentSandbox } from "@bwf/core/sandbox/provider"
import { BwfApi } from "@bwf/protocol/api"
import { Attention } from "@bwf/schema/attention"
import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Hub } from "@bwf/schema/hub"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import type { Scope } from "effect"
import { Clock, Context, Effect, Layer, Match, Option, Predicate, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { FAVICON_PATH, handleFavicon, handleUnfurl, UNFURL_PATH } from "./favicon.js"
import { GITHUB_WEBHOOK_PATH, handleGitHubWebhook } from "./github-webhook.js"
import {
  authMiddlewareLayer,
  controlPlaneHandlers,
  HubPublisher,
  InviteMailer,
  OpenCodeBridge,
  SandboxGit,
  SocialSync,
  syncTenantGit,
  TriageBridge,
  UserHubBridge,
  VoiceToken,
} from "./handlers.js"
import type { InviteEmailInput } from "./handlers.js"
import { escapeHtml, readCookie } from "./html.js"
import { serveInviteLink } from "./invite-link.js"
import type { InviteLinkOptions } from "./invite-link.js"
import { inviteProblemPage } from "./invite-page.js"
import { clientIP, createInviteRateLimiter } from "./invite-rate-limit.js"
import type { InviteRateLimitConfig } from "./invite-rate-limit.js"
import { detectLocale, LOCALE_COOKIE, parseLocale, t } from "@bwf/i18n"
import { ACCOUNT_EMAILS_PREFIX, handleAccountRoute } from "./account-routes.js"
import type { SendLinkCodeEmail } from "./account-routes.js"
import { handleProfileRoute, PICTURES_PATH, PROFILE_PATH } from "./profile-routes.js"
import type { PictureBucket } from "./profile-routes.js"
import type { SecretVaultService } from "@bwf/core/secret/service"
import { handleMcp, MCP_PATH } from "./mcp-routes.js"
import { handleAuthenticatedSecretRoute, handlePublicSecretRoute } from "./secret-routes.js"
import {
  bumpMembershipEpoch,
  getCachedMembership,
  getMembershipEpoch,
  invalidateMembership,
  setCachedMembership,
} from "./membership-cache.js"
import type { CachedMember } from "./membership-cache.js"
import { executeUnifiedSearch, parseKinds } from "./search-routes.js"
import { handleTelemetryIngest, TELEMETRY_INGEST_PATH } from "./telemetry-routes.js"
import type { TelemetryOptions } from "./telemetry-routes.js"
import {
  fetchStoredTriageConfig,
  loadNearbyContext,
  loadStandingRules,
  resolveEffectiveTriageConfig,
  toPublicTriageConfig,
} from "./triage-routes.js"
import type { TriageOptions } from "./triage-routes.js"

/** Internal `TenantOpenCodeDO` route that creates (POST) or deletes (DELETE) a session in a sandbox workspace. */
const WORKSPACE_SESSION_PATH = "/__bwf_internal__/workspace-session"
const defaultInviteRateLimiter = createInviteRateLimiter()
const COORDINATOR_SESSION_PATH = "/__bwf_internal__/coordinator-session"
const VOICE_TRANSCRIBE_PATH = "/api/voice/transcribe"
const PREVIEW_COOKIE_NAME = "bwf_preview_token"
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeSocialChannel = Schema.decodeUnknownOption(Channel.ID)
const decodeSocialProject = Schema.decodeUnknownOption(Project.ID)
const decodePresenceSummary = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      onlineCount: Schema.Number,
      voiceCounts: Schema.Record(Schema.String, Schema.Number),
    }),
  ),
)
const decodeCreatedSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String.check(Schema.isNonEmpty()) })),
)
const encodeHubPublish = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ payloads: Schema.Array(Hub.Payload) })),
)
const decodeHubState = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      epoch: Schema.String,
      head: Schema.Int,
      attention: Schema.Array(Attention.Item),
    }),
  ),
)
const decodeAttentionActionResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Attention.Item,
      Schema.Struct({
        removed: Schema.Boolean,
        id: Schema.String,
      }),
    ]),
  ),
)
const decodeAttentionReorderResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ updated: Schema.Array(Attention.Item) })),
)
const decodeStoredTriageConfig = Schema.decodeUnknownSync(
  Schema.Struct({
    enabled: Schema.Boolean,
    api_key: Schema.NullOr(Schema.String),
    base_url: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    updated_at: Schema.Number,
  }),
)
const decodeAttentionActionBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      dedup_key: Schema.optional(Schema.String),
      action: Schema.optional(Schema.String),
      option_id: Schema.optional(Schema.String),
      hidden_reason: Schema.optional(Schema.NullOr(Schema.String)),
      remember: Schema.optional(Schema.Boolean),
      rule_text: Schema.optional(Schema.String),
      rule: Schema.optional(Schema.String),
      scope: Schema.optional(Attention.TriageScope),
      payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
)

type AttentionActionPayload = Attention.ActionInput["payload"]

interface AttentionActionInputLike {
  readonly id?: string
  readonly dedup_key?: string
  readonly action?: string
  readonly option_id?: string
  readonly hidden_reason?: string | null
  readonly remember?: boolean
  readonly rule_text?: string
  readonly rule?: string
  readonly scope?: Attention.TriageScope
  readonly payload?: AttentionActionPayload
}

function extractMemoryActionDetails(input: AttentionActionInputLike) {
  const isRestore = input.action === "restore" || input.action === "restore_and_remember"
  const nestedRemember = Predicate.isBoolean(input.payload?.remember) ? input.payload.remember : undefined
  const isHideRemember =
    input.action === "hide_and_remember" ||
    (input.action === "hide" && (input.remember === true || nestedRemember === true))
  const remember = input.remember ?? nestedRemember ?? true
  const nestedScope =
    input.payload?.scope === "personal" || input.payload?.scope === "space" ? input.payload.scope : undefined
  const scope = input.scope ?? nestedScope
  const nestedRule = Predicate.isString(input.payload?.rule_text)
    ? input.payload.rule_text
    : Predicate.isString(input.payload?.rule)
      ? input.payload.rule
      : undefined
  const ruleText = input.rule_text ?? input.rule ?? nestedRule
  const sender = Predicate.isString(input.payload?.sender) ? input.payload.sender : undefined
  const subject = Predicate.isString(input.payload?.subject) ? input.payload.subject : undefined
  const firstLine = Predicate.isString(input.payload?.first_line) ? input.payload.first_line : undefined
  const reason = Predicate.isString(input.hidden_reason)
    ? input.hidden_reason
    : Predicate.isString(input.payload?.reason)
      ? input.payload.reason
      : undefined
  return { isRestore, isHideRemember, remember, scope, ruleText, sender, subject, firstLine, reason }
}

interface VoiceTokenClaims {
  readonly iss: string
  readonly aud: string
  readonly sub: string
  readonly room: string
  readonly tenantID: Tenant.ID
  readonly channelID: Channel.ID
  readonly role: Tenant.Role
  readonly name: string
  avatarURL?: string
  readonly iat: number
  readonly nbf: number
  readonly exp: number
}

interface SecretRouteActor {
  readonly userID: User.ID
  readonly email: string
  tenantID?: Tenant.ID
  agentID?: string
}

interface StampedHeaderOptions {
  readonly stripAuthorization: boolean
  readonly stripPreviewCookie: boolean
  readonly previewPort?: number
  targetMemberRole?: string
}
const encodeHubState = Schema.encodeSync(Schema.fromJsonString(Hub.State))
const encodeChannelInfo = Schema.encodeSync(Schema.fromJsonString(Channel.Info))

export interface UpstreamTargets {
  readonly forwardOpenCode: (tenantID: Tenant.ID, request: Request) => Promise<Response>
  readonly forwardSocial: (tenantID: Tenant.ID, request: Request) => Promise<Response>
  readonly forwardPreview: (
    channelID: Channel.ID,
    tenantID: Tenant.ID,
    request: Request,
    sandboxKey: string,
  ) => Promise<Response>
  /** A Build channel's sandbox Durable Object, for internal control requests. */
  readonly forwardSandbox: (sandboxKey: string, request: Request) => Promise<Response>
  /** The user's hub Durable Object. */
  readonly forwardUserHub: (userID: User.ID, request: Request) => Promise<Response>
}

export interface VoiceOptions {
  readonly url?: string
  readonly signingSecret?: string
  readonly ttlSeconds?: number
}

export type { TriageOptions }

export interface SttOptions {
  readonly baseURL?: string
  readonly apiKey?: string
  readonly model?: string
  readonly timeoutMs?: number
}

export interface GatewayOptions {
  readonly domains: GatewayRouting.DomainConfig
  readonly targets: UpstreamTargets
  readonly voice?: VoiceOptions
  readonly triage?: TriageOptions
  readonly stt?: SttOptions
  readonly sendInviteEmail?: (input: InviteEmailInput) => Promise<void>
  readonly sendLinkCodeEmail?: SendLinkCodeEmail
  /** Where the pictures of people are kept. */
  readonly pictures?: PictureBucket
  readonly githubWebhookSecret?: string
  /** Without it, invite links still show their page but nobody can sign in from it. */
  readonly inviteLinks?: InviteLinkOptions
  readonly inviteRateLimit?: InviteRateLimitConfig
  readonly telemetry?: TelemetryOptions
  readonly secretVault?: SecretVaultService
  readonly secretInboxWebhookSecret?: string
}

export const makeGateway = Effect.fn("EdgeGateway.make")(function* (options: GatewayOptions) {
  const auth = yield* OpenAuth.Service
  const store = yield* ControlPlaneStore.Service
  const control = yield* ControlPlane.Service
  const github = yield* GitHubApp.Service
  const braid = yield* Braid.Service
  const inviteRateLimiter = options.inviteRateLimit
    ? createInviteRateLimiter(options.inviteRateLimit)
    : defaultInviteRateLimiter

  const socialSync = SocialSync.of({
    readPresenceSummary: (tenantID, channelID) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardSocial(
            tenantID,
            new Request("https://social.internal/__bwf_internal__/presence-summary", {
              method: "GET",
              headers: { "x-bwf-tenant-id": tenantID },
            }),
          )
          if (!res.ok) return undefined
          const decoded = decodePresenceSummary(await res.text())
          if (Option.isNone(decoded)) return undefined
          const inVoiceCount = channelID ? (decoded.value.voiceCounts[channelID] ?? 0) : undefined
          return {
            onlineCount: Math.max(0, Math.floor(decoded.value.onlineCount)),
            inVoiceCount: inVoiceCount !== undefined ? Math.max(0, Math.floor(inVoiceCount)) : undefined,
          }
        },
        catch: () => undefined,
      }).pipe(
        Effect.timeoutOption(1_500),
        Effect.map((opt) => (Option.isSome(opt) ? opt.value : undefined)),
        Effect.orElseSucceed(() => undefined),
      ),
    inventoryChanged: (tenantID) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardSocial(
            tenantID,
            new Request("https://social.internal/internal/inventory", {
              method: "POST",
              headers: { "x-bwf-tenant-id": tenantID },
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () => new BwfError.ServiceUnavailableError({ message: "Inventory change not announced." }),
      }).pipe(Effect.catch((error) => Effect.logWarning(error.message))),
    unassignProjectIssues: (tenantID, projectID) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardSocial(
            tenantID,
            new Request("https://social.internal/__bwf_internal__/projects/unassign", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-bwf-tenant-id": tenantID,
              },
              body: JSON.stringify({ projectID }),
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to unassign project issues." }),
      }).pipe(Effect.catch((error) => Effect.logWarning(error.message))),
    syncChannelSession: (tenantID, channelID, openCodeSessionID) =>
      Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          try: () =>
            options.targets.forwardSocial(
              tenantID,
              new Request(`https://social.internal/internal/channels/${encodeURIComponent(channelID)}/bind-session`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": tenantID,
                },
                body: JSON.stringify({ openCodeSessionID }),
              }),
            ),
          catch: () =>
            new BwfError.ServiceUnavailableError({ message: "Failed to sync channel session to social hub." }),
        })
        if (!res.ok) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `Failed to sync channel session to social hub (${res.status}).`,
          })
        }
      }),
    notifyChannelCreated: (tenantID, channel) =>
      Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          try: () =>
            options.targets.forwardSocial(
              tenantID,
              new Request("https://social.internal/internal/channels", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": tenantID,
                },
                body: encodeChannelInfo(channel),
              }),
            ),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to broadcast channel to social hub." }),
        })
        if (!res.ok) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `Failed to broadcast channel to social hub (${res.status}).`,
          })
        }
      }),
    notifyChannelUpdated: (tenantID, channel) =>
      Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          try: () =>
            options.targets.forwardSocial(
              tenantID,
              new Request(`https://social.internal/internal/channels/${encodeURIComponent(channel.id)}`, {
                method: "PATCH",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": tenantID,
                },
                body: encodeChannelInfo(channel),
              }),
            ),
          catch: () =>
            new BwfError.ServiceUnavailableError({ message: "Failed to broadcast channel update to social hub." }),
        })
        if (!res.ok) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `Failed to broadcast channel update to social hub (${res.status}).`,
          })
        }
      }),
    deleteChannel: (tenantID, channelID) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardSocial(
            tenantID,
            new Request(`https://social.internal/internal/channels/${encodeURIComponent(channelID)}`, {
              method: "DELETE",
              headers: { "x-bwf-tenant-id": tenantID },
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to delete channel in social hub." }),
      }),
    syncMemberAccess: (tenantID, userID, role, id, phase, deadline) =>
      Effect.tryPromise({
        try: async () => {
          const authEpoch =
            phase === "prepare" || phase === "commit"
              ? bumpMembershipEpoch(userID, tenantID)
              : getMembershipEpoch(userID, tenantID)
          const headers = new Headers({
            "x-bwf-tenant-id": tenantID,
            "x-bwf-user-id": userID,
            [MemberGate.header]: id,
            [MemberGate.phaseHeader]: phase,
            [MemberGate.epochHeader]: String(authEpoch),
          })
          if (deadline !== undefined) {
            headers.set(MemberGate.deadlineHeader, String(deadline))
          }
          const socialHeaders = new Headers(headers)
          socialHeaders.set("content-type", "application/json")
          const updates = [
            options.targets.forwardSocial(
              tenantID,
              new Request(`https://social.internal/internal/members/${encodeURIComponent(userID)}/change`, {
                method: "POST",
                headers: socialHeaders,
                body: JSON.stringify({ role }),
              }),
            ),
          ]
          if (role === null) {
            updates.push(
              options.targets.forwardOpenCode(
                tenantID,
                new Request("https://opencode.internal/__bwf_internal__/member-events", {
                  method: "DELETE",
                  headers,
                }),
              ),
            )
          }
          const results = await Promise.allSettled(updates)
          if (
            results.some((r) => r.status === "rejected" || !r.value.ok || r.value.headers.get(MemberGate.header) !== id)
          ) {
            throw new Error("Member access update failed")
          }
        },
        catch: () =>
          new BwfError.ServiceUnavailableError({
            message:
              phase === "prepare"
                ? "Membership unchanged. Could not secure live connections. Retry the change."
                : "Membership saved. Could not finish updating live connections. Reconnect to refresh.",
          }),
      }),
  })

  const openCodeBridge = OpenCodeBridge.of({
    createSession: (tenantID, title, workspaceID) =>
      Effect.gen(function* () {
        const created = yield* Effect.tryPromise({
          try: async () => {
            const res = await options.targets.forwardOpenCode(
              tenantID,
              new Request(`https://opencode.internal${WORKSPACE_SESSION_PATH}`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": tenantID,
                },
                body: JSON.stringify({ workspaceID, title }),
              }),
            )
            return { ok: res.ok, status: res.status, text: await res.text() }
          },
          catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to reach tenant agent runtime." }),
        })
        if (!created.ok) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `Failed to create multiplayer agent session (${created.status}).`,
          })
        }
        const parsed = decodeCreatedSession(created.text)
        if (Option.isNone(parsed)) {
          return yield* new BwfError.ServiceUnavailableError({
            message: "Tenant agent runtime did not return a valid session ID.",
          })
        }
        return parsed.value.id
      }),
    createCoordinatorSession: (tenantID, input) =>
      Effect.gen(function* () {
        const created = yield* Effect.tryPromise({
          try: async () => {
            const res = await options.targets.forwardOpenCode(
              tenantID,
              new Request(`https://opencode.internal${COORDINATOR_SESSION_PATH}`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": tenantID,
                },
                body: JSON.stringify(input),
              }),
            )
            return { ok: res.ok, status: res.status, text: await res.text() }
          },
          catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to reach tenant agent runtime." }),
        })
        if (!created.ok) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `Failed to create coordinator session (${created.status}).`,
          })
        }
        const parsed = decodeCreatedSession(created.text)
        if (Option.isNone(parsed)) {
          return yield* new BwfError.ServiceUnavailableError({
            message: "Tenant agent runtime did not return a valid session ID.",
          })
        }
        return parsed.value.id
      }),
    syncCoordinatorSession: (tenantID, input) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardOpenCode(
            tenantID,
            new Request(`https://opencode.internal${COORDINATOR_SESSION_PATH}`, {
              method: "PATCH",
              headers: {
                "content-type": "application/json",
                "x-bwf-tenant-id": tenantID,
              },
              body: JSON.stringify(input),
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () => new BwfError.ServiceUnavailableError({ message: "Failed to sync coordinator session metadata." }),
      }),
    deleteSession: (tenantID, workspaceID, sessionID) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardOpenCode(
            tenantID,
            new Request(`https://opencode.internal${WORKSPACE_SESSION_PATH}`, {
              method: "DELETE",
              headers: { "content-type": "application/json", "x-bwf-tenant-id": tenantID },
              body: JSON.stringify({ workspaceID, sessionID }),
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () =>
          new BwfError.ServiceUnavailableError({ message: "Couldn't delete the channel's session. Try again." }),
      }),
  })

  const sendInviteEmail = options.sendInviteEmail
  const inviteMailer = InviteMailer.of({
    sendInvite: (input) =>
      sendInviteEmail
        ? Effect.tryPromise({
            try: async () => {
              await sendInviteEmail(input)
              return true
            },
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                console.error("Failed to send tenant invite email:", error)
                return false
              }),
            ),
          )
        : Effect.sync(() => {
            console.warn("Tenant invite email skipped: email sender is not configured.")
            return false
          }),
  })

  const hubPublisher = HubPublisher.of({
    publish: (userID, payloads) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardUserHub(
            userID,
            new Request("https://hub.internal/internal/publish", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeHubPublish({ payloads }),
            }),
          )
          if (!res.ok) throw new Error(`Hub publish failed (${res.status}).`)
        },
        catch: (error) => error,
      }).pipe(Effect.catch((error) => Effect.sync(() => console.error("Failed to publish to user hub:", error)))),
  })

  const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)

  const authorizeSpaceAttentionAction = (
    user: User.Info,
    rawItemID: string | undefined,
    input: AttentionActionInputLike,
  ): Effect.Effect<void, BwfError.ForbiddenError | BwfError.NotFoundError | BwfError.ServiceUnavailableError> =>
    Effect.gen(function* () {
      const itemID = rawItemID?.trim() || undefined
      const isGlobalDecisionAction = input.action === "global_allow" || input.action === "global_deny"
      if (!itemID && (!isGlobalDecisionAction || input.payload?.allow_empty_noop === true)) return
      const details = extractMemoryActionDetails(input)
      const isExplicitSpaceMemory = (details.isRestore || details.isHideRemember) && details.scope === "space"
      const isDecisionResolution = input.action === "choose_option" || isGlobalDecisionAction
      const isGmailSyncAction = input.action === "archive" || input.action === "undo"
      if (!isExplicitSpaceMemory && !isDecisionResolution && !isGmailSyncAction) return
      const text = yield* Effect.tryPromise({
        try: async () =>
          (await options.targets.forwardUserHub(user.id, new Request("https://hub.internal/internal/state"))).text(),
        catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
      })
      const parsed = decodeHubState(text)
      if (Option.isNone(parsed)) return
      const existing = itemID
        ? parsed.value.attention.find((item) => item.id === itemID || item.dedup_key === itemID)
        : parsed.value.attention.find((item) => item.bucket === "needs_you" && !item.hidden)
      if (!existing || existing.space_id === null) return
      const requiresWrite =
        isExplicitSpaceMemory ||
        (isDecisionResolution && (existing.source_kind === "decision" || existing.source_provider === "mcp")) ||
        (isGmailSyncAction && existing.source_provider === "gmail")
      if (!requiresWrite) return
      const tenantOpt = decodeTenantID(existing.space_id)
      if (Option.isNone(tenantOpt)) return
      yield* control.authorize(user.id, tenantOpt.value, "channel.write")
    })

  const handleAttentionActionSideEffects = (
    user: User.Info,
    input: AttentionActionInputLike,
    item: Attention.Item,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const chosenOptionID = HubEngine.resolveChosenOptionID(input, item.options_json)
      if (
        input.action === "choose_option" &&
        chosenOptionID &&
        item.source_provider === "mcp" &&
        item.space_id !== null
      ) {
        const tenantOpt = decodeTenantID(item.space_id)
        if (Option.isSome(tenantOpt)) {
          const membership = yield* control
            .authorize(user.id, tenantOpt.value, "channel.write")
            .pipe(Effect.orElseSucceed(() => undefined))
          if (membership) {
            yield* Effect.promise(() =>
              options.targets
                .forwardSocial(
                  tenantOpt.value,
                  new Request("https://social.internal/__bwf_internal__/mcp/decision/resolve", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-bwf-tenant-id": tenantOpt.value,
                    },
                    body: JSON.stringify({
                      handle: item.decision_id ?? undefined,
                      dedup_key: item.dedup_key,
                      option_id: chosenOptionID,
                      approved_by_user_id: user.id,
                      approved_by_name: membership.name,
                    }),
                  }),
                )
                .catch(() => undefined),
            )
          }
        }
      }
      const details = extractMemoryActionDetails(input)
      if (details.isRestore || details.isHideRemember) {
        const shouldWriteSpace = details.remember !== false && item.space_id !== null && details.scope !== "personal"
        if (shouldWriteSpace && item.space_id) {
          const tenantOpt = decodeTenantID(item.space_id)
          if (Option.isSome(tenantOpt)) {
            const canWriteSpace = yield* control.authorize(user.id, tenantOpt.value, "channel.write").pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            if (canWriteSpace) {
              const ruleLine = details.isHideRemember
                ? details.ruleText?.trim()
                  ? details.ruleText.trim().startsWith("- ")
                    ? details.ruleText.trim()
                    : `- ${details.ruleText.trim()}`
                  : AttentionMemory.formatHideFingerprintRule({
                      sender: details.sender ?? item.sender_name,
                      subject: details.subject ?? item.title,
                      first_line: details.firstLine ?? AttentionMemory.extractFirstLine(item.summary_context),
                      reason: details.reason ?? item.hidden_reason,
                      source_provider: item.source_provider,
                    })
                : HubEngine.formatRestoreStandingRule(item, details.ruleText)
              yield* Effect.promise(() =>
                options.targets
                  .forwardSocial(
                    tenantOpt.value,
                    new Request("https://social.internal/__bwf_internal__/triage/remember", {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        "x-bwf-tenant-id": tenantOpt.value,
                        "x-bwf-user-id": user.id,
                      },
                      body: JSON.stringify({
                        project_id: item.project_id ?? AttentionMemory.SPACE_TRIAGE_PROJECT_ID,
                        rule_line: ruleLine,
                        updated_by: user.id,
                      }),
                    }),
                  )
                  .catch(() => undefined),
              )
            }
          }
        }
      }
    })

  const userHubBridge = UserHubBridge.of({
    listAttention: (userID) =>
      Effect.gen(function* () {
        const text = yield* Effect.tryPromise({
          try: async () =>
            (await options.targets.forwardUserHub(userID, new Request("https://hub.internal/internal/state"))).text(),
          catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
        })
        const parsed = decodeHubState(text)
        if (Option.isNone(parsed)) {
          return yield* new BwfError.ServiceUnavailableError({ message: "User hub returned an invalid state." })
        }
        return parsed.value.attention
      }),
    applyAttentionAction: (user, itemID, input) =>
      Effect.gen(function* () {
        yield* authorizeSpaceAttentionAction(user, itemID, input)
        const response = yield* Effect.tryPromise({
          try: async () => {
            const res = await options.targets.forwardUserHub(
              user.id,
              new Request("https://hub.internal/internal/attention/action", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-user-id": user.id,
                  "x-bwf-user-name": encodeURIComponent(user.name),
                },
                body: JSON.stringify({ ...input, id: itemID }),
              }),
            )
            return { status: res.status, text: await res.text() }
          },
          catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
        })
        if (response.status === 404) {
          return yield* new BwfError.NotFoundError({
            resource: "attention_item",
            id: itemID,
            message: "Attention item not found.",
          })
        }
        if (response.status === 400) {
          return yield* new BwfError.InvalidRequestError({ message: "Invalid attention action payload." })
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `User hub action failed (${response.status}).`,
          })
        }
        const parsed = decodeAttentionActionResult(response.text)
        if (Option.isNone(parsed)) {
          return yield* new BwfError.ServiceUnavailableError({
            message: "User hub returned an invalid action response.",
          })
        }
        if ("dedup_key" in parsed.value) {
          yield* handleAttentionActionSideEffects(user, input, parsed.value)
        }
        return parsed.value
      }),
    reorderAttention: (userID, input) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: async () => {
            const res = await options.targets.forwardUserHub(
              userID,
              new Request("https://hub.internal/internal/attention/reorder", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
              }),
            )
            return { status: res.status, text: await res.text() }
          },
          catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
        })
        if (response.status === 404) {
          return yield* new BwfError.NotFoundError({
            resource: "attention_item",
            id: input.id,
            message: "Attention item not found.",
          })
        }
        if (response.status === 400) {
          return yield* new BwfError.InvalidRequestError({ message: "Invalid attention reorder payload." })
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* new BwfError.ServiceUnavailableError({
            message: `User hub reorder failed (${response.status}).`,
          })
        }
        const parsed = decodeAttentionReorderResult(response.text)
        if (Option.isNone(parsed)) {
          return yield* new BwfError.ServiceUnavailableError({
            message: "User hub returned an invalid reorder response.",
          })
        }
        return parsed.value
      }),
  })

  const sandboxGit = SandboxGit.of({
    configure: (tenantID, channelID, config) =>
      Effect.tryPromise({
        try: async () => {
          const res = await options.targets.forwardSandbox(
            AgentSandbox.sandboxID(tenantID, Channel.workspaceID(channelID)),
            new Request("https://sandbox.internal/__bwf_internal__/git/configure", {
              method: "POST",
              headers: { "content-type": "application/json", "x-bwf-sandbox-internal": "1" },
              body: JSON.stringify(config),
            }),
          )
          if (!res.ok) throw new Error(`status ${res.status}`)
        },
        catch: () => new BwfError.ServiceUnavailableError({ message: "Couldn't update the channel's sandbox." }),
      }),
  })

  const voiceConfig = options.voice
  const voiceToken = VoiceToken.of({
    mintToken: Effect.fn("EdgeGateway.voiceToken.mintToken")(function* (input) {
      const voiceURL = voiceConfig?.url
      const signingSecret = voiceConfig?.signingSecret
      if (!voiceURL || !signingSecret) {
        return yield* new BwfError.ServiceUnavailableError({
          message: "Voice credentials are not configured.",
        })
      }
      const nowMs = yield* Clock.currentTimeMillis
      const iat = Math.floor(nowMs / 1000)
      const exp = iat + (voiceConfig.ttlSeconds ?? VOICE_TOKEN_TTL_SECONDS)
      const room = `${input.tenantID}:${input.channelID}`
      const claims: VoiceTokenClaims = {
        iss: "bwf-edge-gateway",
        aud: "bwf-voice",
        sub: input.user.userID,
        room,
        tenantID: input.tenantID,
        channelID: input.channelID,
        role: input.role,
        name: input.user.name,
        iat,
        nbf: iat,
        exp,
      }
      if (input.user.avatarURL !== undefined) {
        claims.avatarURL = input.user.avatarURL
      }
      const token = yield* signHs256({ alg: "HS256", typ: "JWT" }, claims, signingSecret).pipe(
        Effect.mapError(() => new BwfError.ServiceUnavailableError({ message: "Unable to sign voice token." })),
      )
      return {
        url: voiceURL,
        roomName: room,
        token,
        expiresAt: exp * 1000,
      }
    }),
  })

  const triageBridge = TriageBridge.of({
    getConfig: (user, query) =>
      Effect.gen(function* () {
        const rawSpaceID = query.space_id ?? query.tenant_id
        const scope: Attention.TriageScope = query.scope ?? (rawSpaceID ? "space" : "personal")
        if (scope === "space") {
          const parsed = decodeTenantID(rawSpaceID)
          if (Option.isNone(parsed)) {
            return yield* new BwfError.InvalidRequestError({
              message: "space_id is required for space triage config.",
            })
          }
          yield* control.authorize(user.id, parsed.value, "channel.read")
          const stored = yield* Effect.promise(() =>
            fetchStoredTriageConfig({
              targets: options.targets,
              scope: "space",
              spaceID: parsed.value,
            }),
          )
          return toPublicTriageConfig(stored, "space", parsed.value, options.triage)
        }
        const stored = yield* Effect.promise(() =>
          fetchStoredTriageConfig({
            targets: options.targets,
            scope: "personal",
            userID: user.id,
          }),
        )
        return toPublicTriageConfig(stored, "personal", null, options.triage)
      }),
    updateConfig: (user, input) =>
      Effect.gen(function* () {
        const rawSpaceID = input.space_id ?? input.tenant_id
        const scope: Attention.TriageScope = input.scope ?? (rawSpaceID ? "space" : "personal")
        if (scope === "space") {
          const parsed = decodeTenantID(rawSpaceID)
          if (Option.isNone(parsed)) {
            return yield* new BwfError.InvalidRequestError({
              message: "space_id is required for space triage config.",
            })
          }
          yield* control.authorize(user.id, parsed.value, "channel.write")
          const saved = yield* Effect.tryPromise({
            try: async () => {
              const res = await options.targets.forwardSocial(
                parsed.value,
                new Request("https://social.internal/__bwf_internal__/triage/config", {
                  method: "PUT",
                  headers: {
                    "content-type": "application/json",
                    "x-bwf-tenant-id": parsed.value,
                    "x-bwf-user-id": user.id,
                  },
                  body: JSON.stringify({
                    enabled: input.enabled,
                    api_key: input.api_key,
                    base_url: input.base_url,
                    model: input.model,
                    updated_by: user.id,
                  }),
                }),
              )
              if (!res.ok) throw new Error(`Space triage config update failed (${res.status}).`)
              return decodeStoredTriageConfig(await res.json())
            },
            catch: () => new BwfError.ServiceUnavailableError({ message: "Space triage config is unreachable." }),
          })
          return toPublicTriageConfig(saved, "space", parsed.value, options.triage)
        }
        const saved = yield* Effect.tryPromise({
          try: async () => {
            const res = await options.targets.forwardUserHub(
              user.id,
              new Request("https://hub.internal/internal/triage/config", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  enabled: input.enabled,
                  api_key: input.api_key,
                  base_url: input.base_url,
                  model: input.model,
                }),
              }),
            )
            if (!res.ok) throw new Error(`Personal triage config update failed (${res.status}).`)
            return decodeStoredTriageConfig(await res.json())
          },
          catch: () => new BwfError.ServiceUnavailableError({ message: "User hub triage config is unreachable." }),
        })
        return toPublicTriageConfig(saved, "personal", null, options.triage)
      }),
    classify: (user, input) =>
      Effect.gen(function* () {
        const rawSpaceID = input.space_id ?? input.tenant_id
        const scope: Attention.TriageScope = input.scope ?? (rawSpaceID ? "space" : "personal")
        let spaceID: Tenant.ID | undefined
        if (scope === "space") {
          const parsed = decodeTenantID(rawSpaceID)
          if (Option.isNone(parsed)) {
            return yield* new BwfError.InvalidRequestError({
              message: "space_id is required for space triage classification.",
            })
          }
          yield* control.authorize(user.id, parsed.value, "channel.read")
          spaceID = parsed.value
        }
        const stored = yield* Effect.promise(() =>
          fetchStoredTriageConfig({
            targets: options.targets,
            scope,
            userID: scope === "personal" ? user.id : undefined,
            spaceID,
          }),
        )
        const effectiveConfig = resolveEffectiveTriageConfig(stored, options.triage)
        const loadedRules = yield* Effect.promise(() =>
          loadStandingRules({
            targets: options.targets,
            scope,
            userID: scope === "personal" ? user.id : undefined,
            spaceID,
            projectID: input.project_id,
          }),
        )
        const nearbyContext = yield* Effect.promise(() =>
          loadNearbyContext({
            targets: options.targets,
            userID: user.id,
            scope,
            spaceID: spaceID ?? null,
            sender: input.sender ?? null,
          }),
        )
        const combinedRules = [...loadedRules, ...(input.standing_rules ?? [])]
        const combinedNearby = [...(input.nearby_context ?? []), ...nearbyContext]
        return yield* Effect.promise(() =>
          AttentionTriage.classify(
            {
              sender: input.sender,
              subject: input.subject,
              body: input.body,
              thread_context: input.thread_context,
              nearby_context: combinedNearby,
              standing_rules: combinedRules,
            },
            effectiveConfig,
          ),
        )
      }),
  })

  const services = Layer.mergeAll(
    Layer.succeed(OpenAuth.Service, auth),
    Layer.succeed(ControlPlaneStore.Service, store),
    Layer.succeed(ControlPlane.Service, control),
    Layer.succeed(VoiceToken, voiceToken),
    Layer.succeed(SocialSync, socialSync),
    Layer.succeed(OpenCodeBridge, openCodeBridge),
    Layer.succeed(InviteMailer, inviteMailer),
    Layer.succeed(HubPublisher, hubPublisher),
    Layer.succeed(UserHubBridge, userHubBridge),
    Layer.succeed(TriageBridge, triageBridge),
    Layer.succeed(SandboxGit, sandboxGit),
    Layer.succeed(GitHubApp.Service, github),
    Layer.succeed(Braid.Service, braid),
  )

  const apiLayer = HttpApiBuilder.layer(BwfApi, { openapiPath: "/api/openapi.json" }).pipe(
    Layer.provide(controlPlaneHandlers),
    Layer.provide(authMiddlewareLayer.pipe(Layer.provide(services))),
    HttpRouter.provideRequest(services),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(HttpRouter.layer),
  )

  let cachedControlPlaneFetch: ((request: Request) => Promise<Response>) | undefined
  const getControlPlaneFetch = Effect.fnUntraced(function* () {
    if (cachedControlPlaneFetch) return cachedControlPlaneFetch
    const apiContext = yield* Layer.build(apiLayer)
    cachedControlPlaneFetch = Context.get(apiContext, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(apiContext))
    return cachedControlPlaneFetch
  })

  const authenticate = Effect.fnUntraced(function* (request: Request, isPreview: boolean, allowBasic: boolean) {
    const url = new URL(request.url)
    const queryToken = url.searchParams.get("auth_token")
    const cookieToken = isPreview ? readCookie(request.headers.get("cookie"), PREVIEW_COOKIE_NAME) : undefined

    // On preview hosts, prefer the isolated preview cookie so apps inside the preview can send
    // their own Authorization headers without colliding with BWF authentication.
    const usedPreviewCookie = isPreview && Boolean(cookieToken) && !queryToken
    const token = usedPreviewCookie
      ? cookieToken
      : isPreview && queryToken
        ? queryToken
        : (OpenAuth.extractRequestToken(request.headers.get("authorization"), queryToken ?? cookieToken) ??
          // The desktop's OpenCode client can only send Basic, so on its route the password is the token.
          (allowBasic ? OpenAuth.extractBasicPassword(request.headers.get("authorization")) : undefined))
    if (!token) return undefined
    if (AttentionMcp.isAgentToken(token)) {
      return yield* new BwfError.ForbiddenError({
        message: "Scoped external agent tokens cannot access human session routes.",
      })
    }
    const subject = yield* auth.verifyToken(token)
    const now = yield* Clock.currentTimeMillis
    return {
      token,
      fromQuery:
        queryToken !== null && queryToken.length > 0 && !usedPreviewCookie && !request.headers.get("authorization"),
      usedPreviewCookie,
      user: new User.Info({
        id: subject.userID,
        email: subject.email,
        name: subject.name,
        avatarURL: subject.avatarURL,
        createdAt: now,
        updatedAt: now,
      }),
    }
  })

  const authorizeEdge = Effect.fnUntraced(function* (
    userID: User.ID,
    tenantID: Tenant.ID,
    action: Rbac.Action,
    bypassCache: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis
    if (!bypassCache) {
      const cached = getCachedMembership(userID, tenantID, now)
      if (cached !== undefined) {
        yield* Rbac.requirePermission(cached.role, action)
        return cached
      }
    }
    const membership = yield* control.authorize(userID, tenantID, action)
    const member = { role: membership.role, name: membership.name, email: membership.email }
    setCachedMembership(userID, tenantID, member, now)
    return member
  })

  /**
   * GitHub returns here after a member authorizes the App. The signed state names the tenant and
   * member; GitHub's answer names the installations that member can reach, and only those are linked.
   */
  const finishGitHubConnect = Effect.fnUntraced(function* (url: URL) {
    const code = url.searchParams.get("code")
    const state = url.searchParams.get("state")
    if (!code || !state) {
      return yield* new BwfError.InvalidRequestError({ message: "GitHub didn't send back a sign-in. Try again." })
    }
    const started = yield* github.verifyState(state)
    const membership = yield* control.authorize(started.userID, started.tenantID, "tenant.manage")
    const reachable = yield* github.userInstallations(code)
    if (reachable.length === 0) {
      return callbackPage(
        200,
        "Install the GitHub App first",
        `Your GitHub account can't reach any installation of the Build with Friends app yet. <a href="${escapeHtml(github.installURL)}">Install it</a> on the accounts whose repositories ${escapeHtml(membership.tenant.name)} should use, then connect GitHub again from the app.`,
      )
    }
    const now = yield* Clock.currentTimeMillis
    const linked = yield* store.addGitHubInstallations({
      tenantID: started.tenantID,
      installations: reachable,
      addedBy: started.userID,
      now,
    })
    yield* syncTenantGit(started.tenantID)
    return callbackPage(
      200,
      "GitHub connected",
      `Go back to Build with Friends and choose which repositories of ${linked
        .map((installation) => `<strong>${escapeHtml(installation.account)}</strong>`)
        .join(", ")} ${escapeHtml(membership.tenant.name)} uses. You can close this tab.`,
    )
  })

  const finishLinearConnect = Effect.fnUntraced(function* (url: URL) {
    if (url.searchParams.get("error") === "access_denied") {
      return callbackPage(200, "Linear isn't connected", "Nothing was changed. You can close this tab.")
    }
    const code = url.searchParams.get("code")
    const [rawTenantID, nonce] = (url.searchParams.get("state") ?? "").split(".")
    const tenantID = Schema.decodeUnknownOption(Tenant.ID)(rawTenantID)
    if (!code || !nonce || Option.isNone(tenantID)) {
      return yield* new BwfError.InvalidRequestError({ message: "Linear didn't send back a sign-in. Try again." })
    }
    const answer = yield* Effect.tryPromise({
      try: async () => {
        const response = await options.targets.forwardSocial(
          tenantID.value,
          new Request("https://social.internal/__bwf_internal__/linear/callback", {
            method: "POST",
            headers: { "content-type": "application/json", "x-bwf-tenant-id": tenantID.value },
            body: JSON.stringify({ code, nonce }),
          }),
        )
        return { ok: response.ok, body: decodeLinearCallback(await response.text()) }
      },
      catch: () => new BwfError.ServiceUnavailableError({ message: "The space can't be reached right now." }),
    })
    const body = Option.getOrUndefined(answer.body)
    if (!answer.ok || !body?.workspace) {
      return yield* new BwfError.InvalidRequestError({ message: body?.message ?? "Linear didn't accept the sign-in." })
    }
    return callbackPage(
      200,
      "Linear connected",
      `Signed in to <strong>${escapeHtml(body.workspace)}</strong>. Close this tab and go back to Build with Friends to choose a team.`,
    )
  })

  const runtimeContext = yield* Effect.context<Scope.Scope>()
  const run = Effect.runPromiseWith(runtimeContext)

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const canonicalSegments = GatewayRouting.parseCanonicalSegments(url.pathname)
    const lowerSegments = canonicalSegments?.map((segment) => segment.toLowerCase())
    if (
      lowerSegments &&
      lowerSegments.length === 3 &&
      lowerSegments[0] === "u" &&
      ((lowerSegments[1] === "memory" && (lowerSegments[2] === "personal" || lowerSegments[2] === "teach")) ||
        (lowerSegments[1] === "preferences" && (lowerSegments[2] === "view" || lowerSegments[2] === "spotlights")))
    ) {
      return run(
        Effect.gen(function* () {
          const verified = yield* authenticate(request, false, false)
          if (!verified) return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
          const { user } = verified
          if (lowerSegments[1] === "memory" && lowerSegments[2] === "personal") {
            if (request.method === "GET") {
              return yield* Effect.tryPromise({
                try: () =>
                  options.targets.forwardUserHub(
                    user.id,
                    new Request(`https://hub.internal/internal/memory/personal${url.search}`, {
                      method: "GET",
                      headers: { "x-bwf-user-id": user.id },
                    }),
                  ),
                catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
              })
            }
            if (request.method === "PUT") {
              const body = yield* Effect.promise(() => request.text())
              return yield* Effect.tryPromise({
                try: () =>
                  options.targets.forwardUserHub(
                    user.id,
                    new Request("https://hub.internal/internal/memory/personal", {
                      method: "PUT",
                      headers: {
                        "content-type": "application/json",
                        "x-bwf-user-id": user.id,
                      },
                      body,
                    }),
                  ),
                catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
              })
            }
            return jsonError(405, "Bwf.InvalidRequestError", "Use GET or PUT.")
          }
          if (lowerSegments[1] === "memory" && lowerSegments[2] === "teach") {
            if (request.method !== "POST") return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
            const body = yield* Effect.promise(() => request.text())
            return yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request("https://hub.internal/internal/memory/teach", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-bwf-user-id": user.id,
                    },
                    body,
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          if (lowerSegments[2] === "spotlights") {
            if (request.method !== "GET" && request.method !== "POST") {
              return jsonError(405, "Bwf.InvalidRequestError", "Use GET or POST.")
            }
            const body = request.method === "POST" ? yield* Effect.promise(() => request.text()) : undefined
            return yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request("https://hub.internal/internal/preferences/spotlights", {
                    method: request.method,
                    headers: { "content-type": "application/json", "x-bwf-user-id": user.id },
                    ...(body === undefined ? null : { body }),
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          if (request.method === "GET") {
            return yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request("https://hub.internal/internal/preferences/view", {
                    method: "GET",
                    headers: { "x-bwf-user-id": user.id },
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          if (request.method === "PUT") {
            const body = yield* Effect.promise(() => request.text())
            return yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request("https://hub.internal/internal/preferences/view", {
                    method: "PUT",
                    headers: {
                      "content-type": "application/json",
                      "x-bwf-user-id": user.id,
                    },
                    body,
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          return jsonError(405, "Bwf.InvalidRequestError", "Use GET or PUT.")
        }).pipe(
          Effect.provide(services),
          Effect.catch((error) => Effect.succeed(errorToResponse(error))),
        ),
      )
    }

    const route = GatewayRouting.classifyRequest(url, request.method, options.domains)

    if (route.kind === "not-found") {
      return jsonError(404, "Bwf.NotFoundError", "Route not found.")
    }

    if (route.kind === "invite-link") {
      if (route.step === "page" || route.step === "join") {
        const verdict = inviteRateLimiter.take(route.step, clientIP(request), Date.now())
        if (!verdict.allowed) {
          const locale =
            parseLocale(url.searchParams.get("lang")) ??
            parseLocale(readCookie(request.headers.get("cookie"), LOCALE_COOKIE)) ??
            detectLocale(request.headers.get("accept-language"))
          return inviteProblemPage({
            status: 429,
            locale,
            title: t(locale, "services.invite.error.rate_limited_title"),
            message: t(locale, "services.invite.error.rate_limited_message"),
            retryAfterSeconds: verdict.retryAfterSeconds,
          })
        }
      }
      return run(serveInviteLink({ route, request, url, options: options.inviteLinks }).pipe(Effect.provide(services)))
    }

    if (route.kind === "control-plane" && (route.pathname === UNFURL_PATH || route.pathname === FAVICON_PATH)) {
      if (request.method !== "GET") {
        return jsonError(405, "Bwf.InvalidRequestError", "Use GET.")
      }
      return run(
        Effect.gen(function* () {
          const verified = yield* authenticate(request, false, false)
          if (!verified) {
            return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
          }
          return yield* Effect.promise(() =>
            route.pathname === UNFURL_PATH ? handleUnfurl(request, url) : handleFavicon(request, url),
          )
        }),
      )
    }

    if (route.kind === "control-plane" && route.pathname === VOICE_TRANSCRIBE_PATH) {
      if (request.method !== "POST") {
        return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
      }
      return run(
        Effect.gen(function* () {
          const verified = yield* authenticate(request, false, false)
          if (!verified) {
            return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
          }
          const user = verified.user
          const parsed = yield* Effect.tryPromise({
            try: () => parseVoiceTranscribeRequest(request, url),
            catch: () => new BwfError.InvalidRequestError({ message: "Malformed voice transcription request body." }),
          })
          if (parsed.audio.byteLength === 0) {
            return jsonError(400, "Bwf.InvalidRequestError", "Audio payload must not be empty.")
          }

          let spaceID: Tenant.ID | undefined
          if (parsed.rawSpaceID) {
            const decodedSpace = decodeTenantID(parsed.rawSpaceID)
            if (Option.isNone(decodedSpace)) {
              return jsonError(400, "Bwf.InvalidRequestError", "Invalid space_id.")
            }
            spaceID = decodedSpace.value
            yield* authorizeEdge(user.id, spaceID, "agent.prompt", true)
          } else {
            const memberships = yield* store.listTenantsForUser(user.id)
            if (memberships.length > 0 && memberships.every((entry) => !Rbac.allows(entry.role, "agent.prompt"))) {
              return jsonError(403, "Bwf.ForbiddenError", "You do not have permission to use voice transcription.")
            }
          }

          const personalRules = yield* Effect.promise(() =>
            loadStandingRules({
              targets: options.targets,
              scope: "personal",
              userID: user.id,
            }),
          )
          const spaceRules = spaceID
            ? yield* Effect.promise(() =>
                loadStandingRules({
                  targets: options.targets,
                  scope: "space",
                  spaceID,
                  projectID: parsed.projectID,
                }),
              )
            : []

          const sttConfig = resolveSttConfig(options.stt)
          const outcome = yield* Effect.promise(() =>
            AttentionStt.transcribe(
              {
                audio: parsed.audio,
                contentType: parsed.contentType,
                filename: parsed.filename,
                mode: parsed.mode,
                styleHint: parsed.styleHint,
                standingRules: [...personalRules, ...spaceRules],
                explicitTranscript: request.headers.get("x-e2e-transcript"),
              },
              sttConfig,
            ),
          )
          if (!outcome.ok) {
            const tag = outcome.status === 400 ? "Bwf.InvalidRequestError" : "Bwf.ServiceUnavailableError"
            return jsonError(outcome.status, tag, outcome.message)
          }
          return new Response(JSON.stringify(outcome.result), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }).pipe(
          Effect.provide(services),
          Effect.catch((error) => Effect.succeed(errorToResponse(error))),
        ),
      )
    }

    if (route.kind === "control-plane" && route.pathname === TELEMETRY_INGEST_PATH) {
      if (request.method !== "POST") {
        return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
      }
      return run(
        Effect.gen(function* () {
          const rawBearer = OpenAuth.extractRequestToken(request.headers.get("authorization"), null)
          let userID: User.ID | undefined
          if (rawBearer && AttentionMcp.isAgentToken(rawBearer)) {
            const tokenHash = yield* Effect.promise(() => AttentionMcp.hashAgentToken(rawBearer))
            const tokenRecord = yield* store.findAgentApiTokenByHash(tokenHash)
            const now = yield* Clock.currentTimeMillis
            if (
              !tokenRecord ||
              !AttentionMcp.constantTimeEqual(tokenRecord.tokenHash, tokenHash) ||
              tokenRecord.revokedAt !== null ||
              (tokenRecord.expiresAt !== null && tokenRecord.expiresAt <= now)
            ) {
              return jsonError(401, "Bwf.UnauthorizedError", "Agent API token is invalid, revoked, or expired.")
            }
            yield* store.touchAgentApiTokenLastUsed(tokenRecord.id, now).pipe(Effect.ignore)
            userID = tokenRecord.userID
          } else {
            const verified = yield* authenticate(request, false, false)
            if (!verified) {
              return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
            }
            userID = verified.user.id
          }
          return yield* Effect.promise(() =>
            handleTelemetryIngest({
              request,
              userID,
              options: options.telemetry,
            }),
          )
        }).pipe(
          Effect.provide(services),
          Effect.catch((error) => Effect.succeed(errorToResponse(error))),
        ),
      )
    }

    if (
      route.kind === "control-plane" &&
      (route.pathname === ACCOUNT_EMAILS_PREFIX || route.pathname.startsWith(`${ACCOUNT_EMAILS_PREFIX}/`))
    ) {
      return handleAccountRoute({
        request,
        pathname: route.pathname,
        auth,
        store,
        sendLinkCodeEmail: options.sendLinkCodeEmail,
      })
    }

    if (
      route.kind === "control-plane" &&
      [PROFILE_PATH, PICTURES_PATH].some((path) => route.pathname === path || route.pathname.startsWith(`${path}/`))
    ) {
      return handleProfileRoute({
        request,
        pathname: route.pathname,
        auth,
        store,
        pictures: options.pictures,
        publish: hubPublisher.publish,
      })
    }

    if (route.kind === "control-plane" && route.pathname === MCP_PATH) {
      return handleMcp({
        request,
        store,
        github,
        braid,
        targets: options.targets,
        triage: options.triage,
        sendLinkCodeEmail: options.sendLinkCodeEmail,
        vault: options.secretVault,
        appDomain: options.domains.appDomain,
      })
    }

    if (
      options.secretVault &&
      (url.pathname.startsWith("/secrets/intake/") || url.pathname === "/api/secrets/inbox/webhook")
    ) {
      const publicSecretRes = await handlePublicSecretRoute({
        request,
        url,
        vault: options.secretVault,
        inboxWebhookSecret: options.secretInboxWebhookSecret,
      })
      if (publicSecretRes) return publicSecretRes
    }

    const secretVault = options.secretVault
    if (secretVault && url.pathname.startsWith("/api/secrets")) {
      return run(
        Effect.gen(function* () {
          const rawSpace = url.searchParams.get("space_id") ?? request.headers.get("x-bwf-space-id") ?? undefined
          const parsedTenant = decodeTenantID(rawSpace)
          if (rawSpace !== undefined && Option.isNone(parsedTenant)) {
            return jsonError(400, "Bwf.InvalidRequestError", "Invalid space_id.")
          }
          const rawBearer = OpenAuth.extractRequestToken(request.headers.get("authorization"), null)
          let actor: SecretRouteActor
          let tokenScopes: ReadonlyArray<string> | undefined

          if (rawBearer && AttentionMcp.isAgentToken(rawBearer)) {
            const tokenHash = yield* Effect.promise(() => AttentionMcp.hashAgentToken(rawBearer))
            const tokenRecord = yield* store.findAgentApiTokenByHash(tokenHash)
            const now = yield* Clock.currentTimeMillis
            if (
              !tokenRecord ||
              !AttentionMcp.constantTimeEqual(tokenRecord.tokenHash, tokenHash) ||
              tokenRecord.revokedAt !== null ||
              (tokenRecord.expiresAt !== null && tokenRecord.expiresAt <= now)
            ) {
              return jsonError(401, "Bwf.UnauthorizedError", "Agent API token is invalid, revoked, or expired.")
            }
            yield* store.touchAgentApiTokenLastUsed(tokenRecord.id, now).pipe(Effect.ignore)
            if (tokenRecord.tenantID && Option.isSome(parsedTenant) && parsedTenant.value !== tokenRecord.tenantID) {
              return jsonError(403, "Bwf.ForbiddenError", "Agent token is scoped to a different space.")
            }
            const resolvedTenantID = Option.isSome(parsedTenant)
              ? parsedTenant.value
              : (tokenRecord.tenantID ??
                (yield* store.listTenantsForUser(tokenRecord.userID)).find((tenant) =>
                  Rbac.allows(tenant.role, "channel.write"),
                )?.id)
            const owner = yield* store.getUser(tokenRecord.userID)
            actor = {
              userID: tokenRecord.userID,
              email: owner?.email ?? `${tokenRecord.userID}@bwf.internal`,
              agentID: tokenRecord.id,
            }
            if (resolvedTenantID) {
              actor.tenantID = resolvedTenantID
            }
            tokenScopes = tokenRecord.scopes
          } else {
            const verified = yield* authenticate(request, false, false)
            if (!verified) return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
            actor = {
              userID: verified.user.id,
              email: verified.user.email,
            }
            if (Option.isSome(parsedTenant)) {
              actor.tenantID = parsedTenant.value
            }
          }

          // The vault trusts the actor's space, so membership is read from the store here and never from the cache.
          if (actor.tenantID) yield* control.authorize(actor.userID, actor.tenantID, "channel.write")

          const inboxEmails =
            url.pathname === "/api/secrets/inbox/latest"
              ? (yield* store.listUserEmails(actor.userID)).map((linked) => linked.email)
              : undefined

          const response = yield* Effect.promise(() =>
            handleAuthenticatedSecretRoute({
              request,
              url,
              actor,
              vault: secretVault,
              appDomain: options.domains.appDomain,
              tokenScopes,
              inboxEmails,
            }),
          )
          return response ?? jsonError(404, "Bwf.NotFoundError", "Secret route not found.")
        }).pipe(
          Effect.provide(services),
          Effect.catch((error) => Effect.succeed(errorToResponse(error))),
        ),
      )
    }

    if (route.kind === "control-plane" && route.pathname === GITHUB_WEBHOOK_PATH) {
      return handleGitHubWebhook({
        request,
        secret: options.githubWebhookSecret,
        store,
        forwardSocial: options.targets.forwardSocial,
      })
    }

    if (route.kind === "control-plane" && route.pathname === GITHUB_CALLBACK_PATH) {
      return run(
        finishGitHubConnect(url).pipe(
          Effect.provide(services),
          Effect.catch((error) =>
            Effect.succeed(callbackPage(400, "Couldn't connect GitHub", escapeHtml(error.message))),
          ),
        ),
      )
    }

    if (route.kind === "control-plane" && route.pathname === LINEAR_CALLBACK_PATH) {
      return run(
        finishLinearConnect(url).pipe(
          Effect.catch((error) =>
            Effect.succeed(callbackPage(400, "Couldn't connect Linear", escapeHtml(error.message))),
          ),
        ),
      )
    }

    if (route.kind === "control-plane") {
      const rateBucket =
        request.method === "GET" && /^\/api\/invite-links\/[^/]+$/u.test(route.pathname)
          ? ("page" as const)
          : request.method === "POST" && /^\/api\/invite-links\/[^/]+\/join$/u.test(route.pathname)
            ? ("join" as const)
            : request.method === "POST" && /^\/api\/tenants\/[^/]+\/invite-links$/u.test(route.pathname)
              ? ("create" as const)
              : undefined
      if (rateBucket) {
        const verdict = inviteRateLimiter.take(rateBucket, clientIP(request), Date.now())
        if (!verdict.allowed) {
          return new Response(
            JSON.stringify({
              _tag: "Bwf.RateLimitedError",
              message: "Too many invite requests. Try again shortly.",
            }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": String(verdict.retryAfterSeconds),
              },
            },
          )
        }
      }
      try {
        return await run(
          Effect.gen(function* () {
            const handler = yield* getControlPlaneFetch()
            return yield* Effect.promise(() => handler(request))
          }),
        )
      } catch {
        return jsonError(503, "Bwf.ServiceUnavailableError", "Control plane service temporarily unavailable.")
      }
    }

    return run(
      Effect.gen(function* () {
        if (route.kind === "opencode" && isTicketedTerminal(request, route.targetPath)) {
          const headers = new Headers(request.headers)
          for (const name of Array.from(headers.keys())) if (name.startsWith("x-bwf-")) headers.delete(name)
          headers.set("x-bwf-tenant-id", route.tenantID)
          const targetURL = new URL(url)
          targetURL.pathname = route.targetPath
          return yield* Effect.tryPromise({
            try: () => options.targets.forwardOpenCode(route.tenantID, new Request(targetURL, { headers })),
            catch: () => new BwfError.ServiceUnavailableError({ message: "Tenant agent runtime is unreachable." }),
          })
        }
        const verified = yield* authenticate(request, route.kind === "preview", route.kind === "opencode")
        if (!verified) return jsonError(401, "Bwf.UnauthorizedError", "Authentication required.")
        const { user } = verified
        const isWebSocketUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket"

        if (route.kind === "user-hub") {
          if (route.target === "ws") {
            if (!isWebSocketUpgrade) return jsonError(426, "Bwf.InvalidRequestError", "Expected a WebSocket upgrade.")
            // The hub is named by the verified user ID, so a socket can only ever reach its own user's log.
            const headers = new Headers(request.headers)
            headers.delete("authorization")
            const forwarded = new Request(stripQueryAuthToken(url), { method: request.method, headers })
            return yield* Effect.tryPromise({
              try: () => options.targets.forwardUserHub(user.id, forwarded),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          if (route.target === "attention-action" || route.target === "attention-reorder") {
            if (request.method !== "POST") return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
            const body = yield* Effect.promise(() => request.text())
            const parsedAction: AttentionActionInputLike =
              route.target === "attention-action" ? Option.getOrElse(decodeAttentionActionBody(body), () => ({})) : {}
            if (route.target === "attention-action") {
              yield* authorizeSpaceAttentionAction(user, parsedAction.id ?? parsedAction.dedup_key, parsedAction)
            }
            const targetPath =
              route.target === "attention-action" ? "/internal/attention/action" : "/internal/attention/reorder"
            const res = yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request(`https://hub.internal${targetPath}`, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-bwf-user-id": user.id,
                      "x-bwf-user-name": encodeURIComponent(user.name),
                    },
                    body,
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
            if (route.target === "attention-action" && res.ok) {
              const responseText = yield* Effect.promise(() => res.text())
              const parsedRes = decodeAttentionActionResult(responseText)
              if (Option.isSome(parsedRes) && "dedup_key" in parsedRes.value) {
                yield* handleAttentionActionSideEffects(user, parsedAction, parsedRes.value)
              }
              return new Response(responseText, {
                status: res.status,
                headers: { "content-type": "application/json" },
              })
            }
            return res
          }
          if (route.target === "outbound-cancel") {
            if (request.method !== "POST") return jsonError(405, "Bwf.InvalidRequestError", "Use POST.")
            return yield* Effect.tryPromise({
              try: () =>
                options.targets.forwardUserHub(
                  user.id,
                  new Request(`https://hub.internal/internal/outbound/${encodeURIComponent(route.outboundID)}/cancel`, {
                    method: "POST",
                    headers: {
                      "x-bwf-user-id": user.id,
                    },
                  }),
                ),
              catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
            })
          }
          if (request.method !== "GET") return jsonError(405, "Bwf.InvalidRequestError", "Use GET.")
          // Read the hub's state before the tables: anything that changes after it is replayed on resume.
          const stateText = yield* Effect.tryPromise({
            try: async () =>
              (
                await options.targets.forwardUserHub(user.id, new Request("https://hub.internal/internal/state"))
              ).text(),
            catch: () => new BwfError.ServiceUnavailableError({ message: "User hub is unreachable." }),
          })
          const hubState = decodeHubState(stateText)
          if (Option.isNone(hubState)) {
            return yield* new BwfError.ServiceUnavailableError({ message: "User hub returned an invalid state." })
          }
          const [tenants, invites] = yield* Effect.all([control.listTenants(user.id), control.listMyInvites(user.id)], {
            concurrency: "unbounded",
          })
          return new Response(
            encodeHubState(
              new Hub.State({
                epoch: hubState.value.epoch,
                seq: hubState.value.head,
                tenants,
                invites,
                attention: hubState.value.attention,
              }),
            ),
            { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
          )
        }

        if (route.kind === "preview") {
          const viewer = yield* authorizeEdge(user.id, route.tenantID, "preview.view", isWebSocketUpgrade)
          if (verified.fromQuery && (request.method === "GET" || request.method === "HEAD")) {
            const cleanURL = stripQueryAuthToken(url)
            cleanURL.pathname = route.targetPath
            return new Response(null, {
              status: 302,
              headers: {
                location: cleanURL.toString(),
                "set-cookie": `${PREVIEW_COOKIE_NAME}=${encodeURIComponent(verified.token)}; HttpOnly; Secure; SameSite=Lax; Path=/`,
                "cache-control": "no-store",
              },
            })
          }
          // Only a Build channel has compute; its preview reaches the sandbox its AI session works in.
          const channel = yield* store.getChannel(route.tenantID, route.channelID)
          if (!channel || channel.kind !== "build") {
            return jsonError(404, "Bwf.NotFoundError", "Preview not found.")
          }
          const sandboxKey = AgentSandbox.sandboxID(route.tenantID, Channel.workspaceID(channel.id))
          const cleanURL = stripQueryAuthToken(url)
          cleanURL.pathname = route.targetPath
          const forwarded = stripAuthAndStampActor(
            new Request(cleanURL, request),
            route.tenantID,
            as(user, viewer),
            "preview",
            {
              stripAuthorization: !verified.usedPreviewCookie,
              stripPreviewCookie: true,
              previewPort: route.port,
            },
          )
          return yield* Effect.tryPromise({
            try: () => options.targets.forwardPreview(route.channelID, route.tenantID, forwarded, sandboxKey),
            catch: () => new BwfError.ServiceUnavailableError({ message: "Preview sandbox is unreachable." }),
          })
        }

        if (route.kind === "social") {
          if (
            route.targetPath === "/internal" ||
            route.targetPath.startsWith("/internal/") ||
            route.targetPath === "/__bwf_internal__" ||
            route.targetPath.startsWith("/__bwf_internal__/")
          ) {
            return jsonError(404, "Bwf.NotFoundError", "Route not found.")
          }
          // A recovery head also authorizes displaying the local cache. Never use a
          // cached role for that decision, a replay page or a socket upgrade.
          const history = /^\/(?:sync|messages)\/(.*)$/u.exec(route.targetPath)
          // Legacy project reads and edits share the snapshot's access boundary.
          // A stale role must never stamp a viewer's decision as a member's.
          const project = /^\/projects\/([^/]+)\/(.+)$/u.exec(route.targetPath)
          const projectWindow = project?.[2] === "sync"
          const inventory = route.targetPath === "/inventory"
          const isSearch = route.targetPath === "/search"
          const heads = route.targetPath === "/heads"
          const isLeaveRoute = request.method === "POST" && route.targetPath === "/leave"
          const isOutboundRoute =
            request.method === "POST" &&
            (route.targetPath === "/outbound" || /^\/outbound\/[^/]+\/cancel$/u.test(route.targetPath))
          const isHandoffRoute = request.method === "POST" && /^\/attention\/[^/]+\/handoff$/u.test(route.targetPath)
          const isUpsertRoute = request.method === "POST" && route.targetPath === "/attention/upsert"
          const isClaimRoute =
            request.method === "POST" &&
            (route.targetPath === "/attention/claim" || /^\/attention\/[^/]+\/claim$/u.test(route.targetPath))
          const isProjectMemoryWrite =
            (request.method === "PUT" && /^\/projects\/[^/]+\/memory$/u.test(route.targetPath)) ||
            (request.method === "POST" && /^\/projects\/[^/]+\/memory\/teach$/u.test(route.targetPath))
          const isMediaUploadRoute = request.method === "POST" && route.targetPath === "/media"
          const isLinearRoute = route.targetPath === "/linear" || route.targetPath.startsWith("/linear/")
          const isLinearSetup = isLinearRoute && (request.method !== "GET" || route.targetPath !== "/linear")
          const isProjectSteerRoute =
            request.method === "POST" &&
            (/^\/projects\/[^/]+\/steer$/u.test(route.targetPath) ||
              /^\/projects\/[^/]+\/threads\/[^/]+\/steer$/u.test(route.targetPath))
          const isStagingRoute =
            request.method === "POST" && (route.targetPath === "/staging/reset" || route.targetPath === "/staging/seed")
          const requiredAction: Rbac.Action = isProjectSteerRoute
            ? "agent.prompt"
            : isLinearSetup || isStagingRoute
              ? "tenant.manage"
              : (project && request.method !== "GET") ||
                  isMediaUploadRoute ||
                  isOutboundRoute ||
                  isHandoffRoute ||
                  isUpsertRoute ||
                  isClaimRoute ||
                  isProjectMemoryWrite
                ? "channel.write"
                : "channel.read"
          const bypassCache =
            isWebSocketUpgrade ||
            !!history ||
            !!project ||
            inventory ||
            heads ||
            isLeaveRoute ||
            isMediaUploadRoute ||
            isLinearSetup ||
            isStagingRoute ||
            isOutboundRoute ||
            isHandoffRoute ||
            isUpsertRoute ||
            isClaimRoute ||
            isProjectMemoryWrite ||
            isProjectSteerRoute
          const member = yield* authorizeEdge(user.id, route.tenantID, requiredAction, bypassCache)
          if (isStagingRoute) {
            if (member.role !== "owner") {
              return jsonError(403, "Bwf.ForbiddenError", "Only space owners may run staging seed or reset.")
            }
            const membership = yield* store.getMembership(route.tenantID, user.id)
            const slug = membership?.tenant.slug
            if (!slug || (slug !== "open-games" && !slug.startsWith("staging-"))) {
              return jsonError(
                403,
                "Bwf.ForbiddenError",
                "Staging seed/reset is only enabled for open-games or staging-* spaces.",
              )
            }
          }
          const role = member.role
          const actor = as(user, member)
          if ((inventory || isSearch || projectWindow || heads) && (isWebSocketUpgrade || request.method !== "GET")) {
            return jsonError(405, "Bwf.InvalidRequestError", "Use GET.")
          }
          if (isSearch) {
            const q = url.searchParams.get("q") ?? url.searchParams.get("query") ?? ""
            const rawKinds = url.searchParams.get("kinds") ?? undefined
            const scopeID = url.searchParams.get("scope") ?? url.searchParams.get("scope_id") ?? undefined
            const author = url.searchParams.get("author") ?? undefined
            const afterRaw = url.searchParams.get("after")
            const beforeRaw = url.searchParams.get("before")
            const limitRaw = url.searchParams.get("limit")
            const offsetRaw = url.searchParams.get("offset")
            const searchID = url.searchParams.get("search_id") ?? url.searchParams.get("searchID") ?? undefined
            const result = yield* Effect.tryPromise({
              try: () =>
                executeUnifiedSearch({
                  tenantID: route.tenantID,
                  userID: user.id,
                  query: q,
                  kinds: parseKinds(rawKinds),
                  scopeID,
                  author,
                  after: afterRaw ? Number(afterRaw) : undefined,
                  before: beforeRaw ? Number(beforeRaw) : undefined,
                  limit: limitRaw ? Number(limitRaw) : 20,
                  offset: offsetRaw ? Number(offsetRaw) : 0,
                  searchID,
                  store,
                  targets: options.targets,
                  braid,
                  github,
                }),
              catch: () => new BwfError.ServiceUnavailableError({ message: "Search failed." }),
            })
            return Response.json(result, { headers: { "cache-control": "no-store" } })
          }
          if (inventory) {
            const { channels, projects } = yield* control.listAuthorizedInventory(route.tenantID)
            return yield* windowResponse(request, Response.json({ channels, projects }))
          }
          if (project) {
            const id = decodeSocialProject(project[1])
            if (Option.isNone(id) || !(yield* store.getProject(route.tenantID, id.value))) {
              return jsonError(404, "Bwf.NotFoundError", "Project not found.")
            }
          }
          if (history) {
            const channel = decodeSocialChannel(history[1])
            if (isWebSocketUpgrade || request.method !== "GET" || Option.isNone(channel)) {
              return jsonError(400, "Bwf.InvalidRequestError", "Invalid channel history request.")
            }
            if (!(yield* store.getChannel(route.tenantID, channel.value))) {
              return jsonError(404, "Bwf.NotFoundError", "Channel not found.")
            }
          }
          const targetURL = stripQueryAuthToken(url)
          targetURL.pathname = route.targetPath

          if (isHandoffRoute) {
            const rawBody = yield* Effect.tryPromise({
              try: () => request.text(),
              catch: () => new BwfError.InvalidRequestError({ message: "Could not read handoff request body." }),
            })
            const targetOpt = Schema.decodeUnknownOption(
              Schema.fromJsonString(Schema.Struct({ target_user_id: User.ID })),
            )(rawBody)
            const targetMembership = Option.isSome(targetOpt)
              ? yield* store.getMembership(route.tenantID, targetOpt.value.target_user_id)
              : undefined
            if (Option.isSome(targetOpt) && !targetMembership) {
              return jsonError(403, "Bwf.ForbiddenError", "Target user is not a member of this space.")
            }
            const stampOptions: StampedHeaderOptions = {
              stripAuthorization: true,
              stripPreviewCookie: false,
            }
            if (targetMembership) {
              stampOptions.targetMemberRole = targetMembership.role
            }
            const headers = buildStampedHeaders(request, route.tenantID, actor, role, stampOptions)
            const forwarded = new Request(targetURL, {
              method: request.method,
              headers,
              body: rawBody,
            })
            return yield* Effect.tryPromise({
              try: () => options.targets.forwardSocial(route.tenantID, forwarded),
              catch: () => new BwfError.ServiceUnavailableError({ message: "Tenant social hub is unreachable." }),
            })
          }

          if (isLeaveRoute) {
            yield* store.removeMember(route.tenantID, user.id)
            invalidateMembership(route.tenantID, user.id)
          }
          const forwarded = stripAuthAndStampActor(new Request(targetURL, request), route.tenantID, actor, role, {
            stripAuthorization: true,
            stripPreviewCookie: false,
          })
          const socialAuthEpoch = getMembershipEpoch(user.id, route.tenantID)
          if (socialAuthEpoch > 0) {
            forwarded.headers.set(MemberGate.epochHeader, String(socialAuthEpoch))
          }
          // An older gateway also strips client x-bwf-* headers, but cannot
          // attest fresh authorization. Keep new owner routes closed behind it.
          if (
            projectWindow ||
            project?.[2] === "cards/status" ||
            project?.[2] === "cards/patch" ||
            heads ||
            route.targetPath.startsWith("/sync/") ||
            (route.targetPath.startsWith("/messages/") && request.headers.get("x-bwf-sync") === "1")
          ) {
            forwarded.headers.set("x-bwf-sync", "1")
          }
          const response = yield* Effect.tryPromise({
            try: () => options.targets.forwardSocial(route.tenantID, forwarded),
            catch: () => new BwfError.ServiceUnavailableError({ message: "Tenant social hub is unreachable." }),
          })
          const socket = response.webSocket
          if (socket) {
            // The membership update may have reached Social before it registered
            // this socket. Keep the initial snapshot private until the recheck.
            const discard = () => {
              socket.accept()
              socket.close(1000, "Access changed")
            }
            const current = yield* control
              .authorize(user.id, route.tenantID, "channel.read")
              .pipe(Effect.onError(() => Effect.sync(discard)))
            if (current.role !== role) {
              discard()
              return jsonError(503, "Bwf.ServiceUnavailableError", "Role changed while connecting. Reconnect.")
            }
          }
          return projectWindow ? yield* windowResponse(request, response) : response
        }

        // A different isolate can retain a positive role after removal or
        // downgrade. Reauthorize the event feed, session reads and mutations
        // even if a reconnect, child read or write carries no sync header.
        const session = route.targetPath === "/api/session" || route.targetPath.startsWith("/api/session/")
        const sessionWindow =
          request.method === "GET" &&
          !isWebSocketUpgrade &&
          request.headers.get("x-bwf-sync") === "1" &&
          /^\/api\/session\/[^/]+\/message$/u.test(route.targetPath)
        const member = yield* authorizeEdge(
          user.id,
          route.tenantID,
          route.requiredAction,
          isWebSocketUpgrade || session || route.isPromptSubmission || route.targetPath === "/api/event",
        )
        const targetURL = stripQueryAuthToken(url)
        targetURL.pathname = route.targetPath
        const forwarded = yield* prepareOpenCodeRequest(
          request,
          targetURL,
          route.tenantID,
          as(user, member),
          member.role,
          route.isPromptSubmission,
          route.isSessionImport,
        )
        const openCodeAuthEpoch = getMembershipEpoch(user.id, route.tenantID)
        if (openCodeAuthEpoch > 0) {
          forwarded.headers.set(MemberGate.epochHeader, String(openCodeAuthEpoch))
        }
        if (sessionWindow) {
          forwarded.headers.delete("if-none-match")
          forwarded.headers.delete("x-bwf-sync")
        }
        const response = yield* Effect.tryPromise({
          try: () => options.targets.forwardOpenCode(route.tenantID, forwarded),
          catch: () => new BwfError.ServiceUnavailableError({ message: "Tenant agent runtime is unreachable." }),
        })
        if (route.targetPath === "/api/event" && response.ok && response.body) {
          // A removal may have reached the owner while the stream was opening.
          // Recheck after registration, before handing any events to the client.
          const body = response.body
          yield* control
            .authorize(user.id, route.tenantID, route.requiredAction)
            .pipe(Effect.onError(() => Effect.promise(() => body.cancel().catch(() => {}))))
        }
        return sessionWindow ? yield* windowResponse(request, response) : response
      }).pipe(
        Effect.catch((error) => Effect.succeed(errorToResponse(error))),
        Effect.catchDefect(() =>
          Effect.succeed(jsonError(503, "Bwf.ServiceUnavailableError", "Edge gateway encountered an upstream error.")),
        ),
      ),
    )
  }
})

// Compare the complete authorized representation when it fits within 4 MiB.
// Larger snapshots stream straight through without an ETag so sync never stalls.
function windowResponse(request: Request, response: Response) {
  return Effect.tryPromise({
    try: async () => {
      if (response.status !== 200 || !response.body) return response
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        const value: unknown = chunk.value
        if (!ArrayBuffer.isView(value)) continue
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        chunks.push(bytes)
        length += bytes.byteLength
        if (length > 4 * 1024 * 1024) {
          let index = 0
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (index < chunks.length) {
                controller.enqueue(chunks[index])
                index += 1
                if (index === chunks.length) chunks.length = 0
                return
              }
              const next = await reader.read()
              if (next.done) {
                controller.close()
                return
              }
              const nextValue: unknown = next.value
              if (ArrayBuffer.isView(nextValue)) {
                controller.enqueue(new Uint8Array(nextValue.buffer, nextValue.byteOffset, nextValue.byteLength))
              }
            },
            cancel(reason) {
              chunks.length = 0
              return reader.cancel(reason)
            },
          })
          return new Response(stream, {
            headers: {
              "cache-control": "private, no-store",
              "content-type": "application/json",
              "x-bwf-window-truncated": "1",
            },
          })
        }
      }
      const data = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) {
        data.set(chunk, offset)
        offset += chunk.byteLength
      }
      const tag = `"${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", data))))}"`
      const headers = { "cache-control": "private, no-store", etag: tag, "content-type": "application/json" }
      return request.headers.get("if-none-match") === tag
        ? new Response(null, { status: 304, headers })
        : new Response(data, { headers })
    },
    catch: () => new BwfError.ServiceUnavailableError({ message: "Could not read sync window." }),
  })
}

/**
 * Whether the request opens a terminal with a ticket. OpenCode's clients send nothing else there, so the terminal's
 * server is what checks it: the ticket works once, for a minute, and a member had to sign in to get it.
 */
function isTicketedTerminal(request: Request, targetPath: string): boolean {
  if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") return false
  if (request.headers.has("authorization")) return false
  if (!/^\/api\/experimental\/persistent-pty\/pty_[^/]+\/connect$/u.test(targetPath)) return false
  const query = new URL(request.url).searchParams
  return Boolean(query.get("ticket")) && !query.has("auth_token")
}

/**
 * Removes only `auth_token` parameters from the raw query string without re-serializing unrelated
 * parameters, preserving Vite's valueless asset flags (`?raw`, `?url`, `?worker`) verbatim.
 */
function stripQueryAuthToken(url: URL): URL {
  const rawSearch = url.search
  if (!rawSearch || !rawSearch.includes("auth_token")) {
    return new URL(url.toString())
  }
  const kept = rawSearch
    .slice(1)
    .split("&")
    .filter((part) => {
      const eqIdx = part.indexOf("=")
      const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx)
      try {
        return decodeURIComponent(rawKey) !== "auth_token"
      } catch {
        return rawKey !== "auth_token"
      }
    })
  const next = new URL(url.toString())
  next.search = kept.length > 0 ? `?${kept.join("&")}` : ""
  return next
}

function stripCookieName(cookieHeader: string, name: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const idx = part.indexOf("=")
      return idx === -1 ? true : part.slice(0, idx).trim() !== name
    })
    .join("; ")
}

/** The person as the tenant knows them. */
function as(user: User.Info, member: CachedMember) {
  return new User.Info({
    id: user.id,
    email: member.email,
    name: member.name,
    avatarURL: user.avatarURL,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  })
}

function buildStampedHeaders(
  request: Request,
  tenantID: Tenant.ID,
  user: User.Info,
  role: string,
  options: {
    readonly stripAuthorization: boolean
    readonly stripPreviewCookie: boolean
    readonly previewPort?: number
    readonly targetMemberRole?: string
  },
): Headers {
  const headers = new Headers()
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower.startsWith("x-bwf-")) return
    if (options.stripAuthorization && lower === "authorization") return
    headers.set(key, value)
  })
  if (options.stripPreviewCookie) {
    const rawCookie = headers.get("cookie")
    if (rawCookie) {
      const cleaned = stripCookieName(rawCookie, PREVIEW_COOKIE_NAME)
      if (cleaned) headers.set("cookie", cleaned)
      else headers.delete("cookie")
    }
  }
  if (options.previewPort !== undefined) {
    headers.set("x-bwf-preview-port", String(options.previewPort))
  }
  if (options.targetMemberRole !== undefined) {
    headers.set("x-bwf-target-member-role", options.targetMemberRole)
  }
  headers.set("x-bwf-tenant-id", tenantID)
  headers.set("x-bwf-user-id", user.id)
  headers.set("x-bwf-user-name", encodeURIComponent(user.name))
  headers.set("x-bwf-tenant-role", role)
  if (user.avatarURL) headers.set("x-bwf-user-avatar", encodeURIComponent(user.avatarURL))
  return headers
}

function stripAuthAndStampActor(
  request: Request,
  tenantID: Tenant.ID,
  user: User.Info,
  role: string,
  options: {
    readonly stripAuthorization: boolean
    readonly stripPreviewCookie: boolean
    readonly previewPort?: number
    readonly targetMemberRole?: string
  },
): Request {
  const headers = buildStampedHeaders(request, tenantID, user, role, options)
  return new Request(request, { headers })
}

const prepareOpenCodeRequest = Effect.fnUntraced(function* (
  request: Request,
  targetURL: URL,
  tenantID: Tenant.ID,
  user: User.Info,
  role: Tenant.Role,
  isPromptSubmission: boolean,
  isSessionImport: boolean,
) {
  const headers = new Headers()
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === "authorization" || lower.startsWith("x-bwf-")) return
    headers.set(key, value)
  })
  headers.set("x-bwf-tenant-id", tenantID)
  headers.set("x-bwf-user-id", user.id)
  headers.set("x-bwf-user-name", encodeURIComponent(user.name))
  if (user.email) headers.set("x-bwf-user-email", encodeURIComponent(user.email))
  headers.set("x-bwf-tenant-role", role)
  if (user.avatarURL) headers.set("x-bwf-user-avatar", encodeURIComponent(user.avatarURL))

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase()
  const isJson = contentType.includes("application/json")

  if (!isPromptSubmission && !isSessionImport) {
    return new Request(new Request(targetURL, request), { headers })
  }

  if (!isJson) {
    return yield* new BwfError.InvalidRequestError({
      message: "Request payload must use application/json.",
      field: "content-type",
    })
  }

  const rawText = yield* Effect.promise(() => request.text())
  const parsed = decodeJson(rawText)
  if (Option.isNone(parsed)) {
    return yield* new BwfError.InvalidRequestError({ message: "Request payload must be valid JSON." })
  }

  if (isSessionImport) {
    const sanitized = PromptAuthor.stripForgedAuthorMetadata(parsed.value)
    headers.set("content-type", "application/json")
    headers.delete("content-length")
    return new Request(targetURL, {
      method: request.method,
      headers,
      body: JSON.stringify(sanitized),
    })
  }

  const author = new User.Author({
    userID: user.id,
    name: user.name,
    avatarURL: user.avatarURL,
  })
  const stamped = PromptAuthor.stampPromptPayload(parsed.value, author)
  if (!stamped) {
    return yield* new BwfError.InvalidRequestError({ message: "Prompt payload must be a JSON object." })
  }
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  return new Request(targetURL, {
    method: request.method,
    headers,
    body: JSON.stringify(stamped),
  })
})

function errorToResponse(
  error:
    | BwfError.UnauthorizedError
    | BwfError.ForbiddenError
    | BwfError.NotFoundError
    | BwfError.InvalidRequestError
    | BwfError.ServiceUnavailableError,
): Response {
  const status = Match.value(error).pipe(
    Match.tagsExhaustive({
      "Bwf.UnauthorizedError": () => 401,
      "Bwf.ForbiddenError": () => 403,
      "Bwf.NotFoundError": () => 404,
      "Bwf.InvalidRequestError": () => 400,
      "Bwf.ServiceUnavailableError": () => 503,
    }),
  )
  return jsonError(status, error._tag, error.message)
}

function jsonError(status: number, tag: string, message: string): Response {
  return new Response(JSON.stringify({ _tag: tag, message }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const VOICE_TOKEN_TTL_SECONDS = 300
const jwtEncoder = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/g, "")
}

function signHs256(header: { readonly alg: string; readonly typ: string }, payload: VoiceTokenClaims, secret: string) {
  return Effect.tryPromise(async () => {
    const signingInput = `${base64Url(jwtEncoder.encode(JSON.stringify(header)))}.${base64Url(jwtEncoder.encode(JSON.stringify(payload)))}`
    const key = await crypto.subtle.importKey(
      "raw",
      jwtEncoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const signature = await crypto.subtle.sign("HMAC", key, jwtEncoder.encode(signingInput))
    return `${signingInput}.${base64Url(new Uint8Array(signature))}`
  })
}

const GITHUB_CALLBACK_PATH = "/api/github/callback"
const LINEAR_CALLBACK_PATH = "/api/linear/callback"
const decodeLinearCallback = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ workspace: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
  ),
)

/** `body` is HTML the caller already escaped. */
function callbackPage(status: number, title: string, body: string) {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222}h1{font-size:1.4rem}</style></head><body><h1>${escapeHtml(title)}</h1><p>${body}</p></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      },
    },
  )
}

function resolveSttConfig(stt?: SttOptions): AttentionStt.SttProviderConfig {
  const env = typeof process !== "undefined" ? process.env : undefined
  return {
    baseURL: stt?.baseURL ?? env?.STT_API_BASE_URL,
    apiKey: stt?.apiKey ?? env?.STT_API_KEY ?? env?.OPENAI_API_KEY,
    model: stt?.model ?? env?.STT_MODEL,
    timeoutMs: stt?.timeoutMs,
  }
}

async function parseVoiceTranscribeRequest(
  request: Request,
  url: URL,
): Promise<{
  readonly audio: Uint8Array
  readonly contentType: string
  readonly filename?: string
  readonly mode: Attention.VoiceTranscribeMode
  readonly styleHint?: string
  readonly rawSpaceID?: string
  readonly projectID?: string
}> {
  const rawContentType = request.headers.get("content-type") ?? ""
  let audio: Uint8Array = new Uint8Array(0)
  let contentType = rawContentType || "application/octet-stream"
  let filename: string | undefined
  let formMode: string | undefined
  let formStyleHint: string | undefined
  let formSpaceID: string | undefined
  let formProjectID: string | undefined

  if (rawContentType.toLowerCase().includes("multipart/form-data")) {
    const form = await request.formData()
    const fileEntry = form.get("file") ?? form.get("audio")
    if (fileEntry !== null && !Predicate.isString(fileEntry)) {
      audio = new Uint8Array(await fileEntry.arrayBuffer())
      if (fileEntry.type) contentType = fileEntry.type
      if (fileEntry.name.trim()) {
        filename = fileEntry.name.trim()
      }
    } else if (Predicate.isString(fileEntry)) {
      audio = jwtEncoder.encode(fileEntry)
    }
    formMode = readFormString(form, "mode")
    formStyleHint =
      readFormString(form, "style_hint") ?? readFormString(form, "style") ?? readFormString(form, "prompt")
    formSpaceID = readFormString(form, "space_id") ?? readFormString(form, "tenant_id")
    formProjectID = readFormString(form, "project_id")
  } else {
    audio = new Uint8Array(await request.arrayBuffer())
  }

  const rawMode = (formMode ?? url.searchParams.get("mode") ?? request.headers.get("x-bwf-mode") ?? "")
    .trim()
    .toLowerCase()
  const mode: Attention.VoiceTranscribeMode = rawMode === "steer" ? "steer" : "draft"
  const styleHint = firstNonEmpty(
    formStyleHint,
    url.searchParams.get("style_hint"),
    url.searchParams.get("style"),
    request.headers.get("x-bwf-style-hint"),
    request.headers.get("x-e2e-style"),
    request.headers.get("x-e2e-prompt"),
  )
  const rawSpaceID = firstNonEmpty(
    formSpaceID,
    url.searchParams.get("space_id"),
    url.searchParams.get("tenant_id"),
    request.headers.get("x-bwf-space-id"),
    request.headers.get("x-bwf-tenant-id"),
  )
  const projectID = firstNonEmpty(
    formProjectID,
    url.searchParams.get("project_id"),
    request.headers.get("x-bwf-project-id"),
  )

  return {
    audio,
    contentType,
    filename,
    mode,
    styleHint,
    rawSpaceID,
    projectID,
  }
}

function readFormString(form: FormData, key: string): string | undefined {
  const value = form.get(key)
  if (!Predicate.isString(value)) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function firstNonEmpty(...values: ReadonlyArray<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}
