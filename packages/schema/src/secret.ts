export * as Secret from "./secret.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { optional, statics } from "./schema.js"
import { Tenant } from "./tenant.js"

export const ID = Schema.String.check(Schema.isPattern(/^sec_[a-z0-9]+$/u)).pipe(
  Schema.brand("Terces.ID"),
  Schema.annotate({ identifier: "Terces.ID" }),
  statics((schema) => ({
    create: () => schema.make("sec_" + ascending()),
  })),
)
export type ID = typeof ID.Type

export const GrantID = Schema.String.check(Schema.isPattern(/^sgr_[a-z0-9]+$/u)).pipe(
  Schema.brand("Terces.GrantID"),
  Schema.annotate({ identifier: "Terces.GrantID" }),
  statics((schema) => ({
    create: () => schema.make("sgr_" + ascending()),
  })),
)
export type GrantID = typeof GrantID.Type

export const ReceiptID = Schema.String.check(Schema.isPattern(/^src_[a-z0-9]+$/u)).pipe(
  Schema.brand("Terces.ReceiptID"),
  Schema.annotate({ identifier: "Terces.ReceiptID" }),
  statics((schema) => ({
    create: () => schema.make("src_" + ascending()),
  })),
)
export type ReceiptID = typeof ReceiptID.Type

export const IntakeID = Schema.String.check(Schema.isPattern(/^sit_[a-z0-9]+$/u)).pipe(
  Schema.brand("Terces.IntakeID"),
  Schema.annotate({ identifier: "Terces.IntakeID" }),
  statics((schema) => ({
    create: () => schema.make("sit_" + ascending()),
  })),
)
export type IntakeID = typeof IntakeID.Type

export const Kind = Schema.Literals([
  "api_key",
  "web_login",
  "oauth_connection",
  "asymmetric_key",
  "symmetric_key",
  "config",
]).annotate({ identifier: "Terces.Kind" })
export type Kind = typeof Kind.Type

export const Scope = Schema.Literals(["personal", "space"]).annotate({
  identifier: "Terces.Scope",
})
export type Scope = typeof Scope.Type

export const Capability = Schema.Literals(["use", "rotate", "share", "reveal"]).annotate({
  identifier: "Terces.Capability",
})
export type Capability = typeof Capability.Type

export const RotationStrategy = Schema.Literals(["auto_api", "auto_internal", "manual_guided"]).annotate({
  identifier: "Terces.RotationStrategy",
})
export type RotationStrategy = typeof RotationStrategy.Type

export const PqAlgorithm = Schema.Literals([
  "csprng-256-hex",
  "csprng-256-base64url",
  "csprng-256-password",
  "ml-kem-768",
  "ml-dsa-65",
]).annotate({ identifier: "Terces.PqAlgorithm" })
export type PqAlgorithm = typeof PqAlgorithm.Type

export const InjectionHeader = Schema.Struct({
  mode: Schema.Literal("header"),
  name: Schema.String.check(Schema.isNonEmpty()),
  prefix: optional(Schema.String),
})

export const InjectionBasic = Schema.Struct({
  mode: Schema.Literal("basic"),
  username: Schema.String.check(Schema.isNonEmpty()),
})

export const InjectionBrowserForm = Schema.Struct({
  mode: Schema.Literal("browser_form"),
  loginURL: Schema.String.check(Schema.isNonEmpty()),
  username: Schema.String.check(Schema.isNonEmpty()),
})

export const InjectionSigningOracle = Schema.Struct({
  mode: Schema.Literal("signing_oracle"),
  algorithm: Schema.Literals(["ml-dsa-65", "ml-kem-768", "ed25519"]),
})

export const InjectionNone = Schema.Struct({
  mode: Schema.Literal("none"),
})

export const Injection = Schema.Union([
  InjectionHeader,
  InjectionBasic,
  InjectionBrowserForm,
  InjectionSigningOracle,
  InjectionNone,
]).annotate({ identifier: "Terces.Injection" })
export type Injection = typeof Injection.Type

