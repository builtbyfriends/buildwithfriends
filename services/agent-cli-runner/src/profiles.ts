import { Schema } from "effect"

export const CliProfileID = Schema.Literals(["claude", "codex", "agy"])
export type CliProfileID = typeof CliProfileID.Type

export interface CliProfile {
  readonly id: CliProfileID
  readonly label: string
  readonly providerID: string
  readonly modelID: string
  readonly binary: string
  readonly loginArgv: ReadonlyArray<string>
  readonly interactiveArgv: ReadonlyArray<string>
  readonly authPaths: ReadonlyArray<string>
}

export const CLI_PROFILES: Readonly<Record<CliProfileID, CliProfile>> = {
  claude: {
    id: "claude",
    label: "Claude Code (Sub)",
    providerID: "bwf-cli-claude",
    modelID: "claude-code",
    binary: "claude",
    loginArgv: ["claude", "auth", "login"],
    interactiveArgv: ["claude"],
    authPaths: [".claude", ".claude.json"],
  },
  codex: {
    id: "codex",
    label: "Codex (Sub)",
    providerID: "bwf-cli-codex",
    modelID: "codex",
    binary: "codex",
    loginArgv: ["codex", "login", "--device-auth"],
    interactiveArgv: ["codex"],
    authPaths: [".codex"],
  },
  agy: {
    id: "agy",
    label: "Antigravity (Sub)",
    providerID: "bwf-cli-agy",
    modelID: "agy",
    binary: "agy",
    loginArgv: ["agy", "login", "--no-browser"],
    interactiveArgv: ["agy"],
    authPaths: [".gemini", ".config/antigravity"],
  },
}

export const CLI_PROFILE_LIST: ReadonlyArray<CliProfile> = Object.values(CLI_PROFILES)

export const ALL_AUTH_PATHS: ReadonlyArray<string> = CLI_PROFILE_LIST.flatMap((profile) => profile.authPaths)

const isCliProfileID = Schema.is(CliProfileID)

export function parseCliProfileID(value: string): CliProfileID | undefined {
  return isCliProfileID(value) ? value : undefined
}
