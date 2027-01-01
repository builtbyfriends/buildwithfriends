import { AttentionMcp } from "@bwf/core/attention/mcp"
import { OpenAuth } from "@bwf/db/auth/openauth"
import type { Braid } from "@bwf/core/changes/braid"
import type { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { GitHubApp } from "@bwf/core/github/app"
import { McpCatalog } from "@bwf/core/mcp/catalog"
import type { SecretVaultService } from "@bwf/core/secret/service"
import { Effect } from "effect"
import type { SendLinkCodeEmail } from "./account-routes.js"
import type { UpstreamTargets } from "./gateway.js"
import { handleAccountTool } from "./mcp/account.js"
import { handleAttentionTool } from "./mcp/attention.js"
import { handleChangeTool } from "./mcp/changes.js"
import { asRecord, mcpErr, mcpJson, mcpOk } from "./mcp/context.js"
import type { McpArgs, McpContext } from "./mcp/context.js"
import { handleIssueTool } from "./mcp/issues.js"
import { handleProjectTool } from "./mcp/projects.js"
import { handleSearchTool } from "./mcp/search.js"
import { handleSecretTool } from "./mcp/secrets.js"
import { handleSpaceTool } from "./mcp/spaces.js"
import { renderSecretIntakeHtml } from "./secret-routes.js"
import type { TriageOptions } from "./triage-routes.js"

export const MCP_PATH = "/api/mcp"

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25"
const MCP_SERVER_INSTRUCTIONS =
  "Build with Friends (BWF) hosted MCP server using progressive disclosure. Call `discover_tools` with no arguments for a compact domain overview (account, spaces, projects, issues, changes, attention, secrets), or with `domain`, `query`, or `tool` to load full schemas on demand; invoke tools with `call_tool` (or directly via tools/call). Pass `target_space_id` on space-scoped calls when using an unscoped `bwf_agent_*` token."

function handleDiscoverTools(ctx: McpContext, args: McpArgs): Response {
  const domain =
    typeof args.domain === "string" && args.domain.trim().length > 0 ? args.domain.trim().toLowerCase() : undefined
  if (domain && !McpCatalog.isDomainID(domain)) {
    const valid = McpCatalog.MCP_DOMAINS.map((d) => d.id).join(", ")
    return mcpErr(ctx.rpcID, -32602, `Unknown domain "${domain}". Valid domains: ${valid}.`)
  }
  const query = typeof args.query === "string" ? args.query : undefined
  const tool = typeof args.tool === "string" ? args.tool : undefined
  const tools = Array.isArray(args.tools)
    ? args.tools.filter((item): item is string => typeof item === "string")
    : undefined
  const includeSchema = typeof args.include_schema === "boolean" ? args.include_schema : undefined
  return mcpOk(ctx.rpcID, McpCatalog.discoverTools({ domain, query, tool, tools, includeSchema }))
}

async function dispatchCatalogTool(
  ctx: McpContext,
  toolName: string,
  args: McpArgs,
  requestUrl: string,
): Promise<Response> {
  const accountResponse = await handleAccountTool(ctx, toolName, args)
  if (accountResponse) return accountResponse

  const spaceResponse = await handleSpaceTool(ctx, toolName)
  if (spaceResponse) return spaceResponse

  const searchResponse = await handleSearchTool(ctx, toolName, args)
  if (searchResponse) return searchResponse

  const projectResponse = await handleProjectTool(ctx, toolName, args)
  if (projectResponse) return projectResponse

  const issueResponse = await handleIssueTool(ctx, toolName, args)
  if (issueResponse) return issueResponse

  const changeResponse = await handleChangeTool(ctx, toolName, args)
  if (changeResponse) return changeResponse

  const attentionResponse = await handleAttentionTool(ctx, toolName, args)
  if (attentionResponse) return attentionResponse

  const secretResponse = await handleSecretTool(ctx, toolName, args, requestUrl)
  if (secretResponse) return secretResponse

  const domains = McpCatalog.MCP_DOMAINS.map((d) => d.id).join(", ")
  return mcpErr(
    ctx.rpcID,
    -32601,
    `Unknown MCP tool: ${toolName}. Call discover_tools to browse domains (${domains}) or search tools.`,
  )
}

export async function handleMcp(input: {
  readonly request: Request
  readonly store: ControlPlaneStore.Interface
  readonly github: GitHubApp.Interface
  readonly braid: Braid.Interface
  readonly targets: UpstreamTargets
  readonly triage?: TriageOptions
  readonly sendLinkCodeEmail?: SendLinkCodeEmail
  readonly vault?: SecretVaultService
  readonly appDomain?: string
}): Promise<Response> {
  if (input.request.method !== "POST") {
    return mcpJson(405, { _tag: "Bwf.InvalidRequestError", message: "Use POST for MCP requests." })
  }

  const rawToken = OpenAuth.extractRequestToken(input.request.headers.get("authorization"), null)
  if (!rawToken || !AttentionMcp.isAgentToken(rawToken)) {
    return mcpJson(401, {
      _tag: "Bwf.UnauthorizedError",
      message: "Valid scoped external agent token (bwf_agent_*) required.",
    })
  }

  const tokenHash = await AttentionMcp.hashAgentToken(rawToken)
  const tokenRecord = await Effect.runPromise(input.store.findAgentApiTokenByHash(tokenHash))
  const now = Date.now()
  if (
    !tokenRecord ||
    !AttentionMcp.constantTimeEqual(tokenRecord.tokenHash, tokenHash) ||
    tokenRecord.revokedAt !== null ||
    (tokenRecord.expiresAt !== null && tokenRecord.expiresAt <= now)
  ) {
    return mcpJson(401, {
      _tag: "Bwf.UnauthorizedError",
      message: "Agent API token is invalid, revoked, or expired.",
    })
  }

  void Effect.runPromise(input.store.touchAgentApiTokenLastUsed(tokenRecord.id, now)).catch(() => undefined)

  let parsedBody: unknown
  try {
    parsedBody = JSON.parse(await input.request.text())
  } catch {
    return mcpErr(null, -32700, "Parse error: invalid JSON.")
  }

  const rpc = asRecord(parsedBody)
  const rpcID = typeof rpc?.id === "string" || typeof rpc?.id === "number" ? rpc.id : null
  if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
    return mcpErr(rpcID, -32600, "Invalid Request: expected JSON-RPC 2.0 envelope.")
  }

  if (rpc.method === "notifications/initialized" || rpc.method === "notifications/cancelled") {
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } })
  }

  if (rpc.method === "initialize") {
    const initParams = asRecord(rpc.params)
    const requestedVersion = typeof initParams?.protocolVersion === "string" ? initParams.protocolVersion : undefined
    const protocolVersion =
      requestedVersion && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION
    return mcpOk(rpcID, {
      protocolVersion,
      serverInfo: { name: "bwf-mcp", version: "2.0.0" },
      capabilities: { tools: {}, resources: {} },
      instructions: MCP_SERVER_INSTRUCTIONS,
    })
  }

  if (rpc.method === "resources/list") {
    return mcpOk(rpcID, {
      resources: AttentionMcp.MCP_APP_RESOURCES,
    })
  }

  if (rpc.method === "resources/read") {
    const readParams = asRecord(rpc.params)
    const uri = typeof readParams?.uri === "string" ? readParams.uri : ""
    const mode =
      uri === "ui://terces/intake"
        ? "intake"
        : uri === "ui://terces/share"
          ? "share"
          : uri === "ui://terces/rotation"
            ? "rotation"
            : undefined
    if (!mode) {
      return mcpErr(rpcID, -32002, `Unknown MCP App resource: ${uri}`)
    }
    return mcpOk(rpcID, {
      contents: [
        {
          uri,
          mimeType: "text/html;profile=mcp-app",
          text: renderSecretIntakeHtml({ mode }),
        },
      ],
    })
  }

  if (rpc.method === "tools/list") {
    return mcpOk(rpcID, { tools: McpCatalog.MCP_SURFACE_TOOLS })
  }

  if (rpc.method !== "tools/call") {
    return mcpErr(rpcID, -32601, `Method not found: ${rpc.method}`)
  }

  const params = asRecord(rpc.params)
  const toolName = typeof params?.name === "string" ? params.name : ""
  const args = asRecord(params?.arguments) ?? {}

  const ctx: McpContext = {
    rpcID,
    now,
    tokenRecord,
    store: input.store,
    github: input.github,
    braid: input.braid,
    targets: input.targets,
    triage: input.triage,
    sendLinkCodeEmail: input.sendLinkCodeEmail,
    vault: input.vault,
    appDomain: input.appDomain,
  }

  if (toolName === "discover_tools") {
    return handleDiscoverTools(ctx, args)
  }

  if (toolName === "call_tool") {
    const targetName = typeof args.name === "string" ? args.name.trim() : ""
    if (!targetName) {
      return mcpErr(rpcID, -32602, "call_tool requires non-empty `name`.")
    }
    if (targetName === "call_tool") {
      return mcpErr(rpcID, -32602, "Cannot recursively invoke call_tool.")
    }
    if (args.arguments !== undefined && !asRecord(args.arguments)) {
      return mcpErr(rpcID, -32602, "call_tool `arguments` must be an object.")
    }
    const innerArgs = asRecord(args.arguments) ?? {}
    if (targetName === "discover_tools") {
      return handleDiscoverTools(ctx, innerArgs)
    }
    return dispatchCatalogTool(ctx, targetName, innerArgs, input.request.url)
  }

  return dispatchCatalogTool(ctx, toolName, args, input.request.url)
}
