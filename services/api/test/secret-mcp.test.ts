import { describe, expect, test } from "bun:test"
import { SecretVault } from "@bwf/core/secret/service"
import type { SecretActor } from "@bwf/core/secret/service"
import { Tenant } from "@bwf/schema/tenant"
import { User } from "@bwf/schema/user"
import { Schema } from "effect"
import type { UpstreamTargets } from "../src/gateway.js"
import {
  handleAuthenticatedSecretRoute,
  handlePublicSecretRoute,
  handleSecretMcpTool,
  tokenAllowsSecretTool,
} from "../src/secret-routes.js"

const decodeRpcError = Schema.decodeUnknownSync(
  Schema.Struct({ error: Schema.optionalKey(Schema.Struct({ code: Schema.Number })) }),
)
const decodeIntakeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      structuredContent: Schema.Struct({
        token: Schema.String,
        spec: Schema.Struct({ name: Schema.String }),
        elicitation: Schema.Struct({ url: Schema.String }),
      }),
      _meta: Schema.Struct({ ui: Schema.Struct({ resourceUri: Schema.String }) }),
    }),
  }),
)
const decodeSealedIntake = Schema.decodeUnknownSync(
  Schema.Struct({
    metadata: Schema.Struct({ id: Schema.String }),
    verified: Schema.Boolean,
  }),
)
const decodeAppComplete = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      structuredContent: Schema.Struct({
        verified: Schema.Boolean,
        metadata: Schema.Struct({ name: Schema.String }),
      }),
    }),
  }),
)

const bob: SecretActor = {
  userID: User.ID.make("usr_bob0000000000000000000000"),
  email: "bob@bwf.chat",
  tenantID: Tenant.ID.make("ten_demo00000000000000000000"),
}

