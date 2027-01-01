import { BwfError } from "@bwf/schema/error"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants"

export const TenantGroup = HttpApiGroup.make("bwf.tenant")
  .add(
    HttpApiEndpoint.get("tenant.list", root, {
      success: Schema.Array(Tenant.Summary),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.list",
        summary: "List tenants",
        description: "List all tenants the authenticated user belongs to.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("tenant.create", root, {
      payload: Tenant.CreateInput,
      success: Tenant.Summary,
      error: [BwfError.ConflictError, BwfError.InvalidRequestError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.create",
        summary: "Create tenant",
        description: "Create a new tenant and assign the caller as owner.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("tenant.get", `${root}/:tenantID`, {
      params: { tenantID: Tenant.ID },
      success: Tenant.Summary,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.get",
        summary: "Get tenant",
        description: "Fetch a tenant visible to the authenticated user.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("tenant.update", `${root}/:tenantID`, {
      params: { tenantID: Tenant.ID },
      payload: Tenant.UpdateInput,
      success: Tenant.Info,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.update",
        summary: "Update tenant",
        description: "Update tenant display metadata or slug.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("tenant.members", `${root}/:tenantID/members`, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Tenant.Member),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.members",
        summary: "List tenant members",
        description: "List members and roles within a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("tenant.member.update", `${root}/:tenantID/members/:userID`, {
      params: { tenantID: Tenant.ID, userID: User.ID },
      payload: Tenant.UpdateMemberRoleInput,
      success: Tenant.Member,
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.member.update",
        summary: "Update member role",
        description: "Change a tenant member's role.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("tenant.member.remove", `${root}/:tenantID/members/:userID`, {
      params: { tenantID: Tenant.ID, userID: User.ID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.member.remove",
        summary: "Remove tenant member",
        description: "Remove a member from a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("tenant.landing.clear", `${root}/:tenantID/landing-channel`, {
      params: { tenantID: Tenant.ID },
      success: Schema.Struct({ cleared: Schema.Boolean }),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.landing.clear",
        summary: "Clear landing channel",
        description: "Forget the channel the signed-in user's invite link was for, once an app has opened it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("tenant.block.list", `${root}/:tenantID/blocks`, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Tenant.Block),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.block.list",
        summary: "List blocked people",
        description: "List people who can't rejoin the tenant through an invite link.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("tenant.block.add", `${root}/:tenantID/blocks/:userID`, {
      params: { tenantID: Tenant.ID, userID: User.ID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.block.add",
        summary: "Remove and block a member",
        description:
          "Remove a member, drop their pending invitations, and keep them from rejoining through an invite link. A new email invitation lifts the block when they accept it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("tenant.block.remove", `${root}/:tenantID/blocks/:userID`, {
      params: { tenantID: Tenant.ID, userID: User.ID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.block.remove",
        summary: "Unblock a person",
        description: "Let a blocked person join through an invite link again.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("tenant.invite.list", `${root}/:tenantID/invites`, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Tenant.Invite),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.list",
        summary: "List tenant invitations",
        description: "List pending invitations for a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("tenant.invite.create", `${root}/:tenantID/invites`, {
      params: { tenantID: Tenant.ID },
      payload: Tenant.CreateInviteInput,
      success: Tenant.Invite,
      error: [BwfError.ForbiddenError, BwfError.ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.create",
        summary: "Invite member",
        description: "Create a tenant invitation for an email address.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("tenant.invite.resend", `${root}/:tenantID/invites/:inviteID/resend`, {
      params: { tenantID: Tenant.ID, inviteID: Tenant.InviteID },
      success: Tenant.Invite,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.InvalidRequestError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.resend",
        summary: "Resend invitation email",
        description: "Resend the invitation email for an active pending tenant invitation.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("tenant.invite.cancel", `${root}/:tenantID/invites/:inviteID`, {
      params: { tenantID: Tenant.ID, inviteID: Tenant.InviteID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.cancel",
        summary: "Cancel invitation",
        description: "Cancel a pending tenant invitation.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("tenant.invite.mine", "/api/invites", {
      success: Schema.Array(Tenant.PendingInvite),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.mine",
        summary: "List my pending invitations",
        description: "List unexpired pending tenant invitations matching the authenticated user's email.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("tenant.invite.accept", "/api/invites/:inviteID/accept", {
      params: { inviteID: Tenant.InviteID },
      success: Tenant.Summary,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.InvalidRequestError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "tenant.invite.accept",
        summary: "Accept invitation",
        description: "Accept a pending tenant invitation matching the authenticated user's email.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "tenant",
      description: "Tenant governance, membership, and invitation routes.",
    }),
  )
