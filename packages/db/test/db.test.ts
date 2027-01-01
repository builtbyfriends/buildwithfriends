import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { GatewayRouting } from "@bwf/db/gateway/routing"
import { Channel } from "@bwf/schema/channel"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Effect, Layer } from "effect"

const domains: GatewayRouting.DomainConfig = {
  appDomain: "app.bwf.example",
  previewDomain: "bwf-preview.example",
}

describe("GatewayRouting", () => {
  test("classifies control plane, tenant OpenCode, social, and preview routes", () => {
    const tenantID = Tenant.ID.make("ten_alpha1")
    const channelID = Channel.ID.make("chn_web1")
    const previewHost = GatewayRouting.previewHostname(channelID, tenantID, "bwf-preview.example")

    expect(GatewayRouting.classifyRequest(new URL("https://app.bwf.example/api/tenants"), "GET", domains)).toEqual({
      kind: "control-plane",
      pathname: "/api/tenants",
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/session/ses_1/prompt`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/session/ses_1/prompt",
      requiredAction: "agent.prompt",
      isPromptSubmission: true,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/session/ses_1/permission/req_1/reply`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/session/ses_1/permission/req_1/reply",
      requiredAction: "agent.approve_permission",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/session/ses_1/synthetic`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/session/ses_1/synthetic",
      requiredAction: "agent.prompt",
      isPromptSubmission: true,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/experimental/config`),
        "PATCH",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/experimental/config",
      requiredAction: "tenant.manage",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(new URL(`https://app.bwf.example/t/${tenantID}/api/credential`), "GET", domains),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/credential",
      requiredAction: "tenant.manage",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/%69ntegration/foo/connect/key`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/integration/foo/connect/key",
      requiredAction: "tenant.manage",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/credential;foo=bar`),
        "GET",
        domains,
      ),
    ).toEqual({ kind: "not-found" })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/credential%09`),
        "GET",
        domains,
      ),
    ).toEqual({ kind: "not-found" })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/social/internal/members/usr_1/sync`),
        "POST",
        domains,
      ),
    ).toEqual({ kind: "not-found" })

    const terminalAction = (path: string, method: string) =>
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/experimental/${path}`),
        method,
        domains,
      )
    expect(terminalAction("session/ses_1/terminal", "POST")).toMatchObject({ requiredAction: "agent.prompt" })
    expect(terminalAction("persistent-pty/shutdown", "POST")).toMatchObject({ requiredAction: "tenant.manage" })
    expect(terminalAction("agent-cli-runner/claude/login", "GET")).toMatchObject({ requiredAction: "tenant.manage" })
    expect(terminalAction("agent-cli-runner/tunnel", "GET")).toMatchObject({ requiredAction: "agent.prompt" })
    expect(terminalAction("agent-cli-runner/auth/logout", "POST")).toMatchObject({ requiredAction: "tenant.manage" })
    expect(terminalAction("agent-cli-runner/claude/pty", "GET")).toMatchObject({ requiredAction: "agent.prompt" })
    expect(terminalAction("agent-cli-runner/status", "GET")).toMatchObject({ requiredAction: "agent.read" })
    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/experimental/persistent-pty/pty_1/connect`),
        "GET",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/experimental/persistent-pty/pty_1/connect",
      requiredAction: "agent.prompt",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/debug/heap-dump`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/debug/heap-dump",
      requiredAction: "tenant.manage",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/agent/nested%2Freviewer`),
        "GET",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/agent/nested%2Freviewer",
      requiredAction: "agent.read",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(GatewayRouting.classifyRequest(new URL(`https://${previewHost}/@vite/client`), "GET", domains)).toEqual({
      kind: "preview",
      channelID,
      tenantID,
      port: undefined,
      targetPath: "/@vite/client",
    })

    expect(GatewayRouting.classifyRequest(new URL(`https://${previewHost}/docs/`), "GET", domains)).toEqual({
      kind: "preview",
      channelID,
      tenantID,
      port: undefined,
      targetPath: "/docs/",
    })

    expect(
      GatewayRouting.classifyRequest(new URL(`https://${previewHost}/a/../__bwf_internal__/exec`), "POST", domains),
    ).toEqual({ kind: "not-found" })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/experimental/mcp/linear/app/call`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/experimental/mcp/linear/app/call",
      requiredAction: "agent.prompt",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://app.bwf.example/t/${tenantID}/api/permission/req_1/reply`),
        "POST",
        domains,
      ),
    ).toEqual({
      kind: "opencode",
      tenantID,
      targetPath: "/api/permission/req_1/reply",
      requiredAction: "agent.approve_permission",
      isPromptSubmission: false,
      isSessionImport: false,
    })

    expect(
      GatewayRouting.classifyRequest(new URL(`https://app.bwf.example/t/${tenantID}/social/ws`), "GET", domains),
    ).toEqual({
      kind: "social",
      tenantID,
      targetPath: "/ws",
    })

    expect(GatewayRouting.classifyRequest(new URL("https://app.bwf.example/u/ws"), "GET", domains)).toEqual({
      kind: "user-hub",
      target: "ws",
    })
    expect(GatewayRouting.classifyRequest(new URL("https://app.bwf.example/u/state"), "GET", domains)).toEqual({
      kind: "user-hub",
      target: "state",
    })
    expect(
      GatewayRouting.classifyRequest(new URL("https://app.bwf.example/u/internal/publish"), "POST", domains),
    ).toEqual({
      kind: "not-found",
    })

    expect(GatewayRouting.classifyRequest(new URL(`https://${previewHost.toUpperCase()}/`), "GET", domains)).toEqual({
      kind: "preview",
      channelID,
      tenantID,
      port: undefined,
      targetPath: "/",
    })

    expect(
      GatewayRouting.classifyRequest(
        new URL(`https://${GatewayRouting.previewHostname(channelID, tenantID, "bwf-preview.example", 3000)}/api`),
        "GET",
        domains,
      ),
    ).toEqual({ kind: "preview", channelID, tenantID, port: 3000, targetPath: "/api" })
    expect(GatewayRouting.classifyRequest(new URL(`https://99999-${previewHost}/`), "GET", domains)).toEqual({
      kind: "not-found",
    })

    expect(GatewayRouting.classifyRequest(new URL(`https://nested.${previewHost}/`), "GET", domains)).toEqual({
      kind: "not-found",
    })
  })
})

