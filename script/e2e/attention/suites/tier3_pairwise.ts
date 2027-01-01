import path from "node:path"
import { UserHubWsClient } from "../lib/clients.ts"
import { runDesktopHeadless } from "../lib/desktop.ts"
import { assert, assertEqual, assertIncludes, assertStatus, pollUntil } from "../lib/harness.ts"
import type { TestCase } from "../lib/harness.ts"
import { asRecord } from "../lib/types.ts"
import type { AttentionItem, ViewMode } from "../lib/types.ts"

function uniqueKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
}

function extractItems(body: AttentionItem[] | { items: AttentionItem[] } | null): AttentionItem[] {
  if (!body) return []
  if (Array.isArray(body)) return body
  return Array.isArray(body.items) ? body.items : []
}

export const TIER3_PAIRWISE_TESTS: readonly TestCase[] = [
  {
    id: "T3-01",
    tier: 3,
    milestone: "M3",
    features: ["BWF-3308", "BWF-3310", "BWF-3302", "BWF-3304"],
    title: "MCP post_decision -> Triage classifier -> UserHubDO -> daemon SQLite -> Desktop Inbox",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t3-01-chain")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "URGENT production rollback approval",
        context: "Error rate spiked to 8% after deploy; rollback ready.",
        options: [
          { id: "rollback", label: "Rollback now", recommended: true },
          { id: "hold", label: "Investigate" },
        ],
        urgency: 9,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)

      const daemonItem = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        return extractItems(res.json).find((i) => i.dedup_key === dedupKey) ?? null
      }, 10_000)

      assertEqual(daemonItem.hidden, false)
      assertEqual(daemonItem.urgency, 9)

      const outPng = path.join(ctx.artifactsDir, "t3-01-mcp-desktop.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Desktop render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid, "Expected valid PNG rendering triaged MCP decision")
    },
  },
  {
    id: "T3-02",
    tier: 3,
    milestone: "M2",
    features: ["BWF-3307", "BWF-3303", "BWF-3302"],
    title: "Handoff H -> +1 teammate boost -> recipient UserHubDO WebSocket push",
    requiresLiveStack: true,
    async run(ctx) {
      const bobWs = await UserHubWsClient.connect(ctx.config.gatewayUrl, ctx.config.tokenBob)
      ctx.addCleanup(() => bobWs.close())

      const dedupKey = uniqueKey("t3-02-handoff")
      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Handoff chain test",
        context: "Medium priority item handed off from Alice to Bob.",
        options: [{ id: "ok", label: "Approve" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })

      const aliceItem = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      const handoffRes = await ctx.alice.handoffAttention(ctx.config.spaceA, aliceItem.id, {
        target_user_id: ctx.config.userIdBob,
        draft_text: "Bob can you approve this?",
      })
      assert(handoffRes.ok, `Handoff failed: ${handoffRes.status} ${handoffRes.text}`)

      const ev = await bobWs.waitForEvent((event) => {
        if (event.payload.type !== "attention.upserted") return false
        return asRecord(event.payload.item).dedup_key === dedupKey
      }, 8000)
      assertEqual(asRecord(ev.payload.item).urgency, 7, "Handoff must deliver +1 boosted urgency (7) over WS")
    },
  },
  {
    id: "T3-04",
    tier: 3,
    milestone: "M5",
    features: ["BWF-3313", "BWF-3306"],
    title: "Voice Hold-Space -> active call auto-duck -> draft -> 10s undo window",
    requiresLiveStack: true,
    async run(ctx) {
      const pcm = new TextEncoder().encode("BWF_PCM_TEXT:Approved, please deploy after lunch")
      const trRes = await ctx.alice.transcribeVoice(pcm, {
        contentType: "application/octet-stream",
        headers: { "x-bwf-active-voice-call": "true" },
      })
      assertStatus(trRes, 200)
      const draft = trRes.json?.styled_draft ?? trRes.json?.text ?? ""
      assertIncludes(draft, "deploy after lunch")

      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: draft },
        draft_text: draft,
      })
      assert(schedRes.ok && schedRes.json, `Schedule voice draft failed: ${schedRes.status}`)

      const cancelRes = await ctx.alice.cancelOutbound(ctx.config.spaceA, schedRes.json.id)
      assertStatus(cancelRes, 200)
      assertEqual(cancelRes.json?.restored_draft, draft)
    },
  },
  {
    id: "T3-05",
    tier: 3,
    milestone: "M4",
    features: ["BWF-3312", "BWF-3305", "BWF-3302"],
    title: "View switcher (Inbox/Board/Digest) stays in sync with live 1-key keyboard mutations and UserHubDO",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t3-05-view-keys")
      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Multi-view 1-key mutation target",
        context: "Snooze from Board view, verify in Digest and UserHubDO.",
        options: [{ id: "ok", label: "Proceed" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })

      await ctx.daemon.putViewPreference("board")
      const item = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        return extractItems(res.json).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      const snoozeRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "snooze",
        payload: { shortcut_key: "L", snoozed_until: Date.now() + 3_600_000 },
      })
      assert(snoozeRes.ok, `Snooze failed: ${snoozeRes.status}`)

      await ctx.daemon.putViewPreference("digest")
      const hubSynced = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const found = (res.json?.attention ?? []).find((i) => i.id === item.id)
        return found && found.bucket === "later" ? found : null
      }, 8000)
      assertEqual(hubSynced.bucket, "later")
    },
  },
  {
    id: "T3-07",
    tier: 3,
    milestone: "M3",
    features: ["BWF-3303", "BWF-3308"],
    title: "dropPlaces drag reorder combined with incoming urgent (9) MCP decision preemption",
    requiresLiveStack: true,
    async run(ctx) {
      const k1 = uniqueKey("t3-07-a")
      const k2 = uniqueKey("t3-07-b")
      const kUrg = uniqueKey("t3-07-urg")

      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: k1,
        title: "Normal MCP A",
        context: "First card",
        options: [{ id: "ok", label: "OK" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })
      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: k2,
        title: "Normal MCP B",
        context: "Second card",
        options: [{ id: "ok", label: "OK" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })

      const pair = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        const items = extractItems(res.json)
        const a = items.find((i) => i.dedup_key === k1)
        const b = items.find((i) => i.dedup_key === k2)
        return a && b ? { a, b } : null
      }, 8000)

      await ctx.daemon.reorderAttention({ id: pair.b.id, before_id: pair.a.id, after_id: null })

      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: kUrg,
        title: "URGENT MCP escalation",
        context: "Must preempt manually reordered cards.",
        options: [{ id: "act", label: "Act now" }],
        urgency: 9,
        target_space_id: ctx.config.spaceA,
      })

      const ordered = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        const keys = new Set([k1, k2, kUrg])
        const subset = extractItems(res.json).filter((i) => keys.has(i.dedup_key))
        return subset.length === 3 ? subset : null
      }, 8000)

      assertEqual(ordered[0].dedup_key, kUrg, "Urgent MCP decision must preempt manually reordered items")
    },
  },
  {
    id: "T3-10",
    tier: 3,
    milestone: "M5",
    features: ["BWF-3314", "BWF-3303", "BWF-3308"],
    title:
      "Memory-pressure gate orders parallel BYO CLI runs by attention_item.urgency including urgent MCP escalations",
    requiresLiveStack: true,
    async run(ctx) {
      const urgKey = uniqueKey("t3-10-mcp-urg")
      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: urgKey,
        title: "Urgent MCP hotfix build",
        context: "Requires immediate CLI test run.",
        options: [{ id: "run", label: "Run" }],
        urgency: 9,
        target_space_id: ctx.config.spaceA,
      })

      const pressRes = await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
        body: { pressure: "high", max_concurrent: 1 },
      })
      assert(pressRes.ok, `Synthetic pressure failed: ${pressRes.status}`)
      ctx.addCleanup(async () => {
        await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", { body: { pressure: "normal" } })
      })

      const order: string[] = []
      const [lowRes, urgRes] = await Promise.all([
        ctx.daemon.cliProxyGate({ profile: "claude", command: "bg-refactor", urgency: 2 }, 10_000).then((r) => {
          order.push("low")
          return r
        }),
        ctx.daemon.cliProxyGate({ profile: "claude", command: `hotfix-${urgKey}`, urgency: 9 }, 10_000).then((r) => {
          order.push("urgent")
          return r
        }),
      ])

      assertStatus(lowRes, 200)
      assertStatus(urgRes, 200)
      assertEqual(order[0], "urgent")
    },
  },
  {
    id: "T3-11",
    tier: 3,
    milestone: "M4",
    features: ["BWF-3307", "BWF-3305", "BWF-3312"],
    title: "keysForAgents prompt injection matches live 1-key shortcuts across Inbox, Board, and Digest",
    requiresLiveStack: true,
    async run(ctx) {
      const promptRes = await ctx.alice.request(
        "GET",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/shortcuts/prompt?os=linux`,
      )
      assertStatus(promptRes, 200)
      const prompt = asRecord(promptRes.json).prompt ?? ""
      assertIncludes(prompt, "Ctrl+1")
      assertIncludes(prompt, "E")
      assertIncludes(prompt, "L")

      const dedupKey = uniqueKey("t3-11-shortcut")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Shortcut parity card",
        context: "Verify E archive reflects across Inbox, Board, and Digest.",
        options: [{ id: "ok", label: "Approve" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)

      const item = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        return extractItems(res.json).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      const actRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "archive",
        payload: { shortcut_key: "E" },
      })
      assert(actRes.ok, `1-key E archive failed: ${actRes.status} ${actRes.text}`)

      const views: readonly ViewMode[] = ["inbox", "board", "digest"]
      for (const view of views) {
        const putRes = await ctx.daemon.putViewPreference(view)
        assertStatus(putRes, 200)
        assertEqual(putRes.json?.view, view)

        const doneRes = await ctx.daemon.getAttention({ bucket: "done" })
        assertStatus(doneRes, 200)
        assert(
          extractItems(doneRes.json).some((i) => i.id === item.id),
          `Archived item must be reflected in done bucket while in ${view} view`,
        )
      }
    },
  },
]
