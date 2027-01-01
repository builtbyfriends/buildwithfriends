import { Channel } from "@bwf/schema/channel"
import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/channels"

export const ChannelGroup = HttpApiGroup.make("bwf.channel")
  .add(
    HttpApiEndpoint.get("channel.list", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Channel.Info),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.list",
        summary: "List channels",
        description: "List text and voice channels in a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("channel.create", root, {
      params: { tenantID: Tenant.ID },
      payload: Channel.CreateInput,
      success: Channel.Info,
      error: [BwfError.ForbiddenError, BwfError.ConflictError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.create",
        summary: "Create channel",
        description: "Create a build, text, or voice channel in a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("channel.bindSession", `${root}/:channelID/session`, {
      params: { tenantID: Tenant.ID, channelID: Channel.ID },
      payload: Channel.BindSessionInput,
      success: Channel.Info,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.bindSession",
        summary: "Bind agent session",
        description: "Bind a shared multiplayer channel to an agent session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("channel.setRepo", `${root}/:channelID/repo`, {
      params: { tenantID: Tenant.ID, channelID: Channel.ID },
      payload: Channel.SetRepoInput,
      success: Channel.Info,
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.setRepo",
        summary: "Set Build channel repository",
        description:
          "Point a Build channel at a GitHub repository the tenant's installations can reach (or null to clear). Its sandbox clones the repository on its next start, or right away if running.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("channel.update", `${root}/:channelID`, {
      params: { tenantID: Tenant.ID, channelID: Channel.ID },
      payload: Channel.UpdateInput,
      success: Channel.Info,
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.ConflictError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.update",
        summary: "Update channel",
        description: "Rename a build, text, or voice channel or update its slug.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("channel.delete", `${root}/:channelID`, {
      params: { tenantID: Tenant.ID, channelID: Channel.ID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "channel.delete",
        summary: "Delete channel",
        description:
          "Permanently delete a build, text, or voice channel. Build channels also tear down their AI session, sandbox, and saved files. Safe to retry after a failure.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "channel",
      description: "Tenant text and voice channel routes.",
    }),
  )
