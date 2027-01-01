import { describe, expect, test } from "bun:test"
import { ENTRY_TEMPLATE, entryLines, hasEntry, linkProblem, readEntry, withoutEntry } from "../src/changes/entry.js"

const PIC = "https://proof.buildwithfriends.dev/a"
const GOOD = `feat(desktop): show which models work

Some words about the code.

Title: You can see which models work
For: people
Why: “It’s not clear what’s working” | Zack
Before: A list without any state | ${PIC}/before.png
Now: Settings says whether a model is ready | ${PIC}/now.png
Now: A chat names the sign-in that failed,
  and lets you fix it | ${PIC}/film.mp4
Tried: Broke a sign-in, then fixed it from the chat | ${PIC}/film.mp4

Co-Authored-By: Somebody <a@example.com>`

const problems = (message: string) => {
  const read = readEntry(message, linkProblem)
  return read.ok ? [] : read.problems
}

describe("changelog entry", () => {
  test("reads a good one, and writes it back as the same entry", () => {
    const read = readEntry(GOOD, linkProblem)
    if (!read.ok) throw new Error(read.problems.join("\n"))
    expect(read.entry.now[1]).toEqual({
      text: "A chat names the sign-in that failed, and lets you fix it",
      media: `${PIC}/film.mp4`,
      missing: undefined,
    })
    expect(readEntry(entryLines(read.entry), linkProblem)).toEqual(read)
    expect(withoutEntry(GOOD)).toContain("Some words about the code.")
    expect(withoutEntry(GOOD)).toContain("Co-Authored-By")
    expect(withoutEntry(GOOD)).not.toContain("Broke a sign-in")
  })

  test("the unfilled template is refused line by line", () => {
    const found = problems(ENTRY_TEMPLATE)
    for (const key of ["Title", "For", "Why", "Before", "Now", "Tried"]) {
      expect(found.some((problem) => problem.startsWith(`${key}: still has`))).toBe(true)
    }
  })

  test("a message without an entry says everything that is missing", () => {
    expect(hasEntry("fix(api): x")).toBe(false)
    expect(problems("fix(api): x")).toHaveLength(4)
  })

  test("names what is wrong", () => {
    const wrong = (from: string, to: string) => problems(GOOD.replace(from, to))
    expect(wrong("Title: You", "Title: feat(desktop): You")[0]).toContain("commit subject")
    expect(wrong("For: people", "For: nobody")[0]).toContain("needs a reason")
    expect(wrong("For: people", "For: users")[0]).toContain("Write people, docs or nobody")
    expect(wrong(" | Zack", "")[0]).toContain("who asked")
    expect(wrong("” | Zack", "” | “And fast” | Zack")[0]).toContain("all their words before")
    expect(wrong("/before.png", "/now.png")[0]).toContain("same picture")
    expect(wrong("/now.png", "/run.log")[0]).toContain("isn't a picture")
    expect(wrong(`${PIC}/now.png`, "shots/now.png")[0]).toContain("isn't uploaded")
    expect(wrong(` | ${PIC}/now.png`, "")[0]).toContain("needs a picture")
    expect(wrong("Broke a sign-in, then fixed it from the chat", "All tests pass")[0]).toContain("only about checks")
  })

  test("a Spotlight is optional, and each step needs its three parts", () => {
    const steps = (...lines: ReadonlyArray<string>) =>
      GOOD.replace("\n\nCo-Authored", `\n${lines.join("\n")}\n\nCo-Authored`)
    const good = steps(`Spotlight: See what works | Press Models. | ${PIC}/see.film`)
    const read = readEntry(good, linkProblem)
    if (!read.ok) throw new Error(read.problems.join("\n"))
    expect(read.entry.spotlight).toEqual([{ title: "See what works", text: "Press Models.", media: `${PIC}/see.film` }])
    expect(readEntry(entryLines(read.entry), linkProblem)).toEqual(read)
    expect(problems(steps(`Spotlight: See what works | ${PIC}/see.film`))[0]).toContain("three parts")
    expect(problems(steps(`Spotlight: See | Press it. | ${PIC}/see.mp4`))[0]).toContain("isn't a .film")
    expect(problems(steps("Spotlight: See | Press it. | tmp/see.film"))[0]).toContain("isn't uploaded")
    const six = Array.from({ length: 6 }, (_, i) => `Spotlight: See ${i} | Press it. | ${PIC}/${i}.film`)
    expect(problems(steps(...six))[0]).toContain("Keep 5")
  })

  test("no evidence, no landing", () => {
    const tried = (line: string) => problems(GOOD.replace(/^Tried: .*$/mu, line))
    const did = "Tried: Broke a sign-in, then fixed it"
    expect(tried(did)[0]).toContain("needs evidence")
    expect(tried(`${did} | no picture: it was late`)[0]).toContain("needs evidence")
    expect(tried(`${did} | it worked`)[0]).toContain("isn't a film, a picture or a log")
    expect(tried(`${did} | /tmp/film.mp4`)[0]).toContain("isn't uploaded")
    expect(tried(`${did} | https://example.com/film.mp4`)[0]).toContain("isn't uploaded")
    expect(tried(`${did} | ${PIC}/before.png`)[0]).toContain("the old version")
    expect(tried(`${did} | ${PIC}/a.log\nTried: Asked a bot | ${PIC}/a.log`)[0]).toContain("same evidence")
    expect(tried(`${did} | ${PIC}/a.log\nTried: Asked a bot | ${PIC}/b.png`)).toEqual([])
  })

  test("a picture that can't be taken needs a reason, and one picture of the new version stays required", () => {
    const old = GOOD.replace(/^Before: .*$/mu, "Before: A plain list | no picture: the old version doesn't run here")
    const read = readEntry(old, linkProblem)
    if (!read.ok) throw new Error(read.problems.join("\n"))
    expect(read.entry.before).toEqual({
      text: "A plain list",
      media: undefined,
      missing: "the old version doesn't run here",
    })
    expect(entryLines(read.entry)).toContain("Before: A plain list | no picture: the old version doesn't run here")
    expect(problems(old.replace(/no picture: .*/u, "no picture"))[0]).toContain("doesn't say why")
    expect(problems(GOOD.replace(/\| https:\S+(?:now\.png|film\.mp4)/gu, "| no picture: forgot"))[0]).toContain(
      "at least one",
    )
  })

  test("something new has no before, docs need no picture, and nobody needs neither", () => {
    expect(problems(GOOD.replace(/^Before: .*$/mu, "Before: new"))).toEqual([])
    const why = `Why: It was slow | Claude\nTried: Opened it twice, and it took 1 s | ${PIC}/run.log`
    expect(problems(`Title: A\nFor: docs\n${why}\nBefore: Nothing said it\nNow: “Say it”`)).toEqual([])
    expect(problems(`Title: A\nFor: nobody | only the build uses it\n${why}`)).toEqual([])
  })
})
