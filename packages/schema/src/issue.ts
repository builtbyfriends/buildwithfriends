export * as Issue from "./issue.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { optional, statics } from "./schema.js"

export const ID = Schema.String.check(Schema.isPattern(/^iss_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Issue.ID"),
  Schema.annotate({ identifier: "Bwf.Issue.ID" }),
  statics((schema) => {
    const create = () => schema.make("iss_" + ascending())
    return { create }
  }),
)
export type ID = typeof ID.Type

export const LabelID = Schema.String.check(Schema.isPattern(/^lbl_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Issue.LabelID"),
  Schema.annotate({ identifier: "Bwf.Issue.LabelID" }),
  statics((schema) => {
    const create = () => schema.make("lbl_" + ascending())
    return { create }
  }),
)
export type LabelID = typeof LabelID.Type

export const LabelGroupID = Schema.String.check(Schema.isPattern(/^lbg_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Issue.LabelGroupID"),
  Schema.annotate({ identifier: "Bwf.Issue.LabelGroupID" }),
  statics((schema) => {
    const create = () => schema.make("lbg_" + ascending())
    return { create }
  }),
)
export type LabelGroupID = typeof LabelGroupID.Type

export const CommentID = Schema.String.check(Schema.isPattern(/^icm_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Issue.CommentID"),
  Schema.annotate({ identifier: "Bwf.Issue.CommentID" }),
  statics((schema) => {
    const create = () => schema.make("icm_" + ascending())
    return { create }
  }),
)
export type CommentID = typeof CommentID.Type

export const Status = Schema.Literals(["queued", "working", "needs_you", "blocked", "done", "canceled"]).annotate({
  identifier: "Bwf.Issue.Status",
})
export type Status = typeof Status.Type

/** Linear convention: 0 = None, 1 = Urgent, 2 = High, 3 = Medium, 4 = Low. */
export const Priority = Schema.Literals([0, 1, 2, 3, 4]).annotate({
  identifier: "Bwf.Issue.Priority",
})
export type Priority = typeof Priority.Type

export class LabelGroup extends Schema.Class<LabelGroup>("Bwf.Issue.LabelGroup")({
  id: LabelGroupID,
  name: Schema.String,
  exclusive: Schema.Boolean,
  createdAt: Schema.Number,
}) {}

export class Label extends Schema.Class<Label>("Bwf.Issue.Label")({
  id: LabelID,
  name: Schema.String,
  color: Schema.String,
  groupID: optional(LabelGroupID),
  createdAt: Schema.Number,
}) {}

export class Comment extends Schema.Class<Comment>("Bwf.Issue.Comment")({
  id: CommentID,
  issueID: ID,
  authorID: Schema.String,
  authorRole: Schema.Literals(["user", "agent"]),
  /** Set for an author who is not a member of the space, such as someone in Linear. For a bot it is the id of its model. */
  authorName: optional(Schema.String),
  body: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export class Info extends Schema.Class<Info>("Bwf.Issue.Info")({
  id: ID,
  projectID: optional(Schema.String),
  key: Schema.String,
  title: Schema.String,
  description: Schema.String,
  status: Status,
  priority: Priority,
  assigneeID: optional(Schema.String),
  labelIDs: Schema.Array(LabelID),
  parentIssueID: optional(ID),
  linkedThreadID: optional(Schema.String),
  branch: optional(Schema.String),
  prURL: optional(Schema.String),
  /** The same issue in the connected Linear team. */
  linearURL: optional(Schema.String),
  touchedScopes: Schema.Array(Schema.String),
  sortOrder: Schema.String,
  version: Schema.Int,
  syncSeq: Schema.Int,
  archivedAt: optional(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

export class ProjectStats extends Schema.Class<ProjectStats>("Bwf.Issue.ProjectStats")({
  projectID: Schema.String,
  total: Schema.Int,
  done: Schema.Int,
  working: Schema.Int,
  needsYou: Schema.Int,
  blocked: Schema.Int,
  queued: Schema.Int,
}) {}

export const CreateInput = Schema.Struct({
  projectID: optional(Schema.NullOr(Schema.String)),
  keyPrefix: optional(Schema.String),
  title: Schema.String.check(Schema.isNonEmpty()),
  description: optional(Schema.String),
  status: optional(Status),
  priority: optional(Priority),
  assigneeID: optional(Schema.NullOr(Schema.String)),
  labelIDs: optional(Schema.Array(Schema.String)),
  parentIssueID: optional(Schema.NullOr(Schema.String)),
  linkedThreadID: optional(Schema.NullOr(Schema.String)),
  branch: optional(Schema.NullOr(Schema.String)),
  prURL: optional(Schema.NullOr(Schema.String)),
  touchedScopes: optional(Schema.Array(Schema.String)),
  sortOrder: optional(Schema.String),
}).annotate({ identifier: "Bwf.Issue.CreateInput" })
export type CreateInput = typeof CreateInput.Type

export const UpdateInput = Schema.Struct({
  expectedVersion: optional(Schema.Int),
  projectID: optional(Schema.NullOr(Schema.String)),
  title: optional(Schema.String.check(Schema.isNonEmpty())),
  description: optional(Schema.String),
  status: optional(Status),
  priority: optional(Priority),
  assigneeID: optional(Schema.NullOr(Schema.String)),
  labelIDs: optional(Schema.Array(Schema.String)),
  addLabelIDs: optional(Schema.Array(Schema.String)),
  removeLabelIDs: optional(Schema.Array(Schema.String)),
  parentIssueID: optional(Schema.NullOr(Schema.String)),
  linkedThreadID: optional(Schema.NullOr(Schema.String)),
  branch: optional(Schema.NullOr(Schema.String)),
  prURL: optional(Schema.NullOr(Schema.String)),
  touchedScopes: optional(Schema.Array(Schema.String)),
  sortOrder: optional(Schema.String),
  archivedAt: optional(Schema.NullOr(Schema.Number)),
}).annotate({ identifier: "Bwf.Issue.UpdateInput" })
export type UpdateInput = typeof UpdateInput.Type

export const BatchItem = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  expectedVersion: optional(Schema.Int),
  projectID: optional(Schema.NullOr(Schema.String)),
  title: optional(Schema.String.check(Schema.isNonEmpty())),
  description: optional(Schema.String),
  status: optional(Status),
  priority: optional(Priority),
  assigneeID: optional(Schema.NullOr(Schema.String)),
  labelIDs: optional(Schema.Array(Schema.String)),
  addLabelIDs: optional(Schema.Array(Schema.String)),
  removeLabelIDs: optional(Schema.Array(Schema.String)),
  parentIssueID: optional(Schema.NullOr(Schema.String)),
  sortOrder: optional(Schema.String),
  archivedAt: optional(Schema.NullOr(Schema.Number)),
}).annotate({ identifier: "Bwf.Issue.BatchItem" })
export type BatchItem = typeof BatchItem.Type

export const BatchUpdateInput = Schema.Struct({
  items: Schema.Array(BatchItem),
}).annotate({ identifier: "Bwf.Issue.BatchUpdateInput" })
export type BatchUpdateInput = typeof BatchUpdateInput.Type