export const Rotation = Schema.Struct({
  provider: Schema.String.check(Schema.isNonEmpty()),
  externalID: optional(Schema.String),
  managementURL: Schema.String.check(Schema.isNonEmpty()),
  apiEndpoint: optional(Schema.String),
  strategy: RotationStrategy,
  cadenceDays: Schema.Number.check(Schema.isGreaterThan(0)),
  lastRotatedAt: optional(Schema.Number),
  nextRotationAt: optional(Schema.Number),
}).annotate({ identifier: "Terces.Rotation" })
export type Rotation = typeof Rotation.Type

/** Non-secret metadata view returned to agents and discovery APIs. Never carries raw secret bytes. */
export const Metadata = Schema.Struct({
  id: ID,
  ref: Schema.String,
  scope: Scope,
  tenantID: optional(Tenant.ID),
  name: Schema.String,
  kind: Kind,
  version: Schema.Number,
  allowedHosts: Schema.Array(Schema.String),
  injection: Injection,
  rotation: Rotation,
  publicKey: optional(Schema.String),
  notes: optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}).annotate({ identifier: "Terces.Metadata" })
export type Metadata = typeof Metadata.Type

export const Grant = Schema.Struct({
  id: GrantID,
  secretID: ID,
  granteeEmail: optional(Schema.String),
  granteeTenantID: optional(Tenant.ID),
  granteeAgentID: optional(Schema.String),
  capabilities: Schema.Array(Capability),
  grantedBy: Schema.String,
  expiresAt: optional(Schema.Number),
  revokedAt: optional(Schema.Number),
  createdAt: Schema.Number,
}).annotate({ identifier: "Terces.Grant" })
export type Grant = typeof Grant.Type

export const ReceiptAction = Schema.Literals([
  "created",
  "generated",
  "used_proxy",
  "used_browser",
  "shared",
  "revoked",
  "rotated",
  "compared",
  "revealed",
]).annotate({ identifier: "Terces.ReceiptAction" })
export type ReceiptAction = typeof ReceiptAction.Type

export const Receipt = Schema.Struct({
  id: ReceiptID,
  secretID: ID,
  version: Schema.Number,
  actorEmail: Schema.String,
  actorAgentID: optional(Schema.String),
  targetHost: optional(Schema.String),
  action: ReceiptAction,
  at: Schema.Number,
}).annotate({ identifier: "Terces.Receipt" })
export type Receipt = typeof Receipt.Type

/** Secret binding sent to `AppSandboxDO` `SecretGateway`. Real value stays in the host Worker, never in container env. */
export const SandboxBinding = Schema.Struct({
  secretID: ID,
  envName: Schema.String.check(Schema.isNonEmpty()),
  placeholder: Schema.String.check(Schema.isStartingWith("terces_sec_")),
  allowedHosts: Schema.Array(Schema.String),
  allowedPaths: optional(Schema.Array(Schema.String)),
  injection: Injection,
  value: Schema.String,
}).annotate({ identifier: "Terces.SandboxBinding" })
export type SandboxBinding = typeof SandboxBinding.Type

export const SandboxSecretConfig = Schema.Struct({
  bindings: Schema.Array(SandboxBinding),
}).annotate({ identifier: "Terces.SandboxSecretConfig" })
export type SandboxSecretConfig = typeof SandboxSecretConfig.Type

export function refFor(id: ID, name: string): string {
  return `terces://secret/${id}/${name}`
}

export function normalizeHost(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed.includes("/") || trimmed.includes(" ") || trimmed.includes("\0")) return undefined
  if (trimmed.includes("://")) return undefined
  if (!/^[a-z0-9.-]+$/u.test(trimmed)) return undefined
  if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.includes("..")) return undefined
  return trimmed
}

export function isValidHttpURL(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" || parsed.protocol === "http:"
  } catch {
    return false
  }
}
