export * as Project from "./project.js"

import { Schema } from "effect"
import { GitHub } from "./github.js"
import { ascending } from "./identifier.js"
import { optional, Slug, statics } from "./schema.js"
import { Tenant } from "./tenant.js"

export const ID = Schema.String.check(Schema.isPattern(/^prj_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Project.ID"),
  Schema.annotate({ identifier: "Bwf.Project.ID" }),
  statics((schema) => {
    const create = () => schema.make("prj_" + ascending())
    return { create }
  }),
)
export type ID = typeof ID.Type

export const ThreadID = Schema.String.check(Schema.isPattern(/^thd_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Project.ThreadID"),
  Schema.annotate({ identifier: "Bwf.Project.ThreadID" }),
  statics((schema) => {
    const create = () => schema.make("thd_" + ascending())
    return { create }
  }),
)
export type ThreadID = typeof ThreadID.Type

export const Status = Schema.Literals(["planned", "in_progress", "paused", "completed", "canceled"]).annotate({
  identifier: "Bwf.Project.Status",
})
export type Status = typeof Status.Type

export const ThreadMode = Schema.Literals(["coding", "readonly"]).annotate({
  identifier: "Bwf.Project.ThreadMode",
})
export type ThreadMode = typeof ThreadMode.Type

export const ThreadStatus = Schema.Literals([
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "stopped",
]).annotate({
  identifier: "Bwf.Project.ThreadStatus",
})
export type ThreadStatus = typeof ThreadStatus.Type

/**
 * Derives the upstream OpenCode workspace ID (`wrk_*`) for a coding thread's isolated sandbox.
 * Coding threads reuse `AppSandboxDO`, `GitGateway`, and preview origins directly without a channel.
 */
export function workspaceID(threadID: ThreadID): string {
  return `wrk_${threadID.slice("thd_".length)}`
}

export class Info extends Schema.Class<Info>("Bwf.Project.Info")({
  id: ID,
  tenantID: Tenant.ID,
  slug: Slug,
  name: Schema.String,
  /** Lifecycle status mirroring Linear Projects (defaults to `in_progress`). */
  status: optional(Status),
  /** Concise 1-line human summary (max 160 chars), distinct from agent `instructions`. */
  summary: optional(Schema.String),
  /** Name of an icon in the design system, such as `rocket`. */
  icon: optional(Schema.String),
  /** Standing project instructions injected into the coordinator and every new thread. */
  instructions: optional(Schema.String),
  /** Primary GitHub repository (`owner/name`) associated with this project. */
  repo: optional(GitHub.RepositoryName),
  /** Bare OpenCode session ID for this project's single shared Coordinator. */
  coordinatorSessionID: optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export class ThreadInfo extends Schema.Class<ThreadInfo>("Bwf.Project.ThreadInfo")({
  id: ThreadID,
  projectID: ID,
  tenantID: Tenant.ID,
  title: Schema.String,
  mode: ThreadMode,
  status: ThreadStatus,
  /** OpenCode session ID inside `TenantOpenCodeDO`. */
  openCodeSessionID: optional(Schema.String),
  /** Git branch isolated for this coding thread (omitted for `readonly` threads). */
  branch: optional(Schema.String),
  /** Preview origin serving whatever a coding thread runs in its sandbox. */
  previewURL: optional(Schema.String),
  /** Pull request URL opened by this thread, if any. */
  prURL: optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export const CreateInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  slug: Slug,
  status: optional(Status),
  summary: optional(Schema.String),
  repo: optional(GitHub.RepositoryName),
  instructions: optional(Schema.String),
}).annotate({ identifier: "Bwf.Project.CreateInput" })
export type CreateInput = typeof CreateInput.Type

export const UpdateInput = Schema.Struct({
  name: optional(Schema.String.check(Schema.isNonEmpty())),
  status: optional(Status),
  summary: optional(Schema.NullOr(Schema.String)),
  repo: optional(Schema.NullOr(GitHub.RepositoryName)),
  instructions: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Project.UpdateInput" })
export type UpdateInput = typeof UpdateInput.Type
