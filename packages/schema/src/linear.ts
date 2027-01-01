export * as Linear from "./linear.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

export const State = Schema.Literals([
  "disconnected",
  /** Signed in, but no team is chosen yet. */
  "choosing_team",
  "importing",
  "connected",
  /** Linear no longer accepts the sign-in. */
  "signed_out",
]).annotate({ identifier: "Bwf.Linear.State" })
export type State = typeof State.Type

export class Team extends Schema.Class<Team>("Bwf.Linear.Team")({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  issueCount: Schema.Int,
}) {}

export class Status extends Schema.Class<Status>("Bwf.Linear.Status")({
  state: State,
  /** Whether signing in through Linear's own page is set up. An API key always works. */
  signIn: Schema.Boolean,
  workspace: optional(Schema.String),
  workspaceURL: optional(Schema.String),
  team: optional(Team),
  /** Whether issues that existed before connecting are sent to Linear too. */
  sendExisting: Schema.Boolean,
  /** Issues in the space that Linear does not have. */
  unsentCount: Schema.Int,
  imported: Schema.Int,
  total: Schema.Int,
  lastSyncedAt: optional(Schema.Number),
  /** Why the last sync did not finish, or the last change that Linear refused. */
  problem: optional(Schema.String),
}) {}

export const DocumentKind = Schema.Literals([
  /** The long description of the project. */
  "overview",
  /** Its status updates, newest first. */
  "updates",
  "document",
  "link",
]).annotate({ identifier: "Bwf.Linear.DocumentKind" })
export type DocumentKind = typeof DocumentKind.Type

/** Something written about a project in Linear, or a link that was added to the project there. */
export class Document extends Schema.Class<Document>("Bwf.Linear.Document")({
  id: Schema.String,
  kind: DocumentKind,
  title: Schema.String,
  /** Where bots read it. Unset for a link, which has nothing to read here. */
  path: optional(Schema.String),
  /** The issue it belongs to, such as `BWF-12`. */
  issueKey: optional(Schema.String),
  /** Its page in Linear, or where the link goes. */
  url: Schema.String,
  updatedAt: Schema.Number,
}) {}

export const KeyInput = Schema.Struct({ key: Schema.String.check(Schema.isNonEmpty()) }).annotate({
  identifier: "Bwf.Linear.KeyInput",
})

export const TeamInput = Schema.Struct({ teamID: Schema.String.check(Schema.isNonEmpty()) }).annotate({
  identifier: "Bwf.Linear.TeamInput",
})

export const SettingsInput = Schema.Struct({ sendExisting: Schema.Boolean }).annotate({
  identifier: "Bwf.Linear.SettingsInput",
})
