import { describe, expect, test } from "bun:test"
import {
  HubInternalPaths,
  hubInternalUrl,
  OpenCodeInternalPaths,
  opencodeInternalUrl,
  opencodeSessionPromptUrl,
  SocialInternalPaths,
  socialInternalUrl,
} from "@bwf/protocol/internal/do-rpc"

describe("internal DO RPC contracts", () => {
  test("prefixes all internal social and opencode routes with /__bwf_internal__/", () => {
    for (const path of Object.values(SocialInternalPaths)) {
      expect(path.startsWith("/__bwf_internal__/")).toBe(true)
    }
    for (const path of Object.values(OpenCodeInternalPaths)) {
      expect(path.startsWith("/__bwf_internal__/")).toBe(true)
    }
  })

  test("builds encoded internal URLs for social, opencode, and user hub", () => {
    expect(socialInternalUrl(SocialInternalPaths.mcpPreferences, { project_id: "prj/1" })).toBe(
      "https://social.internal/__bwf_internal__/mcp/preferences?project_id=prj%2F1",
    )
    expect(opencodeInternalUrl(OpenCodeInternalPaths.projectThreads, { projectID: "prj_1" })).toBe(
      "https://opencode.internal/__bwf_internal__/project-threads?projectID=prj_1",
    )
    expect(opencodeSessionPromptUrl("ses/1")).toBe("https://opencode.internal/api/session/ses%2F1/prompt")
    expect(hubInternalUrl(HubInternalPaths.attentionAction)).toBe("https://hub.internal/internal/attention/action")
  })
})
