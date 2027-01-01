#!/usr/bin/env bun
// The changelog entry in HEAD's message, for `bwf land`. The rules are in packages/core/src/changes/entry.ts.
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import {
  ENTRY_RULES,
  ENTRY_TEMPLATE,
  type Entry,
  entryLines,
  linkProblem,
  readEntry,
  type Shown,
  withoutEntry,
} from "../packages/core/src/changes/entry.js"

const USAGE = `Usage: bun script/change-entry.ts <template | check | attach>

  template   Print the commit message to fill in, and its rules
  check      Read the entry in HEAD's message and print its lines, or everything that is wrong with it (exit 2)
  attach     Upload its pictures, films and logs, and put their links in HEAD's message`

const isLink = (media: string) => /^https?:\/\//u.test(media)
const pathOf = (media: string) => resolve(media.replace(/^~(?=\/)/u, homedir()))

const mode = process.argv[2]
if (mode === "template") {
  console.log(ENTRY_TEMPLATE)
  console.error(ENTRY_RULES)
} else if (mode === "check") {
  console.log(entryLines(read()))
} else if (mode === "attach") {
  await attach(read())
} else {
  console.error(USAGE)
  process.exit(2)
}

function read(): Entry {
  const found = readEntry(git("log", "-1", "--pretty=%B"), (media) => {
    if (isLink(media)) return linkProblem(media)
    const file = statSync(pathOf(media), { throwIfNoEntry: false })
    if (!file?.isFile()) return "doesn't exist"
    return file.size > 0 ? undefined : "is empty"
  })
  if (found.ok) return found.entry
  console.log(found.problems.join("\n"))
  process.exit(2)
}

async function attach(entry: Entry) {
  // A film can show what is different and be the evidence as well. It is uploaded once.
  const uploads = new Map<string, Promise<string>>()
  const upload = (file: string, label: string) => {
    const known = uploads.get(file)
    if (known) return known
    const link = isLink(file) ? Promise.resolve(file) : send(file, label)
    uploads.set(file, link)
    return link
  }
  const shown = async (item: Shown) => (item.media ? { ...item, media: await upload(item.media, item.text) } : item)
  const [before, now, tried, spotlight] = await Promise.all([
    entry.before && shown(entry.before),
    Promise.all(entry.now.map(shown)),
    Promise.all(entry.tried.map(async (item) => ({ ...item, evidence: await upload(item.evidence, item.text) }))),
    Promise.all(entry.spotlight.map(async (step) => ({ ...step, media: await upload(step.media, step.title) }))),
  ])
  const lines = entryLines({ ...entry, before, now, tried, spotlight })

  const message = git("log", "-1", "--pretty=%B")
  const [subject = "", ...rest] = withoutEntry(message).split("\n")
  // Trailers such as Co-Authored-By only count in the last block of a message.
  const next = [subject, rest.join("\n").trim(), lines]
  const blocks = (next[1] ?? "").split(/\n{2,}/u)
  const trailers = /^(?:[A-Za-z-]+: .+(?:\n|$))+$/u.test(blocks.at(-1) ?? "") ? blocks.pop() : undefined
  next[1] = blocks.join("\n\n")
  const written = [...next, trailers].filter(Boolean).join("\n\n")
  if (written.trim() === message.trim()) return
  git("commit", "--amend", "--only", "--quiet", "-m", written)
}

async function send(file: string, label: string): Promise<string> {
  const run = Bun.spawn(["bun", "script/proof.ts", "--label", label, "--json", "--", pathOf(file)], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const said = await new Response(run.stdout).text()
  if ((await run.exited) !== 0) fail(`couldn't upload ${file}`)
  const parsed: unknown = JSON.parse(said)
  const items =
    typeof parsed === "object" && parsed !== null && "items" in parsed && Array.isArray(parsed.items)
      ? parsed.items
      : []
  const first: unknown = items[0]
  const url = typeof first === "object" && first !== null && "url" in first ? first.url : undefined
  return typeof url === "string" ? url : fail(`no link came back for ${file}`)
}

function git(...args: ReadonlyArray<string>) {
  const run = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
  if (run.exitCode !== 0) fail(run.stderr.toString().trim())
  return run.stdout.toString()
}

function fail(reason: string): never {
  console.error(reason)
  process.exit(1)
}
