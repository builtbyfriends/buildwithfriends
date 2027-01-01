export * as Ket from "./ket.js"

import { Schema } from "effect"
import { GitHub } from "./github.js"
import { optional } from "./schema.js"

/** A Ket Hub server connected to a space as a source of changes and CI runs. */
export class Source extends Schema.Class<Source>("Bwf.Ket.Source")({
  url: Schema.String,
  gateUrl: optional(Schema.String),
  gateRepo: optional(GitHub.RepositoryName),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
}) {}

/** The space's current Ket source connection, if any. */
export class Connection extends Schema.Class<Connection>("Bwf.Ket.Connection")({
  source: optional(Source),
  repos: Schema.Array(GitHub.RepositoryName),
}) {}

/** Credentials to connect a space to a Ket Hub server (and optional Ket Gate). */
export class ConnectInput extends Schema.Class<ConnectInput>("Bwf.Ket.ConnectInput")({
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  gateUrl: optional(Schema.String.check(Schema.isMaxLength(2048))),
  gateKey: optional(Schema.String.check(Schema.isMaxLength(2048))),
  gateRepo: optional(GitHub.RepositoryName),
}) {}
