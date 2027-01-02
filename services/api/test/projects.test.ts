import { describe, expect, test } from "bun:test"
import { OpenAuth } from "@bwf/db/auth/openauth"
import { MemoryControlPlaneStore } from "@bwf/db/control-plane/memory"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { Braid } from "@bwf/core/changes/braid"
import { GitHubApp } from "@bwf/core/github/app"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import { Slug } from "@bwf/schema/schema"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Context, Effect, Exit, Layer, Schema, Scope } from "effect"
import { makeGateway } from "../src/gateway.js"
import { handleGitHubWebhook } from "../src/github-webhook.js"
import { setCachedMembership } from "../src/membership-cache.js"

const decodeTenantSummary = Schema.decodeUnknownSync(Tenant.Summary)
const decodeProject = Schema.decodeUnknownSync(Project.Info)
const decodeProjects = Schema.decodeUnknownSync(Schema.Array(Project.Info))

const domains = { appDomain: "app.bwf.example", previewDomain: "bwf-preview.example" }
const users = new Map([
  ["tok_alice", { userID: User.ID.make("usr_alice1"), email: "alice@bwf.example", name: "Alice" }],
  ["tok_viewer", { userID: User.ID.make("usr_viewer1"), email: "viewer@bwf.example", name: "Viewer" }],
])

