import { BwfError } from "@bwf/schema/error"
import { Source } from "@bwf/schema/source"
import { Tenant } from "@bwf/schema/tenant"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const root = "/api/tenants/:tenantID/source"
const repo = `${root}/:owner/:name`

const params = { tenantID: Tenant.ID, owner: Schema.String, name: Schema.String }
const error = [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError] as const

export const SourceGroup = HttpApiGroup.make("bwf.source")
  .add(
    HttpApiEndpoint.get("source.list", root, {
      params: { tenantID: Tenant.ID },
      success: Schema.Array(Source.Repository),
      error: [BwfError.ForbiddenError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.list",
        summary: "List repositories to read",
        description: "List the repositories whose code a tenant's members can read.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.tree", `${repo}/tree`, {
      params,
      query: { at: Schema.optional(Source.Sha) },
      success: Source.Tree,
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.tree",
        summary: "List files",
        description: "List all files of a repository, as they are on its main branch or were after one commit.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.text", `${repo}/text`, {
      params,
      query: { at: Source.Sha, path: Source.Path },
      success: Source.Text,
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.text",
        summary: "Read a file",
        description: "Read the text of a file as it was after one commit.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.origins", `${repo}/origins`, {
      params,
      query: { at: Source.Sha, path: Source.Path },
      success: Source.Origins,
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.origins",
        summary: "Say why lines are there",
        description: "For each line of a file, say which landing wrote it, who made that and why.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.landings", `${repo}/landings`, {
      params,
      query: { path: Schema.optional(Source.Path) },
      success: Schema.Array(Source.Landing),
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.landings",
        summary: "List landings",
        description: "List what landed last in a repository, or in one file or folder of it, newest first.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.parts", `${repo}/parts`, {
      params,
      query: { at: Source.Sha, path: Schema.optional(Source.Path) },
      success: Schema.Array(Source.Part),
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.parts",
        summary: "Say what changed a folder",
        description: "For each file and folder in a folder, say which landing changed it last before one commit.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("source.search", `${repo}/search`, {
      params,
      query: { words: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(200)) },
      success: Schema.Array(Source.Match),
      error,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "source.search",
        summary: "Search code",
        description: "Find files with these words in the main branch of a repository.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "source",
      description: "The code of a tenant's repositories, and why each line is there. GitHub provides it.",
    }),
  )
