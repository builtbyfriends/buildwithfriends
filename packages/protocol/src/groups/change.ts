import { BwfError } from "@bwf/schema/error"
import { Change } from "@bwf/schema/change"
import { Tenant } from "@bwf/schema/tenant"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/changes"

export const ChangeGroup = HttpApiGroup.make("bwf.change")
  .add(
    HttpApiEndpoint.get("change.list", root, {
      params: { tenantID: Tenant.ID },
      success: Change.List,
      error: [BwfError.ForbiddenError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "change.list",
        summary: "List changes",
        description: "List the code changes in the repositories that a tenant's GitHub connection reaches.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("change.get", `${root}/:changeID`, {
      params: { tenantID: Tenant.ID, changeID: Change.ID },
      success: Change.Detail,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "change.get",
        summary: "Get change",
        description: "Get a code change with its commits, its checks, and its diff.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "changes",
      description: "What landed in a tenant's repositories, what is open, and what the checks say. Braid provides it.",
    }),
  )