describe("Projects & Coordinator session lifecycle", () => {
  test("creates a project, provisions a bare Coordinator session, retries cleanly after runtime outage, and enforces viewer read-only access", async () => {
    const openCodeCalls: Array<{ readonly path: string; readonly body: unknown }> = []
    let coordinatorOutage = false
    const storeLayer = MemoryControlPlaneStore.layer()
    const runtimeLayer = Layer.mergeAll(
      Layer.succeed(
        OpenAuth.Service,
        OpenAuth.Service.of({
          verifyToken: (token) => {
            const user = users.get(token)
            return user
              ? Effect.succeed(user)
              : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
          },
        }),
      ),
      storeLayer,
      ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
      GitHubApp.unconfiguredLayer,
      Braid.unconfiguredLayer,
    )
    const scope = Scope.makeUnsafe()
    const { gateway, store } = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* ControlPlaneStore.Service
        const gateway = yield* makeGateway({
          domains,
          targets: {
            forwardOpenCode: async (_tenantID, request) => {
              const path = new URL(request.url).pathname
              const body = await request.json()
              openCodeCalls.push({ path, body })
              if (coordinatorOutage) return new Response("{}", { status: 503 })
              return Response.json({ id: `ses_coord_${openCodeCalls.length}` })
            },
            forwardSocial: async () => Response.json({ ok: true }),
            forwardPreview: async () => new Response("preview"),
            forwardSandbox: async () => Response.json({ ok: true }),
            forwardUserHub: async () => Response.json({ head: 0 }),
          },
        })
        return { gateway, store }
      }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, scope)),
    )

    const api = (path: string, method = "GET", token = "tok_alice", body?: unknown) =>
      gateway(
        new Request(`https://app.bwf.example${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )

    const tenant = decodeTenantSummary(
      await (await api("/api/tenants", "POST", "tok_alice", { name: "Acme", slug: "acme" })).json(),
    )

    // Add a viewer member to verify read-only access on projects.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* store.upsertUser({
          id: User.ID.make("usr_viewer1"),
          email: "viewer@bwf.example",
          name: "Viewer",
          now: 1,
        })
        const invite = yield* store.createInvite({
          id: Tenant.InviteID.create(),
          tenantID: tenant.id,
          email: "viewer@bwf.example",
          role: "viewer",
          invitedBy: User.ID.make("usr_alice1"),
          expiresAt: Date.now() + 60_000,
          now: 1,
        })
        yield* store.acceptInvite({
          inviteID: invite.id,
          userID: User.ID.make("usr_viewer1"),
          emails: ["viewer@bwf.example"],
          now: 2,
        })
      }),
    )

    // Simulate a temporary runtime outage during first create; retry with same slug resumes binding.
    coordinatorOutage = true
    const failedCreate = await api(`/api/tenants/${tenant.id}/projects`, "POST", "tok_alice", {
      name: "Core App",
      slug: "core-app",
      instructions: "Always run bun test before opening a PR.",
    })
    expect(failedCreate.status).toBe(503)

    coordinatorOutage = false
    const createdRes = await api(`/api/tenants/${tenant.id}/projects`, "POST", "tok_alice", {
      name: "Core App",
      slug: "core-app",
      instructions: "Always run bun test before opening a PR.",
    })
    expect(createdRes.status).toBe(200)
    const created = decodeProject(await createdRes.json())
    expect(created.name).toBe("Core App")
    expect(String(created.slug)).toBe("core-app")
    expect(created.instructions).toBe("Always run bun test before opening a PR.")
    expect(created.coordinatorSessionID).toBe("ses_coord_2")
    expect(openCodeCalls[1]?.path).toBe("/__bwf_internal__/coordinator-session")
    expect(openCodeCalls[1]?.body).toEqual({
      projectID: created.id,
      title: "Core App Coordinator",
      projectName: "Core App",
      instructions: "Always run bun test before opening a PR.",
      installations: [],
      repositories: [],
    })

    // Duplicate slug after coordinator is bound returns 409 Conflict.
    const dupRes = await api(`/api/tenants/${tenant.id}/projects`, "POST", "tok_alice", {
      name: "Core App 2",
      slug: "core-app",
    })
    expect(dupRes.status).toBe(409)

    // Viewer can list & get, but cannot create, update, or delete.
    const viewerList = await api(`/api/tenants/${tenant.id}/projects`, "GET", "tok_viewer")
    expect(viewerList.status).toBe(200)
    expect(decodeProjects(await viewerList.json()).map((p) => p.id)).toEqual([created.id])

    const viewerCreate = await api(`/api/tenants/${tenant.id}/projects`, "POST", "tok_viewer", {
      name: "Blocked",
      slug: "blocked",
    })
    expect(viewerCreate.status).toBe(403)

    const projectPath = `/t/${tenant.id}/social/projects/${created.id}`
    const answer = `${projectPath}/decisions/dec_local/answer`
    expect((await api(`${projectPath}/sync`, "GET", "tok_viewer")).status).toBe(200)
    for (const [path, method] of [
      [answer, "POST"],
      [`${projectPath}/cards`, "POST"],
      [`${projectPath}/cards/status`, "POST"],
      [`${projectPath}/memory`, "PUT"],
    ] as const) {
      // An isolate may still have the viewer's old role after a downgrade.
      setCachedMembership(
        User.ID.make("usr_viewer1"),
        tenant.id,
        { role: "member", name: "Viewer", email: "" },
        Date.now(),
      )
      expect((await api(path, method, "tok_viewer", {})).status).toBe(403)
    }
    expect((await api(answer, "POST", "tok_alice", { optionID: "yes" })).status).toBe(200)

    // Owner updates project name & instructions.
    const updatedRes = await api(`/api/tenants/${tenant.id}/projects/${created.id}`, "PATCH", "tok_alice", {
      name: "Core Platform",
      instructions: "Prefer small PRs.",
    })
    expect(updatedRes.status).toBe(200)
    const updated = decodeProject(await updatedRes.json())
    expect(updated.name).toBe("Core Platform")
    expect(updated.instructions).toBe("Prefer small PRs.")
    expect(openCodeCalls.at(-1)?.path).toBe("/__bwf_internal__/coordinator-session")
    expect(openCodeCalls.at(-1)?.body).toEqual({
      sessionID: "ses_coord_2",
      projectID: created.id,
      projectName: "Core Platform",
      instructions: "Prefer small PRs.",
      installations: [],
      repositories: [],
    })

    const deletedRes = await api(`/api/tenants/${tenant.id}/projects/${created.id}`, "DELETE", "tok_alice")
    expect(deletedRes.status).toBe(200)
    expect(await deletedRes.json()).toEqual({ removed: true })

    const afterDelete = await api(`/api/tenants/${tenant.id}/projects/${created.id}`, "GET", "tok_alice")
    expect(afterDelete.status).toBe(404)
    for (const resource of ["sync", "cards", "threads", "memory", "decisions", "room"]) {
      expect((await api(`${projectPath}/${resource}`)).status).toBe(404)
    }
    expect((await api(answer, "POST", "tok_alice", { optionID: "yes" })).status).toBe(404)

    await Effect.runPromise(Scope.close(scope, Exit.void))
  })

  test("BWF-3170: forwards authenticated member thread lifecycle routes through edge-gateway with verified actor headers", async () => {
    const socialForwarded: Array<{
      readonly method: string
      readonly path: string
      readonly userID: string | null
      readonly role: string | null
      readonly body: unknown
    }> = []
    const storeLayer = MemoryControlPlaneStore.layer()
    const runtimeLayer = Layer.mergeAll(
      Layer.succeed(
        OpenAuth.Service,
        OpenAuth.Service.of({
          verifyToken: (token) => {
            const user = users.get(token)
            return user
              ? Effect.succeed(user)
              : Effect.fail(new BwfError.UnauthorizedError({ message: "Invalid token." }))
          },
        }),
      ),
      storeLayer,
      ControlPlane.layer({ previewDomain: domains.previewDomain }).pipe(Layer.provide(storeLayer)),
      GitHubApp.unconfiguredLayer,
      Braid.unconfiguredLayer,
    )
    const scope = Scope.makeUnsafe()
    const gateway = await Effect.runPromise(
      makeGateway({
        domains,
        targets: {
          forwardOpenCode: async () => Response.json({ id: "ses_coord_1" }),
          forwardSocial: async (_tenantID, request) => {
            const text = await request.text()
            socialForwarded.push({
              method: request.method,
              path: new URL(request.url).pathname,
              userID: request.headers.get("x-bwf-user-id"),
              role: request.headers.get("x-bwf-tenant-role"),
              body: text ? JSON.parse(text) : undefined,
            })
            return Response.json({ ok: true })
          },
          forwardPreview: async () => new Response("preview"),
          forwardSandbox: async () => Response.json({ ok: true }),
          forwardUserHub: async () => Response.json({ head: 0 }),
        },
      }).pipe(Effect.provide(runtimeLayer), Effect.provideService(Scope.Scope, scope)),
    )

    const tenant = decodeTenantSummary(
      await (
        await gateway(
          new Request("https://app.bwf.example/api/tenants", {
            method: "POST",
            headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
            body: JSON.stringify({ name: "Acme", slug: "acme-threads" }),
          }),
        )
      ).json(),
    )

    // Unauthenticated request is rejected with 401.
    const unauth = await gateway(
      new Request(`https://app.bwf.example/t/${tenant.id}/social/projects/prj_1/threads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Spoof", brief: "No auth" }),
      }),
    )
    expect(unauth.status).toBe(401)

    const created = await gateway(
      new Request(`https://app.bwf.example/api/tenants/${tenant.id}/projects`, {
        method: "POST",
        headers: { authorization: "Bearer tok_alice", "content-type": "application/json" },
        body: JSON.stringify({ name: "Threads", slug: "threads" }),
      }),
    )
    expect(created.status).toBe(200)
    const project = decodeProject(await created.json())
    const path = `/projects/${project.id}/threads`
    const base = `/t/${tenant.id}/social${path}`
    const before = socialForwarded.length

    // Authenticated requests strip spoofed x-bwf-* headers and forward all 4 thread lifecycle routes.
    const routes: Array<{ readonly path: string; readonly body?: unknown }> = [
      { path: base, body: { title: "Ship UI", brief: "Wire buttons" } },
      { path: `${base}/ses_1/steer`, body: { note: "Add tests" } },
      { path: `${base}/ses_1/stop` },
      { path: `${base}/ses_1/side-query`, body: { question: "Progress?" } },
    ]
    for (const item of routes) {
      const res = await gateway(
        new Request(`https://app.bwf.example${item.path}`, {
          method: "POST",
          headers: {
            authorization: "Bearer tok_alice",
            "content-type": "application/json",
            "x-bwf-user-id": "usr_spoofed",
            "x-bwf-tenant-role": "viewer",
          },
          body: item.body ? JSON.stringify(item.body) : undefined,
        }),
      )
      expect(res.status).toBe(200)
    }

    expect(socialForwarded.slice(before)).toEqual([
      {
        method: "POST",
        path,
        userID: "usr_alice1",
        role: "owner",
        body: { title: "Ship UI", brief: "Wire buttons" },
      },
      {
        method: "POST",
        path: `${path}/ses_1/steer`,
        userID: "usr_alice1",
        role: "owner",
        body: { note: "Add tests" },
      },
      {
        method: "POST",
        path: `${path}/ses_1/stop`,
        userID: "usr_alice1",
        role: "owner",
        body: undefined,
      },
      {
        method: "POST",
        path: `${path}/ses_1/side-query`,
        userID: "usr_alice1",
        role: "owner",
        body: { question: "Progress?" },
      },
    ])

    await Effect.runPromise(Scope.close(scope, Exit.void))
  })

  test("verifies GitHub pull_request webhook HMAC signature and syncs PR state to matching projects", async () => {
    const store = await Effect.runPromise(MemoryControlPlaneStore.layer().pipe(Layer.build, Effect.scoped)).then(
      (ctx) => Context.get(ctx, ControlPlaneStore.Service),
    )
    const tenantID = Tenant.ID.create()
    const projectID = Project.ID.create()
    await Effect.runPromise(
      store.createProject({
        id: projectID,
        tenantID,
        slug: Slug.make("launch-pad"),
        name: "Launch Pad",
        repo: GitHub.RepositoryName.make("acme/launchpad"),
        now: 100,
      }),
    )

    const forwarded: Array<{ readonly tenantID: string; readonly path: string; readonly body: unknown }> = []
    const secret = "whsec_test_secret"
    const payload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/launchpad" },
      pull_request: {
        html_url: "https://github.com/acme/launchpad/pull/214",
        state: "closed",
        merged: true,
        draft: false,
        head: { ref: "bwf/thd_14" },
      },
    })

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)))
    const signature = `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`

    // Rejects invalid signature.
    const bad = await handleGitHubWebhook({
      request: new Request("https://app.bwf.test/api/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-hub-signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000",
        },
        body: payload,
      }),
      secret,
      store,
      forwardSocial: async () => new Response("ok"),
    })
    expect(bad.status).toBe(401)

    // Accepts valid signature and syncs merged PR to matching project's TenantSocialDO.
    const ok = await handleGitHubWebhook({
      request: new Request("https://app.bwf.test/api/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-hub-signature-256": signature,
        },
        body: payload,
      }),
      secret,
      store,
      forwardSocial: async (tid, req) => {
        forwarded.push({ tenantID: tid, path: new URL(req.url).pathname, body: await req.json() })
        return Response.json({ ok: true })
      },
    })
    expect(ok.status).toBe(200)
    expect(forwarded).toEqual([
      {
        tenantID,
        path: "/__bwf_internal__/board/sync-pr",
        body: {
          projectID,
          branch: "bwf/thd_14",
          prURL: "https://github.com/acme/launchpad/pull/214",
          prState: "merged",
        },
      },
    ])
  })
})
