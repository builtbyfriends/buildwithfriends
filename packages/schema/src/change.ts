export * as Change from "./change.js"

import { Schema } from "effect"
import { GitHub } from "./github.js"
import { Run } from "./run.js"
import { NonNegativeInt, optional } from "./schema.js"

/** Braid's ID of a change: one of its bundles, or a repository and a commit for what only Git knows. */
export const ID = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)).pipe(
  Schema.brand("Bwf.Change.ID"),
  Schema.annotate({ identifier: "Bwf.Change.ID" }),
)
export type ID = typeof ID.Type

/**
 * How a change is doing.
 * - `open`: on a branch, or proposed. `ready`: approved, and not merged yet.
 * - `merged`: on the main branch without checks. `checking`, `passed`, `failed`: merged, and what the checks say.
 *   Braid takes one that failed back out of the main branch.
 * - `fixing`: an agent repairs it. `blocked`: agents couldn't, so a person has to.
 * - `parked`: nobody works on it for now. `closed`: it is over, and isn't part of the main branch.
 */
export const Status = Schema.Literals([
  "open",
  "ready",
  "merged",
  "checking",
  "passed",
  "failed",
  "fixing",
  "blocked",
  "parked",
  "closed",
]).annotate({ identifier: "Bwf.Change.Status" })
export type Status = typeof Status.Type

/** Something that shows that the change works, such as a picture. */
export class Proof extends Schema.Class<Proof>("Bwf.Change.Proof")({
  label: Schema.String,
  url: Schema.String,
}) {}

/** What a changelog entry shows of how it was, or how it is. */
export class Shown extends Schema.Class<Shown>("Bwf.Change.Shown")({
  text: Schema.String,
  /** A picture or a film. */
  media: optional(Schema.String),
  /** Why there is no picture, when there should be one. */
  missing: optional(Schema.String),
}) {}

/** A step of a change that the changelog shows large. */
export class SpotlightStep extends Schema.Class<SpotlightStep>("Bwf.Change.SpotlightStep")({
  title: Schema.String,
  text: Schema.String,
  /** A picture, or a `.film` that the app plays in a loop. */
  media: Schema.String,
}) {}

/** What the author wrote for the changelog when they landed it. */
export class Entry extends Schema.Class<Entry>("Bwf.Change.Entry")({
  /** What is different now, in words for people who use the app. */
  title: Schema.String,
  /** `nobody`: it can't be noticed. */
  audience: Schema.Literals(["people", "docs", "nobody"]),
  unnoticed: optional(Schema.String),
  /** The words of whoever asked, or what went wrong. */
  why: Schema.Struct({ words: Schema.String, who: Schema.String, link: optional(Schema.String) }),
  /** Absent when it is new. */
  before: optional(Shown),
  now: Schema.Array(Shown),
  /** Each thing that was done with it, and the film, picture or log of that. */
  tried: Schema.Array(Schema.Struct({ text: Schema.String, evidence: Schema.String })),
  /** What is worth showing large, step by step. */
  spotlight: optional(Schema.Array(SpotlightStep)),
  /** An earlier change that this one belongs to. This entry tells about both. */
  partOf: optional(ID),
}) {}

const summary = {
  id: ID,
  repo: GitHub.RepositoryName,
  title: Schema.String,
  status: Status,
  author: Schema.String,
  branch: optional(Schema.String),
  /** When it was merged, or last changed while it is open. In milliseconds since 1970. */
  updatedAt: Schema.Number,
  added: NonNegativeInt,
  removed: NonNegativeInt,
  files: NonNegativeInt,
  /** What Braid ran once it was on the main branch. */
  run: optional(Run.ID),
  /** The change that took it back out of the main branch. */
  undoneBy: optional(ID),
  /** The first picture that shows that it works. */
  picture: optional(Proof),
  /** Absent for what landed without one. */
  entry: optional(Entry),
}

export class Summary extends Schema.Class<Summary>("Bwf.Change.Summary")(summary) {}

export class Commit extends Schema.Class<Commit>("Bwf.Change.Commit")({
  sha: Schema.String,
  title: Schema.String,
  createdAt: Schema.Number,
}) {}

export class Check extends Schema.Class<Check>("Bwf.Change.Check")({
  name: Schema.String,
  command: Schema.String,
  passed: Schema.Boolean,
  durationMs: Schema.Number,
  /** The end of what it printed. */
  log: Schema.String,
}) {}

export class File extends Schema.Class<File>("Bwf.Change.File")({
  path: Schema.String,
  added: NonNegativeInt,
  removed: NonNegativeInt,
  /** It didn't exist before this change. */
  created: Schema.Boolean,
  /** Its hunks as Git writes them. Absent when they are too long to show, or it isn't text. */
  patch: optional(Schema.String),
}) {}

/** A part of the guide, which is the order to read a change in. */
export class Chapter extends Schema.Class<Chapter>("Bwf.Change.Chapter")({
  title: Schema.String,
  /** Markdown, where `[[words|path]]` leads to a file. */
  text: Schema.String,
  files: Schema.Array(Schema.String),
}) {}