describe("ControlPlane owner protections", () => {
  test("keeps owners out of admins' reach", async () => {
    const storeLayer = MemoryControlPlaneStore.layer()
    const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
    const testLayer = Layer.mergeAll(storeLayer, controlLayer)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const control = yield* ControlPlane.Service
        const ownerID = User.ID.create()
        const adminID = User.ID.create()
        const memberID = User.ID.create()
        const store = yield* ControlPlaneStore.Service
        yield* Effect.forEach(
          [
            [ownerID, "owner@bwf.example"],
            [adminID, "admin@bwf.example"],
            [memberID, "member@bwf.example"],
          ] as const,
          ([id, email]) => store.upsertUser({ id, email, name: email, now: 0 }),
        )
        const tenant = yield* control.createTenant(ownerID, { name: "Crew", slug: Slug.make("crew") })
        const join = Effect.fn(function* (userID: User.ID, email: string, role: Tenant.Role) {
          const invite = yield* control.createInvite(ownerID, tenant.id, { email, role })
          yield* control.acceptInvite(userID, invite.id)
        })
        yield* join(adminID, "admin@bwf.example", "admin")
        yield* join(memberID, "member@bwf.example", "member")

        const adminDemotesOwner = yield* Effect.exit(control.updateMemberRole(adminID, tenant.id, ownerID, "viewer"))
        const adminRemovesOwner = yield* Effect.exit(control.removeMember(adminID, tenant.id, ownerID))
        const soleOwnerStepsDown = yield* Effect.exit(control.updateMemberRole(ownerID, tenant.id, ownerID, "admin"))
        const soleOwnerLeaves = yield* Effect.exit(control.removeMember(ownerID, tenant.id, ownerID))
        const adminDemotesMember = yield* control.updateMemberRole(adminID, tenant.id, memberID, "viewer")
        const phases: string[] = []
        const access = {
          prepare: Effect.gen(function* () {
            phases.push("prepare")
            yield* store.removeMember(tenant.id, memberID).pipe(Effect.orDie)
          }),
          abort: Effect.sync(() => void phases.push("abort")),
          commit: () => Effect.sync(() => void phases.push("commit")),
        }
        yield* Effect.exit(control.removeMember(adminID, tenant.id, ownerID, access))
        expect(phases).toEqual([])
        const lost = yield* Effect.exit(control.updateMemberRole(ownerID, tenant.id, memberID, "member", access))
        expect(lost._tag).toBe("Failure")
        expect(phases).toEqual(["prepare", "abort"])

        return {
          adminDemotesOwner,
          adminRemovesOwner,
          soleOwnerStepsDown,
          soleOwnerLeaves,
          adminDemotesMember,
        }
      }).pipe(Effect.provide(testLayer)),
    )

    expect(result.adminDemotesOwner._tag).toBe("Failure")
    expect(result.adminRemovesOwner._tag).toBe("Failure")
    expect(result.soleOwnerStepsDown._tag).toBe("Failure")
    expect(result.soleOwnerLeaves._tag).toBe("Failure")
    expect(result.adminDemotesMember.role).toBe("viewer")
  })
})

