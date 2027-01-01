import { BwfError } from "@bwf/schema/error"
import { Ket } from "@bwf/schema/ket"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/ket"

export const KetGroup = HttpApiGroup.make("bwf.ket")
  .add(
    HttpApiEndpoint.get("ket.status", root, {
      params: { tenantID: Tenant.ID },
      success: Ket.Connection,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "ket.status",
        summary: "Get Ket source connection",
        description: "Get the Ket Hub server connected to a tenant as a source of changes and CI runs.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("ket.connect", root, {
      params: { tenantID: Tenant.ID },
      payload: Ket.ConnectInput,
      success: Ket.Connection,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "ket.connect",
        summary: "Connect Ket source",
        description: "Verify and save a Ket Hub URL and API key (plus optional Ket Gate settings) for a tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("ket.disconnect", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Boolean,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "ket.disconnect",
        summary: "Disconnect Ket source",
        description: "Remove the tenant's Ket source connection.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "ket",
      description: "Per-space Ket Hub source connections for Changes and Runs.",
    }),
  )
