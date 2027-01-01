import { expect, test } from "bun:test"
import { ProjectIcon } from "../src/project/icon.js"
import icons from "../../seven/tools/icons.json" with { type: "json" }

test("project icons exist in the design system", () => {
  for (const icon of ProjectIcon.SUBJECTS) expect(icons).toHaveProperty(icon)
})

test("random icons differ until all are taken", () => {
  const taken: Array<string> = []
  for (const _ of ProjectIcon.SUBJECTS) taken.push(ProjectIcon.random(taken))
  expect(new Set(taken).size).toBe(ProjectIcon.SUBJECTS.length)
  expect(ProjectIcon.SUBJECTS).toContain(ProjectIcon.random(taken))
})
