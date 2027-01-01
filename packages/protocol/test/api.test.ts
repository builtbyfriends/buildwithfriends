import { describe, expect, test } from "bun:test"
import { BwfApi } from "@bwf/protocol/api"
import { OpenApi } from "effect/http-api"

describe("@bwf/protocol", () => {
  test("exports OpenAPI specification with tenant, channel, and voice endpoints", () => {
    const spec = OpenApi.fromApi(BwfApi)
    const paths = Object.keys(spec.paths)

    expect(paths).toContain("/api/tenants")
    expect(paths).toContain("/api/tenants/{tenantID}")
    expect(paths).toContain("/api/tenants/{tenantID}/members")
    expect(paths).toContain("/api/tenants/{tenantID}/invites")
    expect(paths).toContain("/api/invites")
    expect(paths).toContain("/api/invites/{inviteID}/accept")
    expect(paths).toContain("/api/tenants/{tenantID}/invite-links")
    expect(paths).toContain("/api/invite-links/{code}/join")
    expect(paths).toContain("/api/tenants/{tenantID}/blocks/{userID}")
    expect(paths).toContain("/api/tenants/{tenantID}/channels")
    expect(paths).toContain("/api/tenants/{tenantID}/channels/{channelID}/session")
    expect(paths).toContain("/api/voice/token")
    expect(spec.paths["/api/voice/token"]?.post?.operationId).toBe("voice.token")
    expect(paths).not.toContain("/api/tenants/{tenantID}/apps")
  })
})
