export * as AttentionShortcuts from "./shortcuts.js"

export type ClientOS = "macos" | "linux" | "windows"

export interface ShortcutSpec {
  readonly id: string
  readonly macos: string
  readonly other: string
  readonly scope: "card" | "global" | "composer" | "navigation"
  readonly description: string
}

export const SHORTCUTS: ReadonlyArray<ShortcutSpec> = [
  {
    id: "pick_option",
    macos: "1–9",
    other: "1–9",
    scope: "card",
    description: "Pick a numbered decision option on the focused card",
  },
  {
    id: "option_nav_confirm",
    macos: "↑/↓ + ↵",
    other: "↑/↓ + Enter",
    scope: "card",
    description: "Move between options/items and confirm selection",
  },
  {
    id: "global_allow",
    macos: "⌘1",
    other: "Ctrl+1",
    scope: "global",
    description: "Global Allow on the frontmost pending permission or approval card",
  },
  {
    id: "global_deny",
    macos: "⌘2",
    other: "Ctrl+2",
    scope: "global",
    description: "Global Deny on the frontmost pending permission or approval card",
  },
  {
    id: "archive",
    macos: "E",
    other: "E",
    scope: "card",
    description: "Close / archive item (never approves a pending decision or sends a draft)",
  },
  {
    id: "snooze",
    macos: "L",
    other: "L",
    scope: "card",
    description: "Move item to Later / snooze",
  },
  {
    id: "undo",
    macos: "Z",
    other: "Z",
    scope: "global",
    description: "Undo last action (close, snooze, or cancel an in-flight 10-second outbound send)",
  },
  {
    id: "reopen_toast",
    macos: "O",
    other: "O",
    scope: "global",
    description: "Open the thread from the most recent toast notification (within 2 minutes)",
  },
  {
    id: "reply",
    macos: "R",
    other: "R",
    scope: "composer",
    description: "Reply / steer focused thread",
  },
  {
    id: "send",
    macos: "⌘↵",
    other: "Ctrl+Enter",
    scope: "composer",
    description: "Send reply or confirm outbound action (enters 10-second undo window)",
  },
  {
    id: "new_thread",
    macos: "N",
    other: "N",
    scope: "global",
    description: "Start a new thread",
  },
  {
    id: "command_palette",
    macos: "⌘K",
    other: "Ctrl+K",
    scope: "global",
    description: "Open command palette",
  },
  {
    id: "goto_bucket",
    macos: "G then I/P/L/D",
    other: "G then I/P/L/D",
    scope: "navigation",
    description: "Go to Inbox (Needs you) / In progress / Later / Done",
  },
  {
    id: "list_nav",
    macos: "J/K",
    other: "J/K",
    scope: "navigation",
    description: "Next / previous item or thread",
  },
  {
    id: "handoff",
    macos: "H",
    other: "H",
    scope: "card",
    description: "Hand off item (with draft and CONTEXT/DONE summary) to a teammate (+1 urgency boost)",
  },
]

export function normalizeOS(raw?: string | null): ClientOS {
  if (!raw) return "macos"
  const normalized = raw.trim().toLowerCase()
  if (normalized === "darwin" || normalized === "mac" || normalized === "macos") return "macos"
  if (normalized === "win32" || normalized === "windows" || normalized === "win") return "windows"
  if (normalized === "linux") return "linux"
  return "macos"
}

export function formatShortcut(spec: ShortcutSpec, os: ClientOS): string {
  return os === "macos" ? spec.macos : spec.other
}

function osLabel(os: ClientOS): string {
  if (os === "linux") return "Linux"
  if (os === "windows") return "Windows"
  return "macOS"
}

export function keysForAgents(os: ClientOS = "macos"): string {
  const lines = [
    `## Desktop Keyboard Shortcuts (${osLabel(os)})`,
    "Only cite these exact shortcuts when guiding the user; never invent or guess other keys.",
    ...SHORTCUTS.map((spec) => `- \`${formatShortcut(spec, os)}\`: ${spec.description}`),
  ]
  return lines.join("\n")
}
