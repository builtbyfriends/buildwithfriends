import { Effect } from "effect"
import { mcpOk } from "./context.js"
import type { McpContext } from "./context.js"

export async function handleSpaceTool(ctx: McpContext, toolName: string): Promise<Response | undefined> {
  if (toolName !== "list_spaces") return undefined

  const all = await Effect.runPromise(ctx.store.listTenantsForUser(ctx.tokenRecord.userID))
  const scopedID = ctx.tokenRecord.tenantID ?? null
  const visible = scopedID ? all.filter((item) => item.id === scopedID) : all
  return mcpOk(ctx.rpcID, {
    scoped_space_id: scopedID,
    count: visible.length,
    spaces: visible.map((space) => ({
      id: space.id,
      slug: space.slug,
      name: space.name,
      role: space.role,
    })),
    ...(visible.length === 0
      ? {
          hint: "No spaces belong to this token's user account yet. If your spaces are under another email, link it with request_email_link_code / verify_email_link (or `bwf account link`), or sign in with that email.",
        }
      : null),
  })
}
