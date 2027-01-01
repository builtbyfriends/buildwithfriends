export * as ProjectIcon from "./icon.js"

/** Icons of the design system that stand for a subject. Signs of the app itself, such as the bell, are left out. */
export const SUBJECTS = [
  "bolt",
  "briefcase",
  "calendar",
  "chart",
  "chip",
  "cloud",
  "coffee",
  "compass",
  "crown",
  "cube",
  "database",
  "flag",
  "flame",
  "flask",
  "gamepad",
  "gift",
  "globe",
  "heart",
  "home",
  "key",
  "leaf",
  "light-bulb",
  "megaphone",
  "moon",
  "music",
  "paint",
  "rocket",
  "server",
  "shield",
  "star",
  "sun",
  "target",
  "terminal",
  "trophy",
  "wrench",
]

/** A random icon that no other project has, as long as there is one. */
export function random(taken: ReadonlyArray<string | undefined>): string {
  const free = SUBJECTS.filter((icon) => !taken.includes(icon))
  const from = free.length > 0 ? free : SUBJECTS
  return from[Math.floor(Math.random() * from.length)]
}
