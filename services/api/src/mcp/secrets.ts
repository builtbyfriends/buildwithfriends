import { Rbac } from "@bwf/core/policy/rbac"
import { Effect } from "effect"
import { handleSecretMcpTool } from "../secret-routes.js"
import { mcpErr, resolveSpaceScope } from "./context.js"
import type { McpArgs, McpContext } from "./context.js"

const SECRET_TOOLS = new Set([
  "secret_find",
  "config_get",
  "config_set",
  "secret_generate",
  "secret_request_input",
  "secret_app_complete_intake",
  "secret_bind_sandbox",
  "secret_share",
  "secret_rotate",
  "secret_audit",
])

export async function handleSecretTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
  requestUrl: string,
): Promise<Response | undefined> {
  if (!SECRET_TOOLS.has(toolName)) return undefined
  if (!ctx.vault) {
    return mcpErr(ctx.rpcID, -32000, "Secret vault is not configured on this gateway.")
  }
  const spaceResult = await resolveSpaceScope(ctx, args.target_space_id ?? args.space_id)
  if (!spaceResult.ok) return spaceResult.response
  const spaceID = spaceResult.spaceID
  const emailTenantID =
    spaceID ??
    (await Effect.runPromise(ctx.store.listTenantsForUser(ctx.tokenRecord.userID))).find((tenant) =>
      Rbac.allows(tenant.role, "channel.write"),
    )?.id
  const owner = await Effect.runPromise(ctx.store.getUser(ctx.tokenRecord.userID))
  return handleSecretMcpTool({
    rpcID: ctx.rpcID,
    toolName,
    args,
    actor: {
      userID: ctx.tokenRecord.userID,
      email: owner?.email ?? `${ctx.tokenRecord.userID}@bwf.internal`,
      ...(emailTenantID ? { tenantID: emailTenantID } : null),
      agentID: ctx.tokenRecord.id,
    },
    tokenScopes: ctx.tokenRecord.scopes,
    vault: ctx.vault,
    appDomain: ctx.appDomain ?? new URL(requestUrl).host,
    targets: ctx.targets,
  })
}