/** What someone wrote about a change. */
export class Comment extends Schema.Class<Comment>("Bwf.Change.Comment")({
  author: Schema.String,
  text: Schema.String,
  createdAt: Schema.Number,
}) {}

/** What was said about one line, or about the whole change when it has no path. */
export class Discussion extends Schema.Class<Discussion>("Bwf.Change.Discussion")({
  id: Schema.String,
  path: optional(Schema.String),
  /** In the new file. 0 is the file itself. */
  line: Schema.Number,
  /** The problem that it is about, when a review found one. */
  problem: optional(
    Schema.Struct({
      title: Schema.String,
      /** From P0, the worst, to P3. */
      priority: Schema.String,
      resolved: Schema.Boolean,
    }),
  ),
  /** Oldest first. */
  comments: Schema.Array(Comment),
}) {}

/** Something with a name that the change touched, such as a function. */
export class Part extends Schema.Class<Part>("Bwf.Change.Part")({
  change: Schema.Literals(["added", "changed", "renamed", "moved", "removed"]),
  /** What it is, in a word to show, such as "function". */
  kind: Schema.String,
  /** With what it belongs to in front, such as "App.open". */
  name: Schema.String,
  previousName: optional(Schema.String),
  path: Schema.String,
  previousPath: optional(Schema.String),
  /** In the new file, or in the old one when it was removed. */
  line: NonNegativeInt,
  endLine: NonNegativeInt,
}) {}

/** A check on the author's machine, before it landed. */
export class AuthorCheck extends Schema.Class<AuthorCheck>("Bwf.Change.AuthorCheck")({
  name: Schema.String,
  command: Schema.String,
  passed: Schema.Boolean,
  durationMs: optional(Schema.Number),
}) {}

/** What the main branch and the change both edited, and who put that together. */
export class Merged extends Schema.Class<Merged>("Bwf.Change.Merged")({
  path: Schema.String,
  /** Empty when it was the whole file, function by function. */
  name: Schema.String,
  by: Schema.Literals(["function", "agent"]),
}) {}

/** What the author said when they landed it. */
export class Landing extends Schema.Class<Landing>("Bwf.Change.Landing")({
  reason: Schema.String,
  agent: Schema.String,
  landedAt: Schema.Number,
  checks: Schema.Array(AuthorCheck),
  merged: Schema.Array(Merged),
}) {}

export class Message extends Schema.Class<Message>("Bwf.Change.Message")({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  at: Schema.String,
}) {}

/** The conversation that a change came from. Only there when the author sent it along. */
export class Chat extends Schema.Class<Chat>("Bwf.Change.Chat")({
  agent: Schema.String,
  messages: Schema.Array(Message),
  /** Which message wrote which part. */
  wrote: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String, message: Schema.String })),
}) {}

/** Why it failed on the main branch. `undoneBy` says if it was taken back out. */
export class Failure extends Schema.Class<Failure>("Bwf.Change.Failure")({
  check: optional(Schema.String),
  /** The lines that say what is wrong. */
  error: Schema.String,
  issue: optional(Schema.Struct({ key: Schema.String, url: Schema.String })),
}) {}

/**
 * How the main branch of a repository is doing.
 * `checking`: what broke it was taken out, and nothing has confirmed yet that it works again.
 */
export class Main extends Schema.Class<Main>("Bwf.Change.Main")({
  repo: GitHub.RepositoryName,
  status: Schema.Literals(["healthy", "broken", "checking", "unknown"]),
  /** When it got this way. */
  since: optional(Schema.Number),
  /** The change that broke it. */
  brokenBy: optional(ID),
  /** The newest commit that passed. */
  lastGood: optional(Schema.String),
}) {}

export class Detail extends Schema.Class<Detail>("Bwf.Change.Detail")({
  ...summary,
  sha: Schema.String,
  /** What was written under the title, in Markdown. */
  description: Schema.String,
  commits: Schema.Array(Commit),
  checks: Schema.Array(Check),
  patches: Schema.Array(File),
  /** In the order to read it. Empty when nobody wrote one. */
  guide: Schema.Array(Chapter),
  discussions: Schema.Array(Discussion),
  proof: Schema.Array(Proof),
  /** What the author and an agent said to each other before the change, as plain text. Empty when nobody kept it. */
  conversation: Schema.String,
  /** The page where the author and an agent made it. */
  session: optional(Schema.String),
  /** In the order of the files. Absent when nobody looked, and empty when no code with a name changed. */
  parts: optional(Schema.Array(Part)),
  landing: optional(Landing),
  chat: optional(Chat),
  failure: optional(Failure),
}) {}

export class List extends Schema.Class<List>("Bwf.Change.List")({
  /** The space is linked to GitHub at all. */
  connected: Schema.Boolean,
  /** The repositories whose changes this space can see. Without any, `changes` is empty too. */
  repos: Schema.Array(GitHub.RepositoryName),
  /** Newest first, up to a hundred of each repository. */
  changes: Schema.Array(Summary),
  /** One for each of `repos`. */
  main: optional(Schema.Array(Main)),
}) {}
