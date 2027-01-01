import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/github"

export const GitHubGroup = HttpApiGroup.make("bwf.github")
  .add(
    HttpApiEndpoint.get("github.get", root, {
      params: { tenantID: Tenant.ID },
      success: GitHub.Connection,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.get",
        summary: "Get GitHub connection",
        description: "List the GitHub App installations linked to a tenant, which its sandboxes use for git.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("github.connect", `${root}/connect`, {
      params: { tenantID: Tenant.ID },
      success: GitHub.ConnectStart,
      error: [BwfError.ForbiddenError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.connect",
        summary: "Start connecting GitHub",
        description:
          "Returns a GitHub authorize URL to open in a browser. After the member authorizes, every installation of the BWF GitHub App they can reach is linked to the tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("github.repositories", `${root}/repositories`, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(GitHub.Repository),
      error: [BwfError.ForbiddenError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.repositories",
        summary: "List repositories",
        description: "List repositories the tenant's GitHub App installations can reach.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("github.installation.remove", `${root}/installations/:installationID`, {
      params: {
        tenantID: Tenant.ID,
        installationID: Schema.NumberFromString.pipe(Schema.decodeTo(GitHub.InstallationID)),
      },
      success: Schema.Boolean,
      error: [BwfError.ForbiddenError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.installation.remove",
        summary: "Unlink GitHub installation",
        description: "Stop the tenant's sandboxes from using a GitHub App installation.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "github",
      description: "GitHub App installations and repositories for a tenant's sandboxes.",
    }),
  )
