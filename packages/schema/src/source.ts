export * as Source from "./source.js"

import { Schema } from "effect"
import { Change } from "./change.js"
import { GitHub } from "./github.js"
import { NonNegativeInt, optional } from "./schema.js"

/** A commit, by all of its ID. */
export const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)).pipe(
  Schema.brand("Bwf.Source.Sha"),
  Schema.annotate({ identifier: "Bwf.Source.Sha" }),
)
export type Sha = typeof Sha.Type

/** Of a file or a folder, from the top of the repository and without a slash at either end. */
export const Path = Schema.String.check(
  Schema.isMaxLength(1000),
  Schema.isPattern(/^(?!\/)(?!.*\/$)(?!.*\/\/)(?!(?:.*\/)?\.\.?(?:\/|$))[^\0\n]+$/u),
).pipe(Schema.brand("Bwf.Source.Path"), Schema.annotate({ identifier: "Bwf.Source.Path" }))
export type Path = typeof Path.Type

export class Repository extends Schema.Class<Repository>("Bwf.Source.Repository")({
  name: GitHub.RepositoryName,
  private: Schema.Boolean,
  branch: optional(Schema.String),
}) {}

/** Something that landed on the main branch. */
export class Landing extends Schema.Class<Landing>("Bwf.Source.Landing")({
  sha: Sha,
  /** What `change.get` takes. */
  change: Change.ID,
  title: Schema.String,
  /** The words of whoever wanted it, or what went wrong. */
  asked: optional(Schema.Struct({ words: Schema.String, who: Schema.String })),
  /** What its author wrote under the title, in Markdown. */
  reason: Schema.String,
  author: Schema.String,
  landedAt: Schema.Number,
}) {}

export class File extends Schema.Class<File>("Bwf.Source.File")({
  path: Schema.String,
  size: NonNegativeInt,
}) {}

/** A file or a folder in a folder, and what changed it last. */
export class Part extends Schema.Class<Part>("Bwf.Source.Part")({
  name: Schema.String,
  landing: Landing,
}) {}

/** All files of a repository as they were after one commit. */
export class Tree extends Schema.Class<Tree>("Bwf.Source.Tree")({
  sha: Sha,
  files: Schema.Array(File),
  /** GitHub didn't send all files, because there are too many. */
  cut: Schema.Boolean,
}) {}

/**
 * The text of a file.
 * `binary`: it isn't text. `large`: it is too long to show.
 */
export class Text extends Schema.Class<Text>("Bwf.Source.Text")({
  path: Schema.String,
  kind: Schema.Literals(["text", "binary", "large"]),
  size: NonNegativeInt,
  text: Schema.String,
}) {}

/** Lines next to each other that one landing wrote. */
export class Span extends Schema.Class<Span>("Bwf.Source.Span")({
  from: NonNegativeInt,
  to: NonNegativeInt,
  /** Its place in `landings`. */
  landing: NonNegativeInt,
}) {}

/** Who wrote each line of a file, and why. */
export class Origins extends Schema.Class<Origins>("Bwf.Source.Origins")({
  landings: Schema.Array(Landing),
  spans: Schema.Array(Span),
}) {}

/** A file with the words of a search, and the lines around them. */
export class Match extends Schema.Class<Match>("Bwf.Source.Match")({
  path: Schema.String,
  fragments: Schema.Array(Schema.String),
}) {}
