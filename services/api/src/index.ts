import { OpenAuth } from "@bwf/db/auth/openauth"
import type {
  BraidGitHubTokenRpc,
  BraidQuarantineIssueInput,
  BraidQuarantineIssueResult,
} from "@bwf/protocol/internal/braid-github-token"
import { WorkerEntrypoint } from "cloudflare:workers"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { HyperdrivePostgres } from "@bwf/db/db/hyperdrive"
import { FeatureFlags } from "@bwf/core/flag/flags"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { makeDurableObjectSecretStoreClient, SecretVaultDO } from "./secret/vault-do.js"

export { SecretVaultDO }
import { SecretVault } from "@bwf/core/secret/service"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Effect, Layer, Logger, Option, Schema } from "effect"
import type { LinkCodeEmailInput } from "./account-routes.js"
import type { GatewayEnv } from "./env.js"
import { makeGateway } from "./gateway.js"
import type { UpstreamTargets } from "./gateway.js"
import { braidAiSyncLayer, resolveQuarantineTenant } from "./braid-repos.js"
import type { InviteEmailInput } from "./handlers.js"
import { escapeHtml } from "./html.js"
import type { DesktopDownloads } from "./invite-page.js"

const DEFAULT_INVITE_EMAIL_FROM = "invites@auth.buildwithfriends.dev"

const DESKTOP_RELEASE_URL = "https://downloads.buildwithfriends.dev/mac/latest.json"
const decodeRelease = Schema.decodeUnknownSync(
  Schema.Struct({
    targets: Schema.Record(
      Schema.String,
      Schema.Struct({
        url: Schema.String,
        dmg_url: Schema.optional(Schema.String),
      }),
    ),
  }),
)

/** The newest desktop builds, from the same feed the app updates itself from. */
async function desktopDownloads(): Promise<DesktopDownloads> {
  const response = await fetch(DESKTOP_RELEASE_URL, { signal: AbortSignal.timeout(3_000) })
  if (!response.ok) throw new Error(`Desktop release feed answered ${response.status}.`)
  const { targets } = decodeRelease(await response.json())
  return {
    mac: targets["darwin-aarch64"]?.dmg_url ?? targets["darwin-aarch64"]?.url,
    linuxX64: targets["linux-x86_64-appimage"]?.url,
    linuxArm64: targets["linux-aarch64-appimage"]?.url,
  }
}

function makeLinkCodeSender(env: GatewayEnv) {
  if (!env.EMAIL) return undefined
  const emailBinding = env.EMAIL
  const from = env.EMAIL_FROM || DEFAULT_INVITE_EMAIL_FROM
  return async (input: LinkCodeEmailInput) => {
    const subject = `${input.code} is your Build with Friends account linking code`
    const text = [
      `Use this 6-digit code to link ${input.to} to ${input.requesterName} on Build with Friends:`,
      "",
      input.code,
      "",
      "It works for 10 minutes. If you did not request this, you can ignore this email.",
    ].join("\n")
    const html = [
      `<p>Use this 6-digit code to link <code>${escapeHtml(input.to)}</code> to <strong>${escapeHtml(input.requesterName)}</strong> on Build with Friends:</p>`,
      `<p style="font-size:24px;font-weight:700;letter-spacing:4px;">${escapeHtml(input.code)}</p>`,
      `<p>It works for 10 minutes. If you did not request this, you can ignore this email.</p>`,
    ].join("")
    await emailBinding.send({
      from: { email: from, name: "Build with Friends" },
      to: input.to,
      subject,
      text,
      html,
    })
  }
}

function makeInviteSender(env: GatewayEnv) {
  if (!env.EMAIL) return undefined
  const emailBinding = env.EMAIL
  const from = env.EMAIL_FROM || DEFAULT_INVITE_EMAIL_FROM
  return async (input: InviteEmailInput) => {
    const subject = `${input.inviterName} invited you to ${input.tenantName} on Build with Friends`
    const text = [
      `${input.inviterName} invited you to join ${input.tenantName} on Build with Friends with the ${input.role} role.`,
      "",
      `Open the Build with Friends desktop app, sign in with ${input.to}, and open Members & invites from the workspace switcher to accept your invitation.`,
    ].join("\n")
    const html = [
      `<p><strong>${escapeHtml(input.inviterName)}</strong> invited you to join <strong>${escapeHtml(input.tenantName)}</strong> on Build with Friends with the ${escapeHtml(input.role)} role.</p>`,
      `<p>Open the Build with Friends desktop app, sign in with <code>${escapeHtml(input.to)}</code>, and open <strong>Members &amp; invites</strong> from the workspace switcher to accept your invitation.</p>`,
    ].join("")
    await emailBinding.send({
      from: { email: from, name: "Build with Friends" },
      to: input.to,
      subject,
      text,
      html,
    })
  }
}

