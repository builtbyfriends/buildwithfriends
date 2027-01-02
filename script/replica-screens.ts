/** The screens that `record-replica.ts` records, and where a press on each of them leads. */
export type Screen = {
  id: string
  /** `click <what it says>`, `row <what it says>` when there are buttons at its start, `if <what it says>` when it may not be there, `key <name>`, `sidebar <points to scroll>` or `wait <seconds>`, from any other screen. */
  steps: string[]
  /** What leads to another screen, by its name or `<name> (<which one>)`, or with a + to one that lies over this one. On this one only. What every screen shares is in `replica.js`. */
  on?: Record<string, string>
  /** Without what changes under the pointer. */
  quick?: boolean
  /** It has a message field. */
  writes?: boolean
  after?: string[]
}

/** The sample space's own addresses are made up anew each time, and time goes on while it is recorded. */
export const words = (text: string) =>
  text
    // There is no voice server to connect to.
    .replace(/^Connecting…$/, "")
    .replace(/@r\d+-\w+\.example/g, "@opengames.example")
    .replace(/^(Made )?\d+[mh]( ago)?$/, (_, made = "", ago = "") => `${made}20m${ago}`)

const pages = [
  "Profiles",
  "Account",
  "Subscriptions",
  "Notifications",
  "Voice",
  "Experiments",
  "Space",
  "GitHub",
  "Linear",
  "Models",
]
const slug = (text: string) => text.toLowerCase().replace(/\W+/g, "-")
const settings = { ...Object.fromEntries(pages.map((p) => [p, `settings-${slug(p)}`])), Appearance: "settings" }
const issues = [
  "BWF-1 Resume a download after the laptop slept",
  "PRJ-2 Show who downloaded a game, by day",
  "PRJ-1 Upload a build from the command line",
  "BWF-2 Featured game on top of the store",
  "BWF-4 Mirror downloads in Europe",
  "BWF-3 Filter for DRM-free games",
  "PRJ-5 Say 0% in the first month on the front page",
  "PRJ-4 Write the answer about accounts",
  "PRJ-3 Let a developer set a price",
  "BWF-7 Move the server to the new machine",
  "BWF-6 Credit the license on every game's page",
  "BWF-5 Sign in through the browser",
]
const text = { "Channel options": "+channel-text" }
const wide = {
  "Claude Sonnet 5.6": "+model-wide",
  "apps/web/src/browse.blood +2 −0": "store-code",
  "Channel options": "+channel-wide",
  "Add (1)": "+add",
}
const narrow = {
  "Channel options": "+channel",
  "Add (1)": "+add",
  "Claude Sonnet 5.6": "+model",
  "apps/web/src/browse.blood +2 −0": "store-code",
}

const inbox = {
  "BWF-4: Mirror downloads in Europe, Issues": "inbox",
  "BWF-1: Resume a download after the laptop slept, Issues": "inbox-2",
}
const launch = { "Front page": "launch-thread", "All threads": "launch" }
const portal = {
  "Upload a build": "portal-upload",
  "Set a price": "portal",
  "Count downloads": "portal-count",
  "All threads": "portal-threads",
  Threads: "portal-threads",
  Context: "portal-context",
}
const panel = ["click Inbox", "click store", "wait 1", "if Hide panel", "if Show details", "click Live app", "wait 2"]
const details = ["click launcher", "wait 1"]
/** What opens in the chat, one at a time. */
const folds = {
  "Read 2 files and changed 2 files": "store-work",
  "Changed 2 files": "store-files",
}