describe("OpenAuth token extraction", () => {
  test("extracts tokens from Bearer headers and raw query auth_token, rejecting Basic", () => {
    const basic = btoa("opencode:tok_legacy")
    expect(OpenAuth.extractRequestToken("Bearer tok_web123")).toBe("tok_web123")
    expect(OpenAuth.extractRequestToken(`Basic ${basic}`)).toBeUndefined()
    expect(OpenAuth.extractRequestToken(undefined, "tok_ws123")).toBe("tok_ws123")
    expect(OpenAuth.extractRequestToken(undefined, undefined)).toBeUndefined()
    expect(OpenAuth.extractBasicPassword(`Basic ${basic}`)).toBe("tok_legacy")
    expect(OpenAuth.extractBasicPassword("Bearer tok_web123")).toBeUndefined()
    expect(OpenAuth.extractBasicPassword(`Basic ${btoa("no-colon")}`)).toBeUndefined()
  })
})

describe("ControlPlane", () => {
  test("creates tenant with default channels, binds OpenCode session, and builds preview URLs", async () => {
    const storeLayer = MemoryControlPlaneStore.layer()
    const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
    const testLayer = Layer.mergeAll(storeLayer, controlLayer)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const control = yield* ControlPlane.Service
        const aliceID = User.ID.create()
        const outsiderID = User.ID.create()

        const created = yield* control.createTenant(aliceID, {
          name: "Founders",
          slug: Slug.make("founders"),
        })
        const channels = yield* control.listChannels(aliceID, created.id)
        const textChannel = channels.find((channel) => channel.kind === "text")
        const voiceChannel = channels.find((channel) => channel.kind === "voice")
        if (!textChannel || !voiceChannel) {
          throw new Error("Expected default text and voice channels to exist.")
        }

        const bound = yield* control.bindChannelSession(aliceID, created.id, textChannel.id, "ses_shared1")

        const build = yield* control.createChannel(aliceID, created.id, {
          name: "Marketing Site",
          slug: Slug.make("marketing"),
          kind: "build",
        })

        const outsiderExit = yield* Effect.exit(control.listChannels(outsiderID, created.id))

        const invited = yield* control.createInvite(aliceID, created.id, {
          email: "cofounder@bwf.example",
          role: "member",
        })
        const store = yield* ControlPlaneStore.Service
        const strangerID = User.ID.create()
        yield* store.upsertUser({ id: outsiderID, email: "cofounder@bwf.example", name: "Cofounder", now: 1 })
        yield* store.upsertUser({ id: strangerID, email: "stranger@bwf.example", name: "Stranger", now: 1 })
        const tenantInvites = yield* control.listInvites(aliceID, created.id)
        const pendingForCofounder = yield* control.listMyInvites(outsiderID)
        const wrongEmailAccept = yield* Effect.exit(control.acceptInvite(strangerID, invited.id))
        const joined = yield* control.acceptInvite(outsiderID, invited.id)
        const memberInviteList = yield* Effect.exit(control.listInvites(outsiderID, created.id))
        const cofounderChannels = yield* control.listChannels(outsiderID, created.id)

        return {
          created,
          channels,
          bound,
          build,
          outsiderExit,
          tenantInvites,
          pendingForCofounder,
          wrongEmailAccept,
          memberInviteList,
          joined,
          cofounderChannels,
        }
      }).pipe(Effect.provide(testLayer)),
    )

    expect(result.created.role).toBe("owner")
    expect(result.channels.length).toBe(2)
    expect(result.bound.openCodeSessionID).toBe("ses_shared1")

    const previewHost = GatewayRouting.previewHostname(result.build.id, result.created.id, domains.previewDomain)
    expect(previewHost).not.toContain("_")
    expect(result.build.previewURL).toBe(`https://${previewHost}`)
    expect(new URL(result.build.previewURL ?? "").hostname).toMatch(/^[a-z0-9.-]+$/)
    expect(result.bound.previewURL).toBeUndefined()
    expect(Channel.workspaceID(result.build.id)).toBe(`wrk_${result.build.id.slice(4)}`)
    expect(result.outsiderExit._tag).toBe("Failure")
    expect(result.tenantInvites.length).toBe(1)
    expect(result.pendingForCofounder.length).toBe(1)
    expect(result.pendingForCofounder[0].tenantName).toBe("Founders")
    expect(result.wrongEmailAccept._tag).toBe("Failure")
    expect(result.memberInviteList._tag).toBe("Failure")
    expect(result.joined.role).toBe("member")
    expect(result.cofounderChannels.length).toBe(3)
  })

  test("prevents admins from demoting or removing tenant owners and enforces at least one owner", async () => {
    const storeLayer = MemoryControlPlaneStore.layer()
    const controlLayer = ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer))
    const testLayer = Layer.mergeAll(storeLayer, controlLayer)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        const control = yield* ControlPlane.Service
        const ownerID = User.ID.create()
        const adminID = User.ID.create()
        yield* store.upsertUser({ id: ownerID, email: "owner@bwf.example", name: "Owner", now: 1 })
        yield* store.upsertUser({ id: adminID, email: "admin@bwf.example", name: "Admin", now: 1 })

        const tenant = yield* control.createTenant(ownerID, { name: "Acme", slug: Slug.make("acme") })
        const invite = yield* control.createInvite(ownerID, tenant.id, { email: "admin@bwf.example", role: "admin" })
        yield* control.acceptInvite(adminID, invite.id)

        const duplicateInviteExit = yield* Effect.exit(
          control.createInvite(ownerID, tenant.id, { email: "admin@bwf.example", role: "member" }),
        )
        const adminDemoteOwner = yield* Effect.exit(control.updateMemberRole(adminID, tenant.id, ownerID, "viewer"))
        const adminRemoveOwner = yield* Effect.exit(control.removeMember(adminID, tenant.id, ownerID))
        const soleOwnerDemote = yield* Effect.exit(control.updateMemberRole(ownerID, tenant.id, ownerID, "admin"))

        yield* control.updateMemberRole(ownerID, tenant.id, adminID, "owner")
        const stepDown = yield* control.updateMemberRole(ownerID, tenant.id, ownerID, "admin")
        return { duplicateInviteExit, adminDemoteOwner, adminRemoveOwner, soleOwnerDemote, stepDown }
      }).pipe(Effect.provide(testLayer)),
    )

    expect(result.duplicateInviteExit._tag).toBe("Success")
    expect(result.adminDemoteOwner._tag).toBe("Failure")
    expect(result.adminRemoveOwner._tag).toBe("Failure")
    expect(result.soleOwnerDemote._tag).toBe("Failure")
    expect(result.stepDown.role).toBe("admin")
  })
})
