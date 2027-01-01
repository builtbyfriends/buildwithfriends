import { BwfError } from "@bwf/schema/error"
import { InviteLink } from "@bwf/schema/invite-link"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/invite-links"

export const InviteLinkGroup = HttpApiGroup.make("bwf.invite-link")
  .add(
    HttpApiEndpoint.get("invite-link.list", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(InviteLink.Info),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "invite-link.list",
        summary: "List invite links",
        description: "List a tenant's live invite links: all of them for admins, their own for everyone else.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("invite-link.create", root, {
      params: { tenantID: Tenant.ID },
      payload: InviteLink.CreateInput,
      success: InviteLink.Info,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "invite-link.create",
        summary: "Create invite link",
        description:
          "Create a link anyone can join the tenant with. Asking again for the same kind of link returns the live one.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("invite-link.cancel", `${root}/:code`, {
      params: { tenantID: Tenant.ID, code: InviteLink.Code },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "invite-link.cancel",
        summary: "Cancel invite link",
        description: "Stop a link from working. Its maker and admins can cancel it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("invite-link.preview", "/api/invite-links/:code", {
      params: { code: InviteLink.Code },
      success: InviteLink.Preview,
      error: [BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "invite-link.preview",
        summary: "Look at an invite link",
        description: "Show what a link leads to, and whether the signed-in user already belongs there.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("invite-link.join", "/api/invite-links/:code/join", {
      params: { code: InviteLink.Code },
      success: InviteLink.Joined,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.InvalidRequestError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "invite-link.join",
        summary: "Join with an invite link",
        description: "Join the link's tenant as the signed-in user.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "invite-link",
      description: "Shareable links that let anyone join a tenant.",
    }),
  )
