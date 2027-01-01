import { describe, expect, test } from "bun:test"
import { Tenant } from "@bwf/schema/tenant"
import { Predicate } from "effect"
import {
  CLI_PROVIDER_SPECS,
  extractLatestUserPrompt,
  formatLoginReply,
  formatPromptForCli,
  makeAgentCliRunnerLanguageModel,
  parseSseChunk,
  routeAgentCliRunnerRequest,
} from "../src/agent-cli-runner-plugin.js"
import type { CliStreamPart } from "../src/agent-cli-runner-plugin.js"

function fakeDurableObjectId(name: string): DurableObjectId {
  return {
    name,
    toString: () => name,
    equals: (other: DurableObjectId) => other.toString() === name,
  }
}

describe("agent-cli-runner plugin helpers", () => {
  test("extractLatestUserPrompt returns latest text user prompt", () => {
    expect(
      extractLatestUserPrompt([
        { role: "system", content: "You are helpful" },
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        {
          role: "user",
          content: [
            { type: "text", text: "second" },
            { type: "text", text: "line" },
          ],
        },
      ]),
    ).toBe("second\nline")
  })

  test("parseSseChunk parses complete frames and retains trailing partial frame", () => {
    const first = parseSseChunk(
      'event: message_update\ndata: {"id":1,"role":"agent","message":"hi"}\n\nevent: status_change\ndata: {"status":',
    )
    expect(first.events).toEqual([{ event: "message_update", data: '{"id":1,"role":"agent","message":"hi"}' }])
    const second = parseSseChunk(`${first.rest}"stable"}\n\n`)
    expect(second.events).toEqual([{ event: "status_change", data: '{"status":"stable"}' }])
    expect(second.rest).toBe("")
  })

  test("makeAgentCliRunnerLanguageModel streams incremental deltas and finishes on done", async () => {
    const posted: Array<string> = []
    const sseBody = [
      'event: delta\ndata: {"text":"Hello"}\n\n',
      'event: delta\ndata: {"text":" world"}\n\n',
      "event: done\ndata: {}\n\n",
    ].join("")

    const stub = {
      fetch: async (request: Request) => {
        const url = new URL(request.url)
        if (url.pathname.endsWith("/stream")) {
          posted.push(await request.text())
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(sseBody))
                controller.close()
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return new Response("not found", { status: 404 })
      },
    }

    const model = makeAgentCliRunnerLanguageModel(CLI_PROVIDER_SPECS[0], stub, "claude-sonnet-4-6")
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: "say hello" }],
    })

    const parts: Array<CliStreamPart> = []
    const reader = stream.getReader()
    while (true) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }

    expect(posted).toEqual(['{"content":"say hello","model":"claude-sonnet-4-6"}'])
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "finish",
    ])
    expect(parts[2]?.type === "text-delta" ? parts[2].delta : undefined).toBe("Hello")
    expect(parts[3]?.type === "text-delta" ? parts[3].delta : undefined).toBe(" world")
  })

  test("routeAgentCliRunnerRequest returns 503 when binding is unset and proxies status when bound", async () => {
    const tenantID = Tenant.ID.make("ten_alpha1")
    const missing = await routeAgentCliRunnerRequest(
      undefined,
      tenantID,
      new Request("https://tenant.internal/api/experimental/agent-cli-runner/status"),
    )
    expect(missing?.status).toBe(503)

    const forwarded: Array<string> = []
    const namespace = {
      idFromName: fakeDurableObjectId,
      get: () => ({
        fetch: async (request: Request) => {
          forwarded.push(new URL(request.url).pathname)
          return Response.json({ profiles: [] })
        },
      }),
    }
    const ok = await routeAgentCliRunnerRequest(
      namespace,
      tenantID,
      new Request("https://tenant.internal/api/experimental/agent-cli-runner/status"),
    )
    expect(ok?.status).toBe(200)
    expect(forwarded).toEqual(["/__bwf_internal__/status"])

    const tunnelRes = await routeAgentCliRunnerRequest(
      namespace,
      tenantID,
      new Request("https://tenant.internal/api/experimental/agent-cli-runner/tunnel", {
        headers: { upgrade: "websocket" },
      }),
    )
    expect(tunnelRes?.status).toBe(200)
    expect(forwarded).toEqual(["/__bwf_internal__/status", "/__bwf_internal__/tunnel"])
  })

  test("status with accounts=active asks about the account in use of each CLI", async () => {
    const asked: Array<string | null> = []
    const namespace = {
      idFromName: fakeDurableObjectId,
      get: () => ({
        fetch: async (request: Request) => {
          const account = new URL(request.url).searchParams.get("account")
          asked.push(account)
          if (account === "acc_gone") return new Response("gone", { status: 500 })
          return Response.json({
            profiles: ["claude", "codex", "agy"].map((id) => ({
              id,
              label: id,
              installed: true,
              authenticated: account !== null,
            })),
          })
        },
      }),
    }
    const response = await routeAgentCliRunnerRequest(
      namespace,
      Tenant.ID.make("ten_alpha1"),
      new Request("https://tenant.internal/api/experimental/agent-cli-runner/status?target=container&accounts=active"),
      new Map([
        ["bwf-cli-agy", { accountID: "acc_robin" }],
        ["bwf-cli-codex", { accountID: "acc_gone" }],
      ]),
    )
    expect(asked.sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["acc_gone", "acc_robin", null])
    expect(await response?.json()).toEqual({
      accounts: "active",
      profiles: [
        { id: "claude", label: "claude", installed: true, authenticated: false },
        { id: "codex", label: "codex", installed: true },
        { id: "agy", label: "agy", installed: true, authenticated: true },
      ],
    })
  })

  test("formatLoginReply renders clickable URL for pending login and model picker hint when authenticated", () => {
    const pending = formatLoginReply(CLI_PROVIDER_SPECS[0], {
      status: "pending",
      url: "https://claude.ai/oauth/authorize",
      output: "Visit https://claude.ai/oauth/authorize",
    })
    expect(pending).toContain("https://claude.ai/oauth/authorize")
    expect(pending).toContain("/claude-login <code>")

    const ready = formatLoginReply(CLI_PROVIDER_SPECS[0], {
      status: "authenticated",
      output: "Success",
    })
    expect(ready).toContain("Select **Claude Code (Default)** from the model picker")
  })

  test("formatPromptForCli preserves system prompt, tool calls, and multi-turn conversation history", () => {
    const formatted = formatPromptForCli([
      { role: "system", content: "You are the UI Coordinator." },
      { role: "user", content: "Create a thread using sonnet" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking board overlaps." },
          { type: "tool-call", toolName: "bwf_thread_start", input: { title: "Math" } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolName: "bwf_thread_start", output: { id: "thd_1" } }],
      },
      { role: "user", content: "Have it do some math" },
    ])
    expect(formatted.systemPrompt).toBe("You are the UI Coordinator.")
    expect(formatted.content).toContain("User:\nCreate a thread using sonnet")
    expect(formatted.content).toContain('[tool-call:bwf_thread_start] {"title":"Math"}')
    expect(formatted.content).toContain('[tool:bwf_thread_start] {"id":"thd_1"}')
    expect(formatted.content).toContain("User:\nHave it do some math")
  })

  test("makeAgentCliRunnerLanguageModel uses native CLI default experience without injecting tools", async () => {
    const posted: Array<string> = []
    const sseBody = ['event: delta\ndata: {"text":"Hello from native CLI"}\n\n', "event: done\ndata: {}\n\n"].join("")

    const stub = {
      fetch: async (request: Request) => {
        posted.push(await request.text())
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseBody))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    }

    const model = makeAgentCliRunnerLanguageModel(CLI_PROVIDER_SPECS[0], stub, "claude-opus-5-6")
    const result = await model.doGenerate({
      prompt: [{ role: "user", content: "Create a thread" }],
      tools: [
        {
          type: "function",
          name: "bwf_thread_start",
          description: "Start a thread",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
        },
      ],
    })

    expect(JSON.parse(posted[0])).toEqual({
      content: "Create a thread",
      model: "claude-opus-5-6",
    })
    expect(result.finishReason.unified).toBe("stop")
    expect(result.content).toEqual([{ type: "text", text: "Hello from native CLI" }])
  })

  test("classifies 'authentication failed or timed out' SSE errors as authentication_error", async () => {
    const sseBody = 'event: error\ndata: {"message":"authentication failed or timed out"}\n\n'
    const stub = {
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseBody))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    }

    const agySpec = CLI_PROVIDER_SPECS.find((spec) => spec.profile === "agy")!
    const model = makeAgentCliRunnerLanguageModel(agySpec, stub, "gemini-4-neon")
    const caught = await model
      .doGenerate({ prompt: [{ role: "user", content: "hi" }] })
      .then(() => undefined)
      .catch((error: unknown) => error)

    expect(caught).toBeInstanceOf(Error)
    const code =
      Predicate.hasProperty(caught, "value") &&
      Predicate.hasProperty(caught.value, "code") &&
      typeof caught.value.code === "string"
        ? caught.value.code
        : undefined
    expect(code).toBe("authentication_error")
  })

  test("emits agent.provider.status warning when active account status reports unauthenticated", async () => {
    const warnings: Array<string> = []
    const origWarn = console.warn
    console.warn = (...args: ReadonlyArray<unknown>) => {
      warnings.push(String(args[0] ?? ""))
    }
    try {
      const namespace = {
        idFromName: fakeDurableObjectId,
        get: () => ({
          fetch: async (input: RequestInfo | URL) => {
            const url = new URL(typeof input === "string" ? input : "href" in input ? input.href : input.url)
            const isAccount = url.searchParams.get("account") === "acct_1"
            return Response.json({
              profiles: [
                {
                  id: "agy",
                  label: "Antigravity",
                  installed: true,
                  authenticated: !isAccount,
                  ...(isAccount ? { probeStatus: "timeout", probeMs: 10002 } : null),
                },
              ],
            })
          },
        }),
      }
      const req = new Request(
        "https://ai.internal/api/experimental/agent-cli-runner/status?target=container&accounts=active",
        {
          headers: { traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01" },
        },
      )
      const active = new Map([["bwf-cli-agy", { accountID: "acct_1" }]])
      const res = await routeAgentCliRunnerRequest(namespace, Tenant.ID.make("ten_test"), req, active)
      expect(res?.status).toBe(200)
      expect(warnings.length).toBe(1)
      expect(JSON.parse(warnings[0])).toMatchObject({
        event_name: "agent.provider.status",
        trace_id: "0123456789abcdef0123456789abcdef",
        error_code: "cli_active_account_expired",
        attrs: {
          provider: "agy",
          state: "expired",
          target: "cloud",
          reason: "timeout",
          probe_status: "timeout",
          probe_ms: 10002,
        },
      })
    } finally {
      console.warn = origWarn
    }
  })
})
