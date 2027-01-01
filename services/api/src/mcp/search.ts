import { Option, Schema } from "effect"
import { executeUnifiedSearch, parseKinds } from "../search-routes.js"
import { mcpErr, mcpOk, resolveSpaceScope } from "./context.js"
import type { McpContext } from "./context.js"

const SearchWorkspaceArgsSchema = Schema.Struct({
  target_space_id: Schema.optional(Schema.String),
  query: Schema.optional(Schema.String),
  search_id: Schema.optional(Schema.String),
  kinds: Schema.optional(Schema.Array(Schema.String)),
  scope_id: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  after: Schema.optional(Schema.Number),
  before: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
})

const decodeSearchArgs = Schema.decodeUnknownOption(SearchWorkspaceArgsSchema)

export interface RawMcpToolArgs {
  readonly target_space_id?: unknown
  readonly query?: unknown
  readonly search_id?: unknown
  readonly kinds?: unknown
  readonly scope_id?: unknown
  readonly author?: unknown
  readonly after?: unknown
  readonly before?: unknown
  readonly limit?: unknown
  readonly offset?: unknown
}

export async function handleSearchTool(
  ctx: McpContext,
  toolName: string,
  rawArgs: RawMcpToolArgs,
): Promise<Response | undefined> {
  if (toolName !== "search_workspace") return undefined

  const parsed = decodeSearchArgs(rawArgs)
  const args = Option.isSome(parsed) ? parsed.value : {}

  const scope = await resolveSpaceScope(ctx, args.target_space_id)
  if (!scope.ok) return scope.response
  if (!scope.spaceID) {
    return mcpErr(ctx.rpcID, -32602, "search_workspace requires target_space_id or a space-scoped token.")
  }

  const query = args.query?.trim() ?? ""
  const searchID = args.search_id?.trim() || undefined
  if (!query && !searchID) {
    return mcpErr(ctx.rpcID, -32602, "search_workspace requires `query` or `search_id`.")
  }

  const result = await executeUnifiedSearch({
    tenantID: scope.spaceID,
    userID: ctx.tokenRecord.userID,
    query,
    kinds: parseKinds(args.kinds),
    scopeID: args.scope_id,
    author: args.author,
    after: args.after,
    before: args.before,
    limit: args.limit ?? 10,
    offset: args.offset ?? 0,
    searchID,
    store: ctx.store,
    targets: ctx.targets,
    braid: ctx.braid,
    github: ctx.github,
  })
  return mcpOk(ctx.rpcID, result)
}