function cloudflareTargets(env: GatewayEnv): UpstreamTargets {
  return {
    forwardOpenCode: (tenantID, request) =>
      env.OPENCODE_TENANT.get(env.OPENCODE_TENANT.idFromName(tenantID.toLowerCase())).fetch(request),
    forwardSocial: (tenantID, request) =>
      env.SOCIAL_TENANT.get(env.SOCIAL_TENANT.idFromName(tenantID.toLowerCase())).fetch(request),
    forwardPreview: (_channelID, _tenantID, request, sandboxKey) =>
      env.APP_SANDBOX.get(env.APP_SANDBOX.idFromName(sandboxKey.toLowerCase())).fetch(request),
    forwardSandbox: (sandboxKey, request) =>
      env.APP_SANDBOX.get(env.APP_SANDBOX.idFromName(sandboxKey.toLowerCase())).fetch(request),
    forwardUserHub: (userID, request) => env.USER_HUB.get(env.USER_HUB.idFromName(userID)).fetch(request),
  }
}

function githubLayer(env: GatewayEnv) {
  if (
    !env.GITHUB_APP_ID ||
    !env.GITHUB_APP_SLUG ||
    !env.GITHUB_APP_CLIENT_ID ||
    !env.GITHUB_APP_PRIVATE_KEY ||
    !env.GITHUB_APP_CLIENT_SECRET
  ) {
    return GitHubApp.unconfiguredLayer
  }
  return GitHubApp.layer({
    appID: env.GITHUB_APP_ID,
    slug: env.GITHUB_APP_SLUG,
    clientID: env.GITHUB_APP_CLIENT_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    callbackURL: `https://${env.APP_DOMAIN}/api/github/callback`,
  })
}

const LIST_STAYS_SECONDS = 300
/** Next to this Worker, for all its instances. The address is no real one, so nobody can ask for it from outside. */
const keptChanges: Braid.Kept = {
  get: async (name) => (await changesCache()?.match(changesKey(name)))?.json(),
  set: async (name, value) =>
    changesCache()?.put(
      changesKey(name),
      Response.json(value, { headers: { "cache-control": `max-age=${LIST_STAYS_SECONDS}` } }),
    ),
}
const changesKey = (name: string) => `https://changes.invalid/${encodeURIComponent(name)}`
const changesCache = () => {
  // SAFETY: Cloudflare Workers exposes `caches.default`; Node/Bun runtimes omit `.default`.
  return (globalThis.caches as (CacheStorage & { readonly default?: Cache }) | undefined)?.default
}

function braidLayer(env: GatewayEnv) {
  const url = env.BRAID_URL
  const key = env.BRAID_KEY
  if (!url || !key) return Braid.unconfiguredLayer
  const accessClientID = env.BRAID_ACCESS_CLIENT_ID
  const accessClientSecret = env.BRAID_ACCESS_CLIENT_SECRET
  const gateBinding = env.BRAID_GATE
  const gateUrl = env.BRAID_GATE_URL
  const gateKey = env.BRAID_GATE_KEY
  const gateRepo = env.BRAID_GATE_REPO
  const runsUrl = env.BRAID_RUNS_URL
  const runsKey = env.BRAID_RUNS_KEY
  return Braid.layer({
    url,
    key,
    access:
      accessClientID && accessClientSecret ? { clientID: accessClientID, clientSecret: accessClientSecret } : undefined,
    kept: keptChanges,
    gate:
      (gateBinding || gateUrl) && gateKey && gateRepo
        ? {
            url: gateUrl ?? "https://braid-gate.buildwithfriends.dev",
            key: gateKey,
            repo: GitHub.RepositoryName.make(gateRepo),
            showsChats: FeatureFlags.isEnabled("braid-gate-chats", env),
            ...(gateBinding ? { fetch: (req: Request) => gateBinding.fetch(req) } : null),
          }
        : undefined,
    runs: runsUrl && runsKey ? { url: runsUrl, key: runsKey } : undefined,
  })
}

