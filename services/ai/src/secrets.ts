import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import type { ToolAdder } from "./plugin-context.js"

const SecretKindSchema = Schema.Literals([
  "api_key",
  "web_login",
  "oauth_connection",
  "asymmetric_key",
  "symmetric_key",
])
const SecretScopeSchema = Schema.Literals(["personal", "space"])
const PqAlgorithmSchema = Schema.Literals([
  "csprng-256-hex",
  "csprng-256-base64url",
  "csprng-256-password",
  "ml-kem-768",
  "ml-dsa-65",
])
const RotationStrategySchema = Schema.Literals(["auto_api", "auto_internal", "manual_guided"])

const RotationInput = Schema.Struct({
  provider: Schema.String.check(Schema.isNonEmpty()),
  external_id: Schema.optional(Schema.String),
  management_url: Schema.String.check(Schema.isNonEmpty()),
  api_endpoint: Schema.optional(Schema.String),
  strategy: RotationStrategySchema,
  cadence_days: Schema.Number,
})

const FindSecretsInput = Schema.Struct({
  queries: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
})

const GenerateSecretInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  kind: SecretKindSchema,
  algorithm: PqAlgorithmSchema,
  scope: Schema.optional(SecretScopeSchema),
  allowed_hosts: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  rotation: RotationInput,
  share_with_emails: Schema.optional(Schema.Array(Schema.String)),
  notes: Schema.optional(Schema.String),
})

const RequestSecretInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  kind: SecretKindSchema,
  scope: Schema.optional(SecretScopeSchema),
  allowed_hosts: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  rotation: RotationInput,
  share_with_emails: Schema.optional(Schema.Array(Schema.String)),
  notes: Schema.optional(Schema.String),
})

const BindSandboxSecretsInput = Schema.Struct({
  sandbox_key: Schema.String.check(Schema.isNonEmpty()),
  secret_ids: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
})

const ShareSecretInput = Schema.Struct({
  secret_id: Schema.String.check(Schema.isNonEmpty()),
  grantee_email: Schema.optional(Schema.String),
  grantee_space_id: Schema.optional(Schema.String),
  capabilities: Schema.optional(Schema.Array(Schema.Literals(["use", "rotate", "share", "reveal"]))),
  expires_in_s: Schema.optional(Schema.Number),
})

const RotateSecretInput = Schema.Struct({
  secret_id: Schema.String.check(Schema.isNonEmpty()),
  algorithm: Schema.optional(PqAlgorithmSchema),
})

const AuditSecretsInput = Schema.Struct({
  revoked_email: Schema.optional(Schema.String),
})

export interface SecretToolDeps {
  readonly tenantID: Tenant.ID
  readonly apiURL?: string
  readonly agentToken?: string
}

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

/**
 * Registers value-blind `bwf_secret_*` tools inside the OpenCode coordinator and thread runtime.
 * Calls BWF's hosted MCP endpoint (`/api/mcp`) so agents share one audited, scope-enforced boundary
 * and never see raw secret bytes.
 */
export function registerSecretTools(editor: ToolAdder, deps: SecretToolDeps): void {
  function callSecretMcp(toolName: string, args: object) {
    return Effect.gen(function* () {
      if (!deps.apiURL || !deps.agentToken) {
        return yield* Effect.fail(
          new Tool.Error({ message: `${toolName} requires BWF API URL and scoped agent token configuration.` }),
        )
      }
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(`${deps.apiURL}/api/mcp`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${deps.agentToken}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: toolName,
                arguments: { target_space_id: deps.tenantID, ...args },
              },
            }),
          }),
        catch: (cause) => toolError(toolName, cause),
      })
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => toolError(toolName, cause),
      })
      if (!response.ok) {
        return yield* Effect.fail(new Tool.Error({ message: `${toolName} (${response.status}): ${text}` }))
      }
      return text
    })
  }

  editor.add({
    name: "bwf_secret_find",
    description:
      "Batch fuzzy search for accessible BWF secrets (personal, shared by BWF email, or space). Returns opaque handles and rotation metadata—never secret values.",
    input: FindSecretsInput,
    execute: Tool.idempotent((input: typeof FindSecretsInput.Type) =>
      callSecretMcp("secret_find", { queries: input.queries }).pipe(Effect.map((content) => ({ content }))),
    ),
  })

  editor.add({
    name: "bwf_secret_generate",
    description:
      "Blindly generate a post-quantum secret (256-bit CSPRNG, ML-KEM-768, or ML-DSA-65) inside the BWF vault with mandatory allowed_hosts and rotation metadata. Returns only the opaque handle and public key.",
    input: GenerateSecretInput,
    execute: (input: typeof GenerateSecretInput.Type) =>
      callSecretMcp("secret_generate", input).pipe(Effect.map((content) => ({ content }))),
  })

  editor.add({
    name: "bwf_secret_request_input",
    description:
      "Request a human to supply an external secret without it ever touching chat. Returns a signed URL Elicitation link and MCP App card pre-populated with allowed_hosts and rotation metadata.",
    input: RequestSecretInput,
    execute: (input: typeof RequestSecretInput.Type) =>
      callSecretMcp("secret_request_input", input).pipe(Effect.map((content) => ({ content }))),
  })

  editor.add({
    name: "bwf_secret_bind_sandbox",
    description:
      "Bind opaque phantom-token placeholders (`terces_sec_*`) for secrets into a Build channel's `AppSandboxDO` `SecretGateway` so the sandbox never sees raw credentials.",
    input: BindSandboxSecretsInput,
    execute: Tool.idempotent((input: typeof BindSandboxSecretsInput.Type) =>
      callSecretMcp("secret_bind_sandbox", {
        sandbox_key: input.sandbox_key,
        secret_ids: input.secret_ids,
      }).pipe(Effect.map((content) => ({ content }))),
    ),
  })

  editor.add({
    name: "bwf_secret_share",
    description:
      "Share a secret with another BWF user by email (e.g. `alice@bwf.chat`) or space. Grants `use` by default so recipients never have to view plaintext.",
    input: ShareSecretInput,
    execute: (input: typeof ShareSecretInput.Type) =>
      callSecretMcp("secret_share", input).pipe(Effect.map((content) => ({ content }))),
  })

  editor.add({
    name: "bwf_secret_rotate",
    description:
      "Rotate a secret using its registered strategy (`auto_internal` blind PQ rotation, `auto_api`, or `manual_guided` returning exact management_url).",
    input: RotateSecretInput,
    execute: (input: typeof RotateSecretInput.Type) =>
      callSecretMcp("secret_rotate", input).pipe(Effect.map((content) => ({ content }))),
  })

  editor.add({
    name: "bwf_secret_audit",
    description:
      "Audit accessible secrets for overdue rotations, duplicate names, and offboarding rotation queues for a revoked BWF email.",
    input: AuditSecretsInput,
    execute: Tool.idempotent((input: typeof AuditSecretsInput.Type) =>
      callSecretMcp("secret_audit", input).pipe(Effect.map((content) => ({ content }))),
    ),
  })
}
