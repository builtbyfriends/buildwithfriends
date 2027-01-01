import { BwfError } from "@bwf/schema/error"
import { Braid } from "@bwf/schema/braid"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/braid"

export const BraidGroup = HttpApiGroup.make("bwf.braid")
  .add(
    HttpApiEndpoint.get("braid.status", root, {
      params: { tenantID: Tenant.ID },
      success: Braid.Connection,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "braid.status",
        summary: "Get Braid source connection",
        description: "Get the Braid Hub server connected to a tenant as a source of changes and CI runs.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("braid.connect", root, {
      params: { tenantID: Tenant.ID },
      payload: Braid.ConnectInput,
      success: Braid.Connection,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "braid.connect",
        summary: "Connect Braid source",
        description: "Verify and save a Braid Hub URL and API key (plus optional Braid Gate settings) for a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("braid.disconnect", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Boolean,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "braid.disconnect",
        summary: "Disconnect Braid source",
        description: "Remove the tenant's Braid source connection.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "braid",
      description: "Per-space Braid Hub source connections for Changes and Runs.",
    }),
  )
