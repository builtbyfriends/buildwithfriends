import type { Secret } from "../schema.js"

export type ProviderAutomationTier = "zero_click_cli" | "manifest_flow" | "deep_link_prefill" | "guided_browser"

export interface CloudflarePermissionGroup {
  readonly key: string
  readonly type: "read" | "edit"
}

export interface ProviderDefaultCreateParams {
  readonly name?: string
  readonly scopes?: ReadonlyArray<string>
  readonly permissionGroupKeys?: ReadonlyArray<CloudflarePermissionGroup>
  readonly extraQuery?: Readonly<Record<string, string>>
}

export type ProviderJsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<ProviderJsonValue>
  | { readonly [key: string]: ProviderJsonValue }

export interface ProviderManifestFlow {
  readonly kind: "github_app" | "slack_app"
  readonly endpoint: string
  readonly docs: string
  readonly summary: string
  readonly template: { readonly [key: string]: ProviderJsonValue }
}

export interface ProviderCliCreateSpec {
  readonly requiresCli: string
  readonly command: ReadonlyArray<string>
  readonly description: string
}

export interface ProviderVerifySpec {
  readonly url: string
  readonly method: "GET" | "POST"
  readonly body?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly expectedStatuses?: ReadonlyArray<number>
  readonly jsonOkField?: string
}

export interface ProviderUrlSpec {
  /** Primary dashboard page for viewing/managing keys. */
  readonly management: string
  /** Direct URL to create a new key/token (enriched with defaultCreateParams & opts via buildProviderCreateURL). */
  readonly create: string
  /** Direct URL to revoke/delete keys if distinct from management. */
  readonly revoke?: string
  /** Official documentation for tokens, scopes, and rotation. */
  readonly docs: string
  /** Query parameter names supported by `create` to prefill the provider UI. */
  readonly createQueryParams?: Readonly<Record<string, string>>
}

export interface ProviderMetadata {
  readonly id: string
  readonly displayName: string
  readonly automationTier: ProviderAutomationTier
  readonly envPattern: RegExp
  readonly commonEnvVars: ReadonlyArray<string>
  readonly keyPrefixes?: ReadonlyArray<string>
  readonly kind: Secret.Kind
  readonly allowedHosts: ReadonlyArray<string>
  readonly strategy: Secret.RotationStrategy
  readonly recommendedCadenceDays: number
  readonly injection: Secret.Injection
  readonly urls: ProviderUrlSpec
  readonly defaultCreateParams?: ProviderDefaultCreateParams
  readonly manifestFlow?: ProviderManifestFlow
  readonly cliCreateSpec?: ProviderCliCreateSpec
  readonly verifySpec?: ProviderVerifySpec
  readonly requiredScopes?: ReadonlyArray<string>
  readonly createSteps: ReadonlyArray<string>
  readonly rotateSteps: ReadonlyArray<string>
  readonly revokeSteps: ReadonlyArray<string>
  readonly cliCreateCommand?: string
  readonly verifyCommand?: string
  readonly notes?: string
  /** ISO date (YYYY-MM-DD) when this provider's URLs and query params were last verified. */
  readonly lastVerifiedAt: string
}

export interface ProviderCreateUrlOptions {
  readonly name?: string
  readonly scopes?: ReadonlyArray<string>
  readonly accountId?: string
}