function makeFixture() {
  const store = SecretVault.makeMemorySecretStore()
  const vault = SecretVault.makeSecretVaultService({ store, kek: { masterKey: "api-test-kek-2026" } })
  let lastSandboxPayload: unknown
  const targets: UpstreamTargets = {
    forwardOpenCode: async () => new Response("ok"),
    forwardSocial: async () => new Response("ok"),
    forwardPreview: async () => new Response("ok"),
    forwardUserHub: async () => new Response("ok"),
    forwardSandbox: async (_key, req) => {
      lastSandboxPayload = await req.json()
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  return { vault, targets, getSandboxPayload: () => lastSandboxPayload }
}

describe("MCP secret tools, scopes, and blind intake HTTP routes", () => {
  test("enforces granular AgentApiToken scopes per secret MCP tool", async () => {
    expect(tokenAllowsSecretTool(["secrets:discover"], "secret_find")).toBe(true)
    expect(tokenAllowsSecretTool(["secrets:discover"], "secret_generate")).toBe(false)
    expect(tokenAllowsSecretTool(["secrets:*"], "secret_rotate")).toBe(true)

    const { vault, targets } = makeFixture()
    const denied = decodeRpcError(
      await (
        await handleSecretMcpTool({
          rpcID: 1,
          toolName: "secret_generate",
          args: { name: "X" },
          actor: bob,
          tokenScopes: ["secrets:discover"],
          vault,
          appDomain: "app.bwf.chat",
          targets,
        })
      ).json(),
    )
    expect(denied.error?.code).toBe(-32003)
  })

  test("serves blind intake HTML with X-Frame-Options DENY and seals secret without LLM visibility", async () => {
    const { vault, targets, getSandboxPayload } = makeFixture()
    const reqRes = decodeIntakeRequest(
      await (
        await handleSecretMcpTool({
          rpcID: 2,
          toolName: "secret_request_input",
          args: {
            name: "RESEND_API_KEY",
            kind: "api_key",
            allowed_hosts: ["api.resend.com"],
            rotation: {
              provider: "resend",
              management_url: "https://resend.com/api-keys",
              strategy: "manual_guided",
              cadence_days: 90,
            },
          },
          actor: bob,
          tokenScopes: ["secrets:*"],
          vault,
          appDomain: "app.bwf.chat",
          targets,
        })
      ).json(),
    )

    expect(reqRes.result._meta.ui.resourceUri).toBe("ui://terces/intake")
    const intakeURL = new URL(reqRes.result.structuredContent.elicitation.url)

    const pageRes = await handlePublicSecretRoute({
      request: new Request(intakeURL.toString()),
      url: intakeURL,
      vault,
    })
    expect(pageRes?.status).toBe(200)
    expect(pageRes?.headers.get("x-frame-options")).toBe("DENY")
    expect(await pageRes?.text()).toContain("RESEND_API_KEY")

    const sealed = decodeSealedIntake(
      await (
        await handlePublicSecretRoute({
          request: new Request(intakeURL.toString(), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: "re_live_secret_xyz" }),
          }),
          url: intakeURL,
          vault,
        })
      )?.json(),
    )
    expect(sealed.verified).toBe(true)

    // Bind into sandbox and verify MCP response omits raw secret bytes.
    const bindRes = await (
      await handleSecretMcpTool({
        rpcID: 3,
        toolName: "secret_bind_sandbox",
        args: { sandbox_key: "chn_1", secret_ids: [sealed.metadata.id] },
        actor: bob,
        tokenScopes: ["secrets:bind"],
        vault,
        appDomain: "app.bwf.chat",
        targets,
      })
    ).text()
    expect(bindRes).not.toContain("re_live_secret_xyz")
    expect(bindRes).toContain("terces_sec_")
    expect(getSandboxPayload()).toBeDefined()
  })

  test("validates inbox webhook secret header on inbound email OTP endpoint", async () => {
    const { vault } = makeFixture()
    const url = new URL("https://app.bwf.chat/api/secrets/inbox/webhook")

    const unauth = await handlePublicSecretRoute({
      request: new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "a@bwf.chat", from: "x@y.com", subject: "Code", text: "123456" }),
      }),
      url,
      vault,
      inboxWebhookSecret: "hook-secret-123",
    })
    expect(unauth?.status).toBe(401)

    const unset = await handlePublicSecretRoute({
      request: new Request(url.toString(), { method: "POST", body: "{}" }),
      url,
      vault,
    })
    expect(unset?.status).toBe(401)

    const auth = await handlePublicSecretRoute({
      request: new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json", "x-bwf-inbox-secret": "hook-secret-123" },
        body: JSON.stringify({ to: "a@bwf.chat", from: "x@y.com", subject: "Code", text: "Code: 654321" }),
      }),
      url,
      vault,
      inboxWebhookSecret: "hook-secret-123",
    })
    expect(auth?.status).toBe(200)
  })

  test("completes blind intake natively through app-only secret_app_complete_intake MCP tool", async () => {
    const { vault, targets } = makeFixture()
    const reqRes = decodeIntakeRequest(
      await (
        await handleSecretMcpTool({
          rpcID: 10,
          toolName: "secret_request_input",
          args: {
            name: "OPENAI_MCP_APP_KEY",
            kind: "api_key",
            allowed_hosts: ["api.openai.com"],
            rotation: {
              provider: "openai",
              management_url: "https://platform.openai.com/api-keys",
              strategy: "manual_guided",
              cadence_days: 90,
            },
          },
          actor: bob,
          tokenScopes: ["secrets:*"],
          vault,
          appDomain: "app.bwf.chat",
          targets,
        })
      ).json(),
    )

    expect(reqRes.result.structuredContent.spec.name).toBe("OPENAI_MCP_APP_KEY")

    const appComplete = decodeAppComplete(
      await (
        await handleSecretMcpTool({
          rpcID: 11,
          toolName: "secret_app_complete_intake",
          args: { token: reqRes.result.structuredContent.token, generate_algorithm: "csprng-256-base64url" },
          actor: bob,
          tokenScopes: ["secrets:*"],
          vault,
          appDomain: "app.bwf.chat",
          targets,
        })
      ).json(),
    )

    expect(appComplete.result.structuredContent.verified).toBe(true)
    expect(appComplete.result.structuredContent.metadata.name).toBe("OPENAI_MCP_APP_KEY")
  })

  test("allows default mcp:attention tokens and proxies shared secrets without exposing secret bytes", async () => {
    expect(tokenAllowsSecretTool(["mcp:attention"], "secret_find")).toBe(true)
    expect(tokenAllowsSecretTool(["mcp:attention"], "secret_bind_sandbox")).toBe(true)

    const { vault } = makeFixture()
    const secretValue = "braid_super_secret_token_value_123"
    const created = await vault.create({
      actor: bob,
      scope: "personal",
      name: "BRAID_AUTH_TOKEN",
      kind: "api_key",
      value: secretValue,
      allowedHosts: ["bwf-braid-gate.buildwithfriends.workers.dev"],
      injection: { mode: "header", name: "Authorization", prefix: "Bearer " },
      rotation: {
        provider: "cloudflare",
        managementURL: "https://dash.cloudflare.com/",
        strategy: "manual_guided",
        cadenceDays: 90,
      },
      shareWithEmails: ["joseph@bwf.chat"],
    })
    expect(created.metadata.name).toBe("BRAID_AUTH_TOKEN")

    const joseph: SecretActor = {
      userID: User.ID.make("usr_joseph000000000000000000"),
      email: "joseph@bwf.chat",
    }

    // Granular scope check on REST proxy route
    const denied = await handleAuthenticatedSecretRoute({
      request: new Request("https://app.bwf.chat/api/secrets/proxy/BRAID_AUTH_TOKEN/landings", { method: "GET" }),
      url: new URL("https://app.bwf.chat/api/secrets/proxy/BRAID_AUTH_TOKEN/landings"),
      actor: joseph,
      vault,
      appDomain: "app.bwf.chat",
      tokenScopes: ["secrets:discover"],
    })
    expect(denied?.status).toBe(403)

    // Proxy injects secret on egress and scrubs leaked bytes from upstream body
    const originalFetch = globalThis.fetch
    let capturedURL = ""
    let capturedAuth = ""
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input)
        capturedURL = req.url
        capturedAuth = req.headers.get("authorization") ?? ""
        return new Response(JSON.stringify({ ok: true, echoed: secretValue }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
      { preconnect: originalFetch.preconnect },
    )

    try {
      const proxied = await handleAuthenticatedSecretRoute({
        request: new Request("https://app.bwf.chat/api/secrets/proxy/BRAID_AUTH_TOKEN/landings?limit=5", {
          method: "GET",
          headers: { authorization: "Bearer bwf_agent_joseph" },
        }),
        url: new URL("https://app.bwf.chat/api/secrets/proxy/BRAID_AUTH_TOKEN/landings?limit=5"),
        actor: joseph,
        vault,
        appDomain: "app.bwf.chat",
        tokenScopes: ["mcp:attention"],
      })
      expect(proxied?.status).toBe(200)
      expect(capturedURL).toBe("https://bwf-braid-gate.buildwithfriends.workers.dev/landings?limit=5")
      expect(capturedAuth).toBe(`Bearer ${secretValue}`)
      const bodyText = await proxied!.text()
      expect(bodyText).not.toContain(secretValue)
      expect(bodyText).toContain("[TERCES_REDACTED]")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
