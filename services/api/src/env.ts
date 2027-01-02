import type { FeatureFlags } from "@bwf/core/flag/flags"
import type { PictureBucket } from "./profile-routes.js"
import type { DurableObjectId, Hyperdrive } from "@cloudflare/workers-types"

export interface FetchableBinding {
  fetch(request: Request): Promise<Response>
}

export interface DurableObjectBinding {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): FetchableBinding
}

export interface SendEmailMessage {
  readonly from: string | { readonly email: string; readonly name: string }
  readonly to: string
  readonly subject: string
  readonly text: string
  readonly html: string
}

export interface SendEmailBinding {
  send(message: SendEmailMessage): Promise<{ readonly messageId?: string } | void>
}

export interface GatewayEnv extends FeatureFlags.EnvLike {
  readonly APP_DOMAIN: string
  readonly PREVIEW_DOMAIN: string
  readonly OPENAUTH_ISSUER_URL: string
  readonly OPENAUTH_CLIENT_ID: string
  readonly VOICE_URL?: string
  readonly VOICE_SIGNING_SECRET?: string
  readonly EMAIL_FROM?: string
  readonly EMAIL?: SendEmailBinding
  /** Holds the pictures of people, next to the files of the spaces. */
  readonly TENANT_BLOBS?: PictureBucket
  /** The BWF GitHub App. ID and slug are plain-text bindings; client ID, private key, client secret, and webhook secret are Worker secrets. */
  readonly GITHUB_APP_ID?: string
  readonly GITHUB_APP_SLUG?: string
  readonly GITHUB_APP_CLIENT_ID?: string
  readonly GITHUB_APP_PRIVATE_KEY?: string
  readonly GITHUB_APP_CLIENT_SECRET?: string
  readonly GITHUB_APP_WEBHOOK_SECRET?: string
  /** Braid, which knows the changes in repositories. The key and both halves of its Cloudflare Access service token are Worker secrets. */
  readonly BRAID_URL?: string
  readonly BRAID_KEY?: string
  readonly BRAID_ACCESS_CLIENT_ID?: string
  readonly BRAID_ACCESS_CLIENT_SECRET?: string
  readonly BRAID_RUNS_URL?: string
  readonly BRAID_RUNS_KEY?: string
  readonly BRAID_GATE?: FetchableBinding
  readonly BRAID_GATE_URL?: string
  readonly BRAID_GATE_KEY?: string
  readonly BRAID_GATE_REPO?: string
  readonly MCP_SIGNING_SECRET?: string
  readonly SECRET_MASTER_KEY?: string
  readonly SECRET_INBOX_WEBHOOK_SECRET?: string
  readonly AWS_KMS_REGION?: string
  readonly AWS_KMS_KEY_ID?: string
  readonly AWS_KMS_ACCESS_KEY_ID?: string
  readonly AWS_KMS_SECRET_ACCESS_KEY?: string
  readonly AI_GATEWAY_API_KEY?: string
  readonly OPENAI_API_KEY?: string
  readonly TRIAGE_API_BASE_URL?: string
  readonly TRIAGE_API_KEY?: string
  readonly TRIAGE_MODEL?: string
  readonly STT_API_BASE_URL?: string
  readonly STT_API_KEY?: string
  readonly STT_MODEL?: string
  readonly AXIOM_API_TOKEN?: string
  readonly AXIOM_DATASET?: string
  readonly AXIOM_TRACES_DATASET?: string
  readonly AXIOM_METRICS_DATASET?: string
  readonly AXIOM_DOMAIN?: string
  readonly HYPERDRIVE: Hyperdrive
  readonly OPENCODE_TENANT: DurableObjectBinding
  readonly SOCIAL_TENANT: DurableObjectBinding
  readonly APP_SANDBOX: DurableObjectBinding
  readonly USER_HUB: DurableObjectBinding
  readonly SECRET_VAULT: DurableObjectBinding
}
