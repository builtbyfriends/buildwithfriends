import { BwfError } from "@bwf/schema/error"
import { Project } from "@bwf/schema/project"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/projects"

export const ProjectGroup = HttpApiGroup.make("bwf.project")
  .add(
    HttpApiEndpoint.get("project.list", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Project.Info),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.list",
        summary: "List projects",
        description: "List first-class projects in a space.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("project.get", `${root}/:projectID`, {
      params: { tenantID: Tenant.ID, projectID: Project.ID },
      success: Project.Info,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.get",
        summary: "Get project",
        description: "Fetch a single project and its shared Coordinator session binding.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("project.create", root, {
      params: { tenantID: Tenant.ID },
      payload: Project.CreateInput,
      success: Project.Info,
      error: [
        BwfError.ForbiddenError,
        BwfError.ConflictError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.create",
        summary: "Create project",
        description: "Create a project in a space and provision its shared container-less Coordinator session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("project.update", `${root}/:projectID`, {
      params: { tenantID: Tenant.ID, projectID: Project.ID },
      payload: Project.UpdateInput,
      success: Project.Info,
      error: [
        BwfError.ForbiddenError,
        BwfError.NotFoundError,
        BwfError.InvalidRequestError,
        BwfError.ServiceUnavailableError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.update",
        summary: "Update project",
        description: "Rename a project, update its standing instructions, or change its GitHub repository.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("project.delete", `${root}/:projectID`, {
      params: { tenantID: Tenant.ID, projectID: Project.ID },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: [BwfError.ForbiddenError, BwfError.NotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "project.delete",
        summary: "Delete project",
        description: "Permanently delete a project from the space.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "project",
      description: "Space projects and shared Coordinator session routes.",
    }),
  )