export default {
  fetch(request: Request, env: GatewayEnv, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    const connectionString = env.HYPERDRIVE?.connectionString
    if (!connectionString) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            new BwfError.ServiceUnavailableError({
              message: "Control plane database binding is not configured.",
            }),
          ),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        ),
      )
    }

    const domains = {
      appDomain: env.APP_DOMAIN,
      previewDomain: env.PREVIEW_DOMAIN,
    }
    const storeLayer = HyperdrivePostgres.storeLayer(connectionString)
    const authLayer = OpenAuth.clientLayer({
      clientID: env.OPENAUTH_CLIENT_ID,
      issuerURL: env.OPENAUTH_ISSUER_URL,
    })
    const controlLayer = ControlPlane.layer({ previewDomain: env.PREVIEW_DOMAIN }).pipe(Layer.provide(storeLayer))
    const loggerLayer = Logger.layer([Logger.withLeveledConsole(Logger.formatJson)])
    const targets = cloudflareTargets(env)
    const runtimeLayer = Layer.mergeAll(
      authLayer,
      storeLayer,
      controlLayer,
      githubLayer(env),
      braidLayer(env),
      braidAiSyncLayer(targets.forwardOpenCode),
      loggerLayer,
    )
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const secretStore = makeDurableObjectSecretStoreClient(
            env.SECRET_VAULT.get(env.SECRET_VAULT.idFromName("default")),
          )
          const kms =
            env.AWS_KMS_REGION && env.AWS_KMS_KEY_ID && env.AWS_KMS_ACCESS_KEY_ID && env.AWS_KMS_SECRET_ACCESS_KEY
              ? {
                  region: env.AWS_KMS_REGION,
                  keyID: env.AWS_KMS_KEY_ID,
                  accessKeyID: env.AWS_KMS_ACCESS_KEY_ID,
                  secretAccessKey: env.AWS_KMS_SECRET_ACCESS_KEY,
                }
              : undefined
          if (!kms && !env.SECRET_MASTER_KEY) {
            throw new Error("SECRET_MASTER_KEY (or AWS KMS credentials) is required")
          }
          const secretVault = SecretVault.makeSecretVaultService({
            store: secretStore,
            kek: {
              kms,
              masterKey: env.SECRET_MASTER_KEY,
            },
          })

          const handle = yield* makeGateway({
            domains,
            targets,
            secretVault,
            secretInboxWebhookSecret: env.SECRET_INBOX_WEBHOOK_SECRET,
            voice: {
              url: env.VOICE_URL,
              signingSecret: env.VOICE_SIGNING_SECRET,
            },
            sendInviteEmail: makeInviteSender(env),
            sendLinkCodeEmail: makeLinkCodeSender(env),
            pictures: env.TENANT_BLOBS,
            githubWebhookSecret: env.GITHUB_APP_WEBHOOK_SECRET,
            triage:
              env.TRIAGE_API_BASE_URL || env.TRIAGE_API_KEY || env.AI_GATEWAY_API_KEY || env.TRIAGE_MODEL
                ? {
                    baseURL: env.TRIAGE_API_BASE_URL,
                    apiKey: env.TRIAGE_API_KEY ?? env.AI_GATEWAY_API_KEY,
                    model: env.TRIAGE_MODEL,
                  }
                : undefined,
            stt:
              env.STT_API_BASE_URL || env.STT_API_KEY || env.OPENAI_API_KEY || env.STT_MODEL
                ? {
                    baseURL: env.STT_API_BASE_URL,
                    apiKey: env.STT_API_KEY ?? env.OPENAI_API_KEY,
                    model: env.STT_MODEL,
                  }
                : undefined,
            inviteLinks: {
              signIn: OpenAuth.webSignIn({ clientID: env.OPENAUTH_CLIENT_ID, issuerURL: env.OPENAUTH_ISSUER_URL }),
              downloads: desktopDownloads,
            },
            telemetry: {
              axiomToken: env.AXIOM_API_TOKEN,
              axiomDataset: env.AXIOM_DATASET,
              axiomTracesDataset: env.AXIOM_TRACES_DATASET,
              axiomMetricsDataset: env.AXIOM_METRICS_DATASET,
              axiomBaseURL: env.AXIOM_DOMAIN,
              waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : undefined,
            },
          })
          const rawTraceId = env.APP_DOMAIN.includes("localhost") ? request.headers.get("x-bwf-trace-id") : null
          const traceId = rawTraceId && /^[a-zA-Z0-9_-]{1,64}$/.test(rawTraceId) ? rawTraceId : null
          const startedAt = traceId ? Date.now() : 0
          const response = yield* Effect.promise(() => handle(request))
          if (traceId) {
            const reqPath = new URL(request.url).pathname.replace(/^\/(i|invite)\/[^/]+/, "/$1/[REDACTED]")
            console.log(
              JSON.stringify({
                level: response.status >= 500 ? "error" : response.status >= 400 ? "warn" : "info",
                timestamp: new Date().toISOString(),
                traceId,
                method: request.method,
                path: reqPath,
                status: response.status,
                durationMs: Date.now() - startedAt,
                msg: `${request.method} ${reqPath} -> ${response.status}`,
              }),
            )
          }
          return response
        }),
      ).pipe(Effect.provide(runtimeLayer)),
    )
  },
}

