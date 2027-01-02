// The changelog entry that every landing carries: a few `Key: value` lines in the commit's message.
// `bwf land` and the gate both read it with this file, so they can't disagree about what is missing.

/** A picture or film is a file on this machine until `bwf land` uploads it, and a link after that. */
export type Shown = {
  readonly text: string
  readonly media: string | undefined
  /** Why there is no picture, when there should be one. */
  readonly missing: string | undefined
}

/** One step of the changelog's Spotlight, which shows the best changes large. */
export type SpotlightStep = { readonly title: string; readonly text: string; readonly media: string }

export type Entry = {
  /** What is different now, in words for people who use the app. */
  readonly title: string
  /** `nobody` is work that can't be noticed. It goes under the hood of the changelog. */
  readonly audience: "people" | "docs" | "nobody"
  readonly unnoticed: string | undefined
  /** What triggered it: the words of whoever asked, or what went wrong. */
  readonly why: { readonly words: string; readonly who: string; readonly link: string | undefined }
  /** None when it's new, or when nobody notices it. */
  readonly before: Shown | undefined
  readonly now: ReadonlyArray<Shown>
  /** Each thing that was done with it, and the film, picture or log of doing it. */
  readonly tried: ReadonlyArray<{ readonly text: string; readonly evidence: string }>
  /** What is worth showing large, step by step. Mostly empty. */
  readonly spotlight: ReadonlyArray<SpotlightStep>
  /** An earlier commit of the same change, so that both are one entry. */
  readonly partOf: string | undefined
}

export type EntryRead =
  | { readonly ok: true; readonly entry: Entry }
  | { readonly ok: false; readonly problems: ReadonlyArray<string> }

export const ENTRY_TEMPLATE = `<type(scope): what changed in the code>

Title: <what is different now, for people who use the app>
For: <people, docs, or nobody>
Why: <their exact words, or what went wrong> | <who asked or found it>
Before: <what it was like> | <picture>
Now: <one thing that is different> | <picture or film>
Tried: <what you did in the app, and what you saw> | <film, picture or log of it>
`

export const ENTRY_RULES = `Title   One sentence, without feat: or code words.
For     people: somebody notices it in the app. docs: the text itself changed.
        nobody | <why nobody notices>: then Before and Now can go.
Why     All that they asked for. If nobody wrote it down, say what they wanted, without quotes.
        Add a link to the message at the end if there is one: <words> | <who> | <link>
Before  A picture of the old version. Forgot it? Every release is tagged, so run the one before.
        If that can't be done: <what it was like> | no picture: <why>
        Write "Before: new" only if there was nothing like it. A new part of an old page isn't new.
Now     One line for each thing that is different, each with the picture that shows it.
        One of them needs a picture. What can't be shown: <text> | no picture: <why>
Tried   Using it, not tests or lint, and the film, picture or log (.log, .txt) that shows exactly that.
        One line for each thing you tried, each with its own file. It can be a file from a Now line.
        No evidence, no landing. Look at the file first: it has to show this version, without any error.
Spotlight  Optional, one line for each step, at most 5: <what they can do> | <what to press, and what happens> | <.film or picture>
        For a change that people should see. The changelog shows it large. How to cut a .film: .agents/skills/spotlight
Part-of <commit>  Optional: an earlier commit of the same change. Both become one entry.
Files are uploaded when it lands. For docs, Before and Now are the old and the new text, without a picture.
Long lines can go on in the next line, after two spaces.`

const KEYS = ["Title", "For", "Why", "Before", "Now", "Tried", "Spotlight", "Part-of"] as const
type Key = (typeof KEYS)[number]
const LINE = new RegExp(`^(${KEYS.join("|")}):(?:\\s+(.*))?$`, "u")
const PLACEHOLDER = /<[a-z][^<>]*>/u
const PREFIX = /^(?:feat|fix|docs|chore|refactor|test|revert)(?:\([^)]*\))?:/iu
const NO_PICTURE = /^no picture(?::\s*(.*))?$/iu
const MEDIA = /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)$/iu
const STEP = /\.(?:film|png|jpe?g|webp)$/iu
const STEPS_MOST = 5
const LOG = /\.(?:log|txt)$/iu
const ONLY_CHECKS =
  /^(?:(?:i|we)\s+)?(?:ran\s+)?(?:(?:the|all|unit)\s+)*(?:tests?|lint(?:ing)?|type ?checks?|types|checks|build|ci)\b[^.]*\b(?:pass(?:es|ed)?|ok|green|clean|succeed(?:s|ed)?)\b[^.]*\.?$/iu

const parts = (value: string) => value.split("|").map((part) => part.trim())

/** The lines of an entry, each on one line, and the rest of the message. */
function split(message: string) {
  const lines: Array<{ readonly key: Key; value: string }> = []
  const rest: Array<string> = []
  let open = false
  for (const line of message.split("\n")) {
    const [, rawKey, value = ""] = LINE.exec(line) ?? []
    const key = KEYS.find((candidate) => candidate === rawKey)
    const last = lines.at(-1)
    if (key) {
      lines.push({ key, value: value.trim() })
      open = true
    } else if (open && last && /^\s+\S/u.test(line)) {
      last.value = `${last.value} ${line.trim()}`.trim()
    } else {
      rest.push(line)
      open = false
    }
  }
  return { lines, rest: rest.join("\n").trim() }
}

