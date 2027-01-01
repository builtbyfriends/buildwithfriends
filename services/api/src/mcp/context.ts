import { AttentionMcp } from "@bwf/core/attention/mcp"
import type { Braid } from "@bwf/core/changes/braid"
import type { AgentApiTokenRecord, ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { GitHubApp } from "@bwf/core/github/app"
import { Rbac } from "@bwf/core/policy/rbac"
import type { SecretVaultService } from "@bwf/core/secret/service"
import { Tenant } from "@bwf/schema/tenant"
import { Effect, Option, Schema } from "effect"
import type { SendLinkCodeEmail } from "../account-routes.js"
import type { UpstreamTargets } from "../gateway.js"
import type { TriageOptions } from "../triage-routes.js"

const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const isJsonObject = Schema.is(Schema.JsonObject)

export type JsonObject = Schema.JsonObject
export type McpArgs = Readonly<Record<string, Schema.Json | undefined>>

export type RpcID = string | number | null

export interface McpContext {
  readonly rpcID: RpcID
  readonly now: number
  readonly tokenRecord: AgentApiTokenRecord
  readonly store: ControlPlaneStore.Interface
  readonly github: GitHubApp.Interface
  readonly braid: Braid.Interface
  readonly targets: UpstreamTargets
  readonly triage?: TriageOptions
  readonly sendLinkCodeEmail?: SendLinkCodeEmail
  readonly vault?: SecretVaultService
  readonly appDomain?: string
}

export function mcpJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

export function mcpOk(rpcID: RpcID, result: unknown): Response {
  return mcpJson(200, AttentionMcp.jsonRpcSuccess(rpcID, result))
}

export function mcpErr(rpcID: RpcID, code: number, message: string, data?: unknown): Response {
  return mcpJson(200, AttentionMcp.jsonRpcError(rpcID, code, message, data))
}

export function asRecord(value: unknown): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined
}

export async function resolveSpaceScope(
  ctx: McpContext,
  rawSpaceID: unknown,
  permission: "tenant.read" | "channel.write" = "channel.write",
): Promise<
  { readonly ok: true; readonly spaceID: Tenant.ID | null } | { readonly ok: false; readonly response: Response }
> {
  const requested = typeof rawSpaceID === "string" && rawSpaceID.trim().length > 0 ? rawSpaceID.trim() : undefined
  const candidate = requested ?? ctx.tokenRecord.tenantID ?? undefined
  if (!candidate) return { ok: true, spaceID: null }
  if (ctx.tokenRecord.tenantID && candidate !== ctx.tokenRecord.tenantID) {
    return {
      ok: false,
      response: mcpErr(ctx.rpcID, -32003, "Agent token is scoped to a different space."),
    }
  }
  const parsedTenant = decodeTenantID(candidate)
  if (Option.isNone(parsedTenant)) {
    return {
      ok: false,
      response: mcpErr(ctx.rpcID, -32602, "Invalid target_space_id."),
    }
  }
  const membership = await Effect.runPromise(ctx.store.getMembership(parsedTenant.value, ctx.tokenRecord.userID))
  if (!membership || !Rbac.allows(membership.role, permission)) {
    return {
      ok: false,
      response: mcpErr(ctx.rpcID, -32003, `Token owner lacks ${permission} permission in target space.`),
    }
  }
  return { ok: true, spaceID: parsedTenant.value }
}

export async function requireSpaceScope(
  ctx: McpContext,
  toolName: string,
  rawSpaceID: unknown,
  permission: "tenant.read" | "channel.write" = "channel.write",
): Promise<{ readonly ok: true; readonly spaceID: Tenant.ID } | { readonly ok: false; readonly response: Response }> {
  const result = await resolveSpaceScope(ctx, rawSpaceID, permission)
  if (!result.ok) return result
  if (result.spaceID) return { ok: true, spaceID: result.spaceID }

  const tenants = await Effect.runPromise(ctx.store.listTenantsForUser(ctx.tokenRecord.userID))
  const allowed = tenants.filter((tenant) => Rbac.allows(tenant.role, permission))
  if (allowed.length === 1) {
    return { ok: true, spaceID: allowed[0].id }
  }
  if (allowed.length === 0) {
    return {
      ok: false,
      response: mcpErr(
        ctx.rpcID,
        -32003,
        `${toolName} requires a space with ${permission} permission, but this token's user has no accessible spaces. Call list_linked_emails or link your account email if your spaces are under another address.`,
      ),
    }
  }
  const choices = allowed.map((tenant) => `${tenant.slug} (${tenant.id})`).join(", ")
  return {
    ok: false,
    response: mcpErr(
      ctx.rpcID,
      -32602,
      `${toolName} requires target_space_id because your token can access multiple spaces: ${choices}.`,
    ),
  }
}

export async function announceInventoryChanged(ctx: McpContext, spaceID: Tenant.ID): Promise<void> {
  await ctx.targets
    .forwardSocial(
      spaceID,
      new Request("https://social.internal/internal/inventory", {
        method: "POST",
        headers: { "x-bwf-tenant-id": spaceID },
      }),
    )
    .catch(() => undefined)
}