const isRepositoryName = Schema.is(GitHub.RepositoryName)

export type { BraidQuarantineIssueInput, BraidQuarantineIssueResult }

export class BraidGitHubTokenService extends WorkerEntrypoint<GatewayEnv> implements BraidGitHubTokenRpc {
  async mintRepoInstallationToken(repo: string): Promise<string> {
    if (!isRepositoryName(repo)) {
      throw new Error(`Invalid GitHub repository name: ${repo}`)
    }
    if (!this.env.GITHUB_APP_ID || !this.env.GITHUB_APP_PRIVATE_KEY) {
      throw new Error("GitHub App credentials are not configured on bwf-edge-gateway")
    }
    const credentials = {
      appID: this.env.GITHUB_APP_ID,
      privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
    }
    const installationID = await GitHubApp.repositoryInstallation(credentials, repo)
    if (!installationID) {
      throw new Error(`GitHub App is not installed on ${repo}`)
    }
    const repoNameOnly = repo.split("/")[1]
    const minted = await GitHubApp.installationToken(credentials, installationID, {
      repositories: [repoNameOnly],
      permissions: { contents: "write", workflows: "write" },
    })
    return minted.token
  }

  async fileQuarantineIssue(input: BraidQuarantineIssueInput): Promise<BraidQuarantineIssueResult> {
    if (!isRepositoryName(input.repo)) {
      return { filed: false, reason: `Invalid GitHub repository name: ${input.repo}` }
    }
    if (!this.env.GITHUB_APP_ID || !this.env.GITHUB_APP_PRIVATE_KEY) {
      return { filed: false, reason: "GitHub App credentials are not configured on bwf-edge-gateway" }
    }
    const connectionString = this.env.HYPERDRIVE?.connectionString
    if (!connectionString) {
      return { filed: false, reason: "Control plane database binding is not configured" }
    }
    const credentials = {
      appID: this.env.GITHUB_APP_ID,
      privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
    }
    const installationID = await GitHubApp.repositoryInstallation(credentials, input.repo)
    if (!installationID) {
      return { filed: false, reason: `GitHub App is not installed on ${input.repo}` }
    }
    const resolved = await Effect.runPromise(
      Effect.scoped(
        resolveQuarantineTenant(installationID, input.repo).pipe(
          Effect.provide(HyperdrivePostgres.storeLayer(connectionString)),
        ),
      ),
    )
    if (!resolved.ok) {
      return { filed: false, reason: resolved.reason }
    }
    const tenantID = resolved.tenantID
    const stub = this.env.SOCIAL_TENANT.get(this.env.SOCIAL_TENANT.idFromName(tenantID.toLowerCase()))
    const res = await stub.fetch(
      new Request("https://social.internal/__bwf_internal__/issues/save", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bwf-tenant-id": tenantID,
        },
        body: JSON.stringify({
          title: input.title,
          description: input.description,
          status: "queued",
          priority: "high",
          labels: input.labels ?? ["braid-quarantine"],
          prURL: `https://github.com/${input.repo}/commit/${input.commitSha}`,
        }),
      }),
    )
    const decodeIssueSave = Schema.decodeUnknownOption(
      Schema.Struct({
        issue: Schema.optional(
          Schema.Struct({ id: Schema.optional(Schema.String), key: Schema.optional(Schema.String) }),
        ),
        message: Schema.optional(Schema.String),
      }),
    )
    const parsedOpt = decodeIssueSave(await res.json().catch(() => undefined))
    const parsed = Option.isSome(parsedOpt) ? parsedOpt.value : undefined
    if (!res.ok || !parsed?.issue?.id || !parsed.issue.key) {
      return { filed: false, reason: parsed?.message ?? `BWF issue save failed (${res.status})` }
    }
    return {
      filed: true,
      issueId: parsed.issue.id,
      key: parsed.issue.key,
      url: `https://${this.env.APP_DOMAIN}/spaces/${tenantID}/issues/${parsed.issue.key}`,
    }
  }
}
