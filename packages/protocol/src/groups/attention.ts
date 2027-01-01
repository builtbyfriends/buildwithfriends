import { Attention } from "@bwf/schema/attention"
import { BwfError } from "@bwf/schema/error"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

export const AttentionGroup = HttpApiGroup.make("bwf.attention")
  .add(
    HttpApiEndpoint.get("attention.list", "/api/attention", {
      success: Schema.Array(Attention.Item),
      error: [BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "attention.list",
        summary: "List attention items",
        description: "List cross-space attention items for the authenticated member, sorted by urgency and placement.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("attention.action", "/api/attention/:itemID/action", {
      params: { itemID: Schema.String.check(Schema.isNonEmpty()) },
      payload: Attention.ActionInput,
      success: Schema.Union([
        Attention.Item,
        Schema.Struct({
          removed: Schema.Boolean,
          id: Schema.String,
        }),
      ]),
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "attention.action",
        summary: "Apply attention action",
        description:
          "Apply a human-authoritative action (archive, snooze, urgency, draft, claim, hide, hide_and_remember, restore) to an attention item.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("attention.restore", "/api/attention/:itemID/restore", {
      params: { itemID: Schema.String.check(Schema.isNonEmpty()) },
      payload: Attention.RestoreAttentionInput,
      success: Attention.Item,
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "attention.restore",
        summary: "Restore hidden attention item",
        description:
          "Unhide a triage-filtered attention item, set human visibility override, and optionally remember a standing preference rule.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("attention.reorder", "/api/attention/reorder", {
      payload: Attention.ReorderInput,
      success: Schema.Struct({
        updated: Schema.Array(Attention.Item),
      }),
      error: [BwfError.NotFoundError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "attention.reorder",
        summary: "Reorder attention item",
        description: "Place an attention item between two neighbors using fractional midpoint scoring.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("mcp.token.create", "/api/mcp/tokens", {
      payload: Attention.CreateAgentTokenInput,
      success: Attention.CreateAgentTokenResult,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "mcp.token.create",
        summary: "Create scoped external agent API token",
        description: "Issue a SHA-256-hashed scoped external agent token for Remote MCP Decision Ingress.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("mcp.token.list", "/api/mcp/tokens", {
      success: Schema.Array(Attention.AgentTokenInfo),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "mcp.token.list",
        summary: "List external agent API tokens",
        description: "List metadata for the authenticated user's external agent API tokens without exposing secrets.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("mcp.token.revoke", "/api/mcp/tokens/:tokenID", {
      params: { tokenID: Schema.String.check(Schema.isNonEmpty()) },
      success: Schema.Struct({ revoked: Schema.Boolean, id: Schema.String }),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "mcp.token.revoke",
        summary: "Revoke external agent API token",
        description: "Revoke an external agent API token owned by the authenticated user.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "attention",
      description: "Cross-space attention inbox and MCP token management routes.",
    }),
  )
