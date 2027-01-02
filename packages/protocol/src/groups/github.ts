import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/github"

const installation = {
  tenantID: Tenant.ID,
  installationID: Schema.NumberFromString.pipe(Schema.decodeTo(GitHub.InstallationID)),
}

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
          "Returns a GitHub authorize URL to open in a browser. After the member authorizes, every installation of the BWF GitHub App they can reach is linked to the tenant. None of its repositories are used until someone chooses them.",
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
        description: "List the repositories that someone chose for the tenant.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("github.installation.repositories", `${root}/installations/:installationID/repositories`, {
      params: installation,
      success: Schema.Array(GitHub.Repository),
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.installation.repositories",
        summary: "List an account's repositories",
        description: "List all repositories that a linked GitHub account lets the App read, to choose from.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("github.installation.choose", `${root}/installations/:installationID/repositories`, {
      params: installation,
      payload: GitHub.Choice,
      success: GitHub.Installation,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "github.installation.choose",
        summary: "Choose an account's repositories",
        description: "Set which repositories of a linked GitHub account the tenant uses, for its changes and its bots.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("github.installation.remove", `${root}/installations/:installationID`, {
      params: installation,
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