export const screens: Screen[] = [
  {
    id: "store-app",
    steps: [...panel, "wait 2"],
    after: ["click Hide panel", "wait 0.5"],
    writes: true,
    on: {
      ...narrow,
      ...folds,
      Code: "store-code",
      "Show details": "store",
      "Hide panel": "store",
      "Hide sidebar": "store-full",
      "Size of a phone": "store-phone",
      "Load again": "reload",
    },
  },
  {
    id: "store-phone",
    steps: [...panel, "click Size of a phone", "wait 2"],
    after: ["click Size of a computer"],
    writes: true,
    on: {
      ...narrow,
      ...folds,
      Code: "store-code",
      "Show details": "store",
      "Hide panel": "store",
      "Size of a computer": "store-app",
    },
  },
  {
    id: "store-full",
    steps: [...panel, "click Hide sidebar", "wait 1"],
    after: ["click Show sidebar", "wait 1"],
    writes: true,
    on: { "Show sidebar": "store-app" },
  },
  ...Object.entries(folds).map(([label, id]): Screen => ({
    id,
    steps: [...panel, `click ${label}`, "wait 1"],
    after: [`click ${label}`],
    on: {
      ...narrow,
      ...folds,
      [label]: "store-app",
      Code: "store-code",
      "Show details": "store",
      "Hide panel": "store",
    },
  })),
  {
    id: "store-code",
    steps: [...panel, "click apps/web/src/browse.blood +2 −0", "wait 1"],
    after: ["click App", "click Hide panel", "wait 0.5"],
    writes: true,
    on: { ...narrow, App: "store-app", "Show details": "store", "Hide panel": "store" },
  },
  {
    id: "store",
    steps: ["click Inbox", "click store", "wait 1", "if Hide panel", "if Show details"],
    writes: true,
    on: { ...wide, "Live app, Open": "store-app", "Show panel": "store-app", "main, 2 changes ahead": "store-code" },
  },
  { id: "general", steps: ["click general", "wait 1"], writes: true, on: text },
  { id: "game-devs", steps: ["click game-devs", "wait 1"], writes: true, on: text },
  { id: "launcher", steps: ["click launcher", "wait 1"], writes: true, on: wide },
  { id: "server", steps: ["click server", "wait 1"], writes: true, on: wide },
  { id: "inbox", steps: ["click Inbox", "wait 0.5", "click BWF-4: Mirror downloads", "wait 1"], on: inbox },
  {
    id: "inbox-2",
    steps: ["click Inbox", "wait 0.5", "click BWF-1: Resume a download", "wait 1"],
    after: ["click BWF-4: Mirror downloads"],
    on: inbox,
  },
  { id: "changes", steps: ["click Changes", "wait 4"] },
  {
    id: "issues",
    steps: ["click Issues", "key escape", "wait 1.5"],
    on: { ...Object.fromEntries(issues.map((t, i) => [t, `issue-${i + 1}`])), Board: "issues-board" },
  },
  {
    id: "issues-board",
    steps: ["click Issues", "wait 0.8", "click Board", "wait 1.5"],
    after: ["click List"],
    on: { ...Object.fromEntries(issues.map((t, i) => [t, `issue-${i + 1}`])), List: "issues" },
  },
  ...issues.map((title, i): Screen => ({
    id: `issue-${i + 1}`,
    steps: ["click Issues", "wait 0.8", `row ${title}`, "wait 1"],
    after: ["click Issues"],
    quick: true,
    on: {
      Issues: "issues",
      "Previous issue": `issue-${Math.max(1, i)}`,
      "Next issue": `issue-${Math.min(issues.length, i + 2)}`,
    },
  })),
  {
    id: "portal",
    steps: ["click Developer portal", "wait 1", "if All threads", "if Set a price", "wait 1.5"],
    writes: true,
    on: portal,
  },
  {
    id: "portal-upload",
    steps: ["click Developer portal", "wait 1", "if All threads", "click Upload a build", "wait 1.5"],
    writes: true,
    on: portal,
  },
  {
    id: "portal-count",
    steps: ["click Developer portal", "wait 1", "if All threads", "click Count downloads", "wait 1.5"],
    writes: true,
    on: portal,
  },
  {
    id: "portal-threads",
    steps: ["click Developer portal", "wait 1", "if All threads", "wait 1"],
    writes: true,
    on: portal,
  },
  {
    id: "portal-issues",
    steps: ["click Developer portal", "wait 1", "click Issues (2)", "wait 1"],
    after: ["click Threads"],
    writes: true,
    on: portal,
  },
  {
    id: "portal-context",
    steps: ["click Developer portal", "wait 1", "click Context", "wait 1"],
    after: ["click Threads"],
    writes: true,
    on: portal,
  },
  { id: "launch", steps: ["click 0% launch", "wait 1", "if All threads", "wait 1"], writes: true, on: launch },
  {
    id: "launch-thread",
    steps: ["click 0% launch", "wait 1", "if All threads", "click Front page", "wait 1.5"],
    after: ["click All threads"],
    writes: true,
    on: launch,
  },
  { id: "new-chat", steps: ["click New chat", "wait 1"], writes: true },
  {
    id: "settings",
    steps: ["click Settings", "wait 0.6", "click Appearance", "wait 0.6"],
    on: { ...settings, Light: "theme light", Dark: "theme dark", System: "theme system" },
  },
  ...pages.map((page): Screen => ({
    id: `settings-${slug(page)}`,
    steps: ["click Settings", "wait 0.6", `click ${page}`, "wait 1.5"],
    quick: true,
    on: settings,
  })),
  // Last and on its own (`--only chat`), because it is then in the sidebar, after writing "Ask me anything" in New chat. The player puts in its place what someone writes.
  { id: "chat", steps: ["sidebar 400", "click Ask me anything", "sidebar -400", "wait 1.5"], writes: true },
  { id: "standup", steps: ["click Standup", "wait 3"], after: ["click Leave"], on: { Leave: "general" } },
]
export const overlays: (Screen & { before: string[] })[] = [
  { id: "search", before: ["click general", "wait 1"], steps: ["click Search"] },
  { id: "spaces", before: ["click general", "wait 1"], steps: ["click Open Games"] },
  { id: "channel", before: panel, steps: ["click Channel options"] },
  { id: "model", before: panel, steps: ["click Claude Sonnet 5.6"] },
  { id: "add", before: panel, steps: ["click Add"] },
  { id: "channel-wide", before: details, steps: ["click Channel options"] },
  { id: "model-wide", before: details, steps: ["click Claude Sonnet 5.6"] },
  { id: "channel-text", before: ["click general", "wait 1"], steps: ["click Channel options"] },
]
