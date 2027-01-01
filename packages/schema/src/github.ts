export * as GitHub from "./github.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

/** A GitHub App installation's numeric ID, as GitHub reports it. */
export const InstallationID = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("Bwf.GitHub.InstallationID"),
  Schema.annotate({ identifier: "Bwf.GitHub.InstallationID" }),
)
export type InstallationID = typeof InstallationID.Type

/** `owner/name` of a GitHub repository, as `git clone https://github.com/<owner>/<name>` takes it. */
export const RepositoryName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u),
).pipe(Schema.brand("Bwf.GitHub.RepositoryName"), Schema.annotate({ identifier: "Bwf.GitHub.RepositoryName" }))
export type RepositoryName = typeof RepositoryName.Type

/** A GitHub account (user or organization) where a tenant's members installed the BWF GitHub App. */
export class Installation extends Schema.Class<Installation>("Bwf.GitHub.Installation")({
  id: InstallationID,
  account: Schema.String,
  accountType: Schema.String,
  createdAt: Schema.Number,
}) {}

export class Repository extends Schema.Class<Repository>("Bwf.GitHub.Repository")({
  fullName: RepositoryName,
  installationID: InstallationID,
  private: Schema.Boolean,
  defaultBranch: optional(Schema.String),
}) {}

export class Connection extends Schema.Class<Connection>("Bwf.GitHub.Connection")({
  installations: Schema.Array(Installation),
  /** Where a member installs the App on another account; absent when the App isn't configured. */
  installURL: optional(Schema.String),
}) {}

export class ConnectStart extends Schema.Class<ConnectStart>("Bwf.GitHub.ConnectStart")({
  /** Open in a browser: GitHub asks the member to authorize, then returns to BWF's callback. */
  url: Schema.String,
}) {}