/** Whether somebody wrote an entry, right or wrong. Older commits have none. */
export function hasEntry(message: string) {
  const keys = new Set(split(message).lines.map((line) => line.key))
  return keys.has("Title") && keys.has("For")
}

/** What an entry says about its change, also when something else in it is wrong. Empty where it says nothing. */
export function briefOf(message: string) {
  const { lines } = split(message)
  const value = (key: Key) => lines.find((line) => line.key === key)?.value ?? ""
  const [words = "", who = ""] = parts(value("Why"))
  return { title: value("Title"), words, who }
}

export const withoutEntry = (message: string) => split(message).rest

/**
 * Reads the entry in a commit's message, or says everything that is wrong with it at once.
 * `mediaProblem` answers what is wrong with a picture's file or link, if anything.
 */
export function readEntry(message: string, mediaProblem: (media: string) => string | undefined): EntryRead {
  const { lines } = split(message)
  const problems: Array<string> = []
  const all = (key: Key) => lines.filter((line) => line.key === key).map((line) => line.value)
  const one = (key: Key, missing: string) => {
    const found = all(key)
    if (found.length > 1) problems.push(`${key}: is there ${found.length} times. Keep one.`)
    if (!found[0]) problems.push(`${key}: is missing. ${missing}`)
    return found[0] ?? ""
  }
  for (const line of lines) {
    const left = PLACEHOLDER.exec(line.value)?.[0]
    if (left) problems.push(`${line.key}: still has ${left} from the template.`)
  }

  const title = one("Title", "Say what is different now, for people who use the app.")
  if (PREFIX.test(title)) problems.push("Title: is a commit subject. Say what is different for people instead.")
  if (title.length > 100) problems.push(`Title: has ${title.length} characters. Keep it under 100.`)

  const [audience = "", unnoticed] = parts(one("For", "Write people, docs or nobody."))
  if (
    audience &&
    !PLACEHOLDER.test(audience) &&
    audience !== "people" &&
    audience !== "docs" &&
    audience !== "nobody"
  ) {
    problems.push(`For: is "${audience}". Write people, docs or nobody.`)
  }
  if (audience === "nobody" && !unnoticed) problems.push("For: nobody needs a reason: nobody | <why nobody notices>")

  const why = one("Why", "Quote whoever asked, or say what went wrong.")
  const [words = "", who = "", link] = parts(why)
  if (why && !who) problems.push("Why: doesn't say who asked or found it: <words> | <who>")
  if (link && !link.startsWith("https://")) {
    problems.push(`Why: put all their words before the first "|", then who: <words> | ${link}. A link isn't needed.`)
  }

  const tried = all("Tried").map((value) => {
    const [text = "", evidence = "", ...more] = parts(value)
    if (more.length > 0) problems.push(`Tried: has more than one "|" in "${text}".`)
    if (!text) problems.push("Tried: doesn't say what you did, and what you saw.")
    if (ONLY_CHECKS.test(text)) problems.push("Tried: is only about checks. Say how you used it, and what you saw.")
    if (!evidence || NO_PICTURE.test(evidence)) {
      problems.push(`Tried: "${text}" needs evidence: <what you did, and what you saw> | <film, picture or log of it>`)
    } else if (!PLACEHOLDER.test(evidence)) {
      const file = evidence.replace(/[?#].*$/u, "")
      const wrong =
        MEDIA.test(file) || LOG.test(file) ? mediaProblem(evidence) : "isn't a film, a picture or a log (.log or .txt)"
      if (wrong) problems.push(`Tried: ${evidence} ${wrong}.`)
    }
    return { text, evidence }
  })
  if (tried.length === 0) problems.push("Tried: is missing. Say what you did in the app and what you saw, and show it.")
  if (new Set(tried.map((item) => item.evidence)).size < tried.length) {
    problems.push("Tried: two lines have the same evidence. Each needs its own, or make them one line.")
  }

  const shown = (key: "Before" | "Now", value: string): Shown => {
    const [text = "", media, ...more] = parts(value)
    if (more.length > 0) problems.push(`${key}: has more than one "|" in "${text}".`)
    if (!text) problems.push(`${key}: doesn't say what the picture shows.`)
    const none = NO_PICTURE.exec(media ?? "")
    if (none) {
      if (!none[1]) problems.push(`${key}: "${text}" doesn't say why there is no picture: no picture: <why>`)
      return { text, media: undefined, missing: none[1] }
    }
    if (!media && audience === "people") {
      problems.push(`${key}: "${text}" needs a picture: <text> | <picture>, or <text> | no picture: <why>`)
    }
    if (media && !PLACEHOLDER.test(media)) {
      const wrong = MEDIA.test(media.replace(/[?#].*$/u, ""))
        ? mediaProblem(media)
        : "isn't a picture or a film (png, jpg, webp, gif, mp4, webm or mov)"
      if (wrong) problems.push(`${key}: ${media} ${wrong}.`)
    }
    return { text, media: media || undefined, missing: undefined }
  }

  const noticed = audience === "people" || audience === "docs"
  const olds = all("Before")
  if (olds.length > 1) problems.push(`Before: is there ${olds.length} times. Keep one.`)
  if (noticed && !olds[0]) problems.push(`Before: is missing. Show the old version, or write "Before: new".`)
  const before = olds[0] && olds[0].toLowerCase() !== "new" ? shown("Before", olds[0]) : undefined
  const now = all("Now").map((value) => shown("Now", value))
  if (noticed && now.length === 0) problems.push("Now: is missing. Write one line for each thing that is different.")
  if (audience === "people" && now.length > 0 && now.every((item) => item.missing)) {
    problems.push("Now: none of the lines has a picture. Show at least one of them.")
  }
  if (before?.media && now.some((item) => item.media === before.media)) {
    problems.push("Before and Now: show the same picture.")
  }
  if (before?.media && tried.some((item) => item.evidence === before.media)) {
    problems.push("Tried: has the picture of the old version as its evidence.")
  }
  if (new Set(now.map((item) => item.text)).size < now.length) problems.push("Now: two lines say the same.")

  const spotlight = all("Spotlight").map((value) => {
    const [title = "", text = "", media = "", ...more] = parts(value)
    if (!title || !text || !media || more.length > 0) {
      problems.push(`Spotlight: "${title}" needs three parts: <what they can do> | <what happens> | <.film or picture>`)
    } else if (!PLACEHOLDER.test(media)) {
      const wrong = STEP.test(media.replace(/[?#].*$/u, "")) ? mediaProblem(media) : "isn't a .film or a picture"
      if (wrong) problems.push(`Spotlight: ${media} ${wrong}.`)
    }
    if (title.length > 40) problems.push(`Spotlight: "${title}" has ${title.length} characters. Keep it under 40.`)
    if (text.length > 120) problems.push(`Spotlight: "${title}" says ${text.length} characters. Keep it under 120.`)
    return { title, text, media }
  })
  if (spotlight.length > STEPS_MOST) problems.push(`Spotlight: has ${spotlight.length} steps. Keep ${STEPS_MOST}.`)
  if (spotlight.length > 0 && audience !== "people") problems.push("Spotlight: is only for what people notice.")

  const partOf = all("Part-of")[0]
  if (partOf && !/^[0-9a-f]{7,40}$/u.test(partOf)) problems.push(`Part-of: "${partOf}" isn't a commit.`)

  if (problems.length > 0) {
    // In the order of the template, so that they can be fixed from top to bottom.
    const place = (problem: string) => KEYS.findIndex((key) => problem.startsWith(key))
    return { ok: false, problems: problems.toSorted((a, b) => place(a) - place(b)) }
  }
  const validAudience: Entry["audience"] = audience === "docs" ? "docs" : audience === "nobody" ? "nobody" : "people"
  return {
    ok: true,
    entry: {
      title,
      audience: validAudience,
      unnoticed,
      why: { words, who, link },
      before,
      now,
      tried,
      spotlight,
      partOf,
    },
  }
}

/** The entry as its lines, one line each. */
export function entryLines(entry: Entry): string {
  const join = (...values: ReadonlyArray<string | undefined>) => values.filter(Boolean).join(" | ")
  const noticed = entry.audience !== "nobody"
  const show = ({ text, media, missing }: Shown) => join(text, media ?? (missing && `no picture: ${missing}`))
  return [
    `Title: ${entry.title}`,
    `For: ${join(entry.audience, entry.unnoticed)}`,
    `Why: ${join(entry.why.words, entry.why.who, entry.why.link)}`,
    ...(entry.before ? [`Before: ${show(entry.before)}`] : noticed ? ["Before: new"] : []),
    ...entry.now.map((item) => `Now: ${show(item)}`),
    ...entry.tried.map((item) => `Tried: ${join(item.text, item.evidence)}`),
    ...entry.spotlight.map((step) => `Spotlight: ${join(step.title, step.text, step.media)}`),
    ...(entry.partOf ? [`Part-of: ${entry.partOf}`] : []),
  ].join("\n")
}

/** Every picture, film and log that an entry shows. */
export const entryFiles = (entry: Entry): ReadonlyArray<string> =>
  [
    entry.before?.media,
    ...entry.now.map((item) => item.media),
    ...entry.tried.map((item) => item.evidence),
    ...entry.spotlight.map((step) => step.media),
  ].filter((file) => file !== undefined)

/** Where `bwf land` puts them. Braid can only tell that a file exists if it's there. */
const UPLOADS = "https://proof.buildwithfriends.dev/"

/** What is wrong with a landed entry's picture, film or log. */
export const linkProblem = (media: string) => (media.startsWith(UPLOADS) ? undefined : `isn't uploaded to ${UPLOADS}`)
