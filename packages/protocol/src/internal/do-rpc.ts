/**
 * Canonical internal Durable Object HTTP RPC origins, paths, and URL builders shared
 * between `services/chat` (`TenantSocialDO`), `services/ai` (`TenantOpenCodeDO`),
 * and `services/users` (`UserHubDO`).
 */

export const SOCIAL_INTERNAL_ORIGIN = "https://social.internal"
export const OPENCODE_INTERNAL_ORIGIN = "https://opencode.internal"
export const HUB_INTERNAL_ORIGIN = "https://hub.internal"

export const SocialInternalPaths = {
  search: "/__bwf_internal__/search",
  threadChecklist: "/__bwf_internal__/thread/checklist",
  threadChecklistSettle: "/__bwf_internal__/thread/checklist/settle",
  threadStatus: "/__bwf_internal__/thread/status",
  decisionCreate: "/__bwf_internal__/decision/create",
  decisionClose: "/__bwf_internal__/decision/close",
  decisionList: "/__bwf_internal__/decision/list",
  memoryList: "/__bwf_internal__/memory/list",
  memoryRead: "/__bwf_internal__/memory/read",
  memoryUpdate: "/__bwf_internal__/memory/update",
  roomPost: "/__bwf_internal__/room/post",
  roomReply: "/__bwf_internal__/room/reply",
  roomUpdate: "/__bwf_internal__/room/update",
  roomReact: "/__bwf_internal__/room/react",
  roomUnreact: "/__bwf_internal__/room/unreact",
  roomStatus: "/__bwf_internal__/room/status",
  mcpPreferences: "/__bwf_internal__/mcp/preferences",
  issuesList: "/__bwf_internal__/issues/list",
  issuesGet: "/__bwf_internal__/issues/get",
  issuesSave: "/__bwf_internal__/issues/save",
  issuesComment: "/__bwf_internal__/issues/comment",
  issuesDelete: "/__bwf_internal__/issues/delete",
  issuesOverlaps: "/__bwf_internal__/issues/overlaps",
  issuesSyncPr: "/__bwf_internal__/issues/sync-pr",
} as const

export type SocialInternalPath = (typeof SocialInternalPaths)[keyof typeof SocialInternalPaths]

export const OpenCodeInternalPaths = {
  coordinatorSession: "/__bwf_internal__/coordinator-session",
  projectThreads: "/__bwf_internal__/project-threads",
  projectThreadsSteer: "/__bwf_internal__/project-threads/steer",
  projectThreadsStop: "/__bwf_internal__/project-threads/stop",
  projectThreadsSideQuery: "/__bwf_internal__/project-threads/side-query",
  sessionWake: "/__bwf_internal__/session-wake",
} as const

export type OpenCodeInternalPath = (typeof OpenCodeInternalPaths)[keyof typeof OpenCodeInternalPaths]

export const HubInternalPaths = {
  attentionAction: "/internal/attention/action",
} as const

export type HubInternalPath = (typeof HubInternalPaths)[keyof typeof HubInternalPaths]

export function socialInternalUrl(path: SocialInternalPath, query?: Readonly<Record<string, string>>): string {
  const url = new URL(path, SOCIAL_INTERNAL_ORIGIN)
  if (query) {
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  }
  return url.toString()
}

export function opencodeInternalUrl(path: OpenCodeInternalPath, query?: Readonly<Record<string, string>>): string {
  const url = new URL(path, OPENCODE_INTERNAL_ORIGIN)
  if (query) {
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  }
  return url.toString()
}

export function opencodeSessionPromptUrl(sessionID: string): string {
  return `${OPENCODE_INTERNAL_ORIGIN}/api/session/${encodeURIComponent(sessionID)}/prompt`
}

export function hubInternalUrl(path: HubInternalPath): string {
  return `${HUB_INTERNAL_ORIGIN}${path}`
}
