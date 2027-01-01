import { BwfError } from "@bwf/schema/error"
import { Run } from "@bwf/schema/run"
import { NonNegativeInt } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/runs"

export const RunGroup = HttpApiGroup.make("bwf.run")
  .add(
    HttpApiEndpoint.get("run.list", root, {
      params: { tenantID: Tenant.ID },
      success: Run.List,
      error: [BwfError.ForbiddenError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "run.list",
        summary: "List runs",
        description: "List what Braid runs now and what it ran, in the repositories that a tenant can see.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("run.get", `${root}/:runID`, {
      params: { tenantID: Tenant.ID, runID: Run.ID },
      success: Run.Detail,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "run.get",
        summary: "Get run",
        description: "Get a run with why each workflow started or not, its jobs and their steps.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("run.log", `${root}/:runID/log`, {
      params: { tenantID: Tenant.ID, runID: Run.ID },
      query: {
        workflow: Schema.String.check(Schema.isNonEmpty()),
        offset: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt)),
      },
      success: Run.Log,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "run.log",
        summary: "Read the log of a workflow",
        description: "Read what the workflow of a file printed after an offset in bytes, without its secrets.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "runs",
      description: "The workflows that Braid runs for what lands in a tenant's repositories. Nothing here starts one.",
    }),
  )
