export * as Run from "./run.js"

import { Schema } from "effect"
import { GitHub } from "./github.js"
import { NonNegativeInt, optional } from "./schema.js"

/** Braid's ID of one time that it ran workflows. */
export const ID = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand("Bwf.Run.ID"),
  Schema.annotate({ identifier: "Bwf.Run.ID" }),
)
export type ID = typeof ID.Type

/** `dry_run`: it only said what it would do. `stopped`: it ended without a result. */
export const Status = Schema.Literals(["running", "success", "failure", "skipped", "dry_run", "stopped"]).annotate({
  identifier: "Bwf.Run.Status",
})
export type Status = typeof Status.Type

/** Absent until it is over. */
const durationMs = optional(Schema.Number)

const workflow = {
  /** The name of its file, such as "check.yml". */
  file: Schema.String,
  name: Schema.String,
  status: Status,
  /** Why it was started or skipped. */
  reason: Schema.String,
  /** The changed files that made it run. */
  matched: Schema.Array(Schema.String),
  durationMs,
}

export class Workflow extends Schema.Class<Workflow>("Bwf.Run.Workflow")(workflow) {}

const summary = {
  id: ID,
  repo: GitHub.RepositoryName,
  /** The part of the repository that landed. */
  domain: Schema.String,
  /** The commits that it is about: after `from`, up to and with `to`. */
  from: Schema.String,
  to: Schema.String,
  /** Of the newest commit. Empty when Braid doesn't know it. */
  title: Schema.String,
  /** In milliseconds since 1970. */
  startedAt: Schema.Number,
  /** Absent until it is over. */
  finishedAt: optional(Schema.Number),
  dryRun: Schema.Boolean,
}

export class Summary extends Schema.Class<Summary>("Bwf.Run.Summary")({
  ...summary,
  workflows: Schema.Array(Workflow),
}) {}

/** Only one run at a time can have a lock, such as the one for a deploy. */
export class Lock extends Schema.Class<Lock>("Bwf.Run.Lock")({
  name: Schema.String,
  run: ID,
  workflow: Schema.String,
  since: Schema.Number,
  /** The process that took it is still there. */
  alive: Schema.Boolean,
}) {}

export class List extends Schema.Class<List>("Bwf.Run.List")({
  /** Newest first. */
  runs: Schema.Array(Summary),
  locks: Schema.Array(Lock),
}) {}

export class Step extends Schema.Class<Step>("Bwf.Run.Step")({ name: Schema.String, status: Status, durationMs }) {}

/** While its workflow runs, only the jobs and steps that began are known. */
export class Job extends Schema.Class<Job>("Bwf.Run.Job")({
  name: Schema.String,
  status: Status,
  durationMs,
  steps: Schema.Array(Step),
}) {}

export class Annotation extends Schema.Class<Annotation>("Bwf.Run.Annotation")({
  level: Schema.Literals(["error", "warning", "notice"]),
  message: Schema.String,
  /** The file of the workflow that said it. */
  workflow: Schema.String,
  job: Schema.String,
  step: Schema.String,
}) {}

export class WorkflowDetail extends Schema.Class<WorkflowDetail>("Bwf.Run.WorkflowDetail")({
  ...workflow,
  jobs: Schema.Array(Job),
}) {}

export class Detail extends Schema.Class<Detail>("Bwf.Run.Detail")({
  ...summary,
  /** The files that decided which workflows start. */
  changedPaths: Schema.Array(Schema.String),
  workflows: Schema.Array(WorkflowDetail),
  annotations: Schema.Array(Annotation),
}) {}

/** A part of what a workflow printed. Braid takes the secrets out. */
export class Log extends Schema.Class<Log>("Bwf.Run.Log")({
  /** A line with `::group::` and a name begins a group of lines, and `::endgroup::` ends it. */
  text: Schema.String,
  /** The offset in bytes to ask for what comes after this. */
  next: NonNegativeInt,
  /** Nothing comes after it any more. */
  done: Schema.Boolean,
}) {}
