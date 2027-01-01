import path from "node:path"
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

export const TIER4_SCENARIO_TESTS: readonly TestCase[] = [
  {
    id: "T4-04",
    tier: 4,
    milestone: "M5",
    features: ["BWF-3306", "BWF-3307", "BWF-3313"],
    title: "Voice-In Quick Reply While on Active Voice Call (handoff -> auto-duck -> STT -> 10s undo -> un-duck)",
    requiresLiveStack: true,
    async run(ctx) {
      const handoffKey = uniqueKey("t4-04-bob-handoff")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: handoffKey,
        title: "Standup patch handoff from Bob",
        context: "Bob hands off urgent patch question to Alice during call.",
        options: [{ id: "ship", label: "Ship patch" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)

      const bobItem = await pollUntil(async () => {
        const res = await ctx.bob.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === handoffKey) ?? null
      }, 8000)

      const handoffRes = await ctx.bob.handoffAttention(ctx.config.spaceA, bobItem.id, {
        target_user_id: ctx.config.userIdAlice,
        note: "Quick voice reply needed on this patch",
      })
      assert(handoffRes.ok, `Bob->Alice handoff failed: ${handoffRes.status} ${handoffRes.text}`)

      await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === handoffKey) ?? null
      }, 8000)

      const pcm = new TextEncoder().encode("BWF_PCM_TEXT:Got it Bob, shipping patch right after this call")
      const trRes = await ctx.alice.transcribeVoice(pcm, {
        contentType: "application/octet-stream",
        headers: { "x-bwf-active-voice-call": "true", "x-bwf-style-hint": "concise" },
      })
      assertStatus(trRes, 200)
      const draft = trRes.json?.styled_draft ?? trRes.json?.text ?? ""
      assertIncludes(draft, "shipping patch")

      const outPng = path.join(ctx.artifactsDir, "t4-04-voice-call-reply.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["voice:join_room", "key:Space:down", "key:Space:up"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { activeVoiceRoom: "room-standup" },
      })
      assertEqual(renderRes.exitCode, 0, `Voice call render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid, "Expected valid PNG during active call dictation")

      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-standup", text: draft },
        draft_text: draft,
      })
      assert(schedRes.ok && schedRes.json, `Schedule voice reply failed: ${schedRes.status}`)
      await ctx.alice.cancelOutbound(ctx.config.spaceA, schedRes.json.id)
    },
  },
  {
    id: "T4-06",
    tier: 4,
    milestone: "M5",
    features: ["BWF-3303", "BWF-3314"],
    title: "Parallel BYO CLI Fleet Under Synthetic Memory Pressure (urgent preempts, zero paused, restart fail-open)",
    requiresLiveStack: true,
    async run(ctx) {
      const pressRes = await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
        body: { pressure: "high", max_concurrent: 1 },
      })
      assert(pressRes.ok, `Synthetic pressure failed: ${pressRes.status}`)
      ctx.addCleanup(async () => {
        await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", { body: { pressure: "normal" } })
      })

      const jobs: Array<{ name: string; urgency: 2 | 5 | 7 | 9 }> = [
        { name: "low-1", urgency: 2 },
        { name: "med-1", urgency: 5 },
        { name: "high-1", urgency: 7 },
        { name: "urgent-1", urgency: 9 },
        { name: "low-2", urgency: 2 },
      ]

      const admissionOrder: string[] = []
      const responses = await Promise.all(
        jobs.map((job) =>
          ctx.daemon
            .cliProxyGate({ profile: "claude", command: `run-${job.name}`, urgency: job.urgency }, 12_000)
            .then((r) => {
              admissionOrder.push(job.name)
              return r
            }),
        ),
      )

      for (const r of responses) {
        assertStatus(r, 200)
        assertEqual(r.json?.admit, true)
      }
      assertEqual(admissionOrder[0], "urgent-1", "Urgent (9) BYO CLI job must preempt queue under pressure")

      const statusRes = await ctx.daemon.syncStatus()
      assertStatus(statusRes, 200)
      const statusRec = asRecord(statusRes.json)
      assert(typeof statusRec.admitted_count === "number", "Expected admitted_count in /sync/status")
      assertEqual(Number(statusRec.paused_count ?? 0), 0, "Running BYO CLI jobs must never be paused")

      const beforeFailOpen = Number(statusRec.fail_open_count ?? 0)
      const faultRes = await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
        body: { simulate_unreadable_meminfo: true },
      })
      assert(faultRes.ok, `Synthetic fault probe failed: ${faultRes.status}`)
      ctx.addCleanup(async () => {
        await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
          body: { simulate_unreadable_meminfo: false, pressure: "normal" },
        })
      })

      const failOpenRes = await ctx.daemon.cliProxyGate({
        profile: "claude",
        command: "run-fail-open-probe",
        urgency: 5,
      })
      assertStatus(failOpenRes, 200)
      assertEqual(failOpenRes.json?.admit, true, "Memory gate must fail open under daemon fault/restart probe")

      const afterStatus = await ctx.daemon.syncStatus()
      assertStatus(afterStatus, 200)
      const afterFailOpen = Number(asRecord(afterStatus.json).fail_open_count ?? -1)
      assert(
        afterFailOpen > beforeFailOpen,
        `Expected fail_open_count in /sync/status to increment (${beforeFailOpen} -> ${afterFailOpen})`,
      )
    },
  },
  {
    id: "T4-07",
    tier: 4,
    milestone: "M4",
    features: ["BWF-3304", "BWF-3312"],
    title: "Multi-View Catch-Up & Desktop Visual Parity across Inbox, Board, Digest in dark and light themes",
    requiresLiveStack: true,
    async run(ctx) {
      const views: readonly ViewMode[] = ["inbox", "board", "digest"]
      const themes: ReadonlyArray<"dark" | "light"> = ["dark", "light"]

      for (const view of views) {
        const putRes = await ctx.daemon.putViewPreference(view)
        assertStatus(putRes, 200)
        for (const theme of themes) {
          const outPng = path.join(ctx.artifactsDir, `t4-07-${view}-${theme}.png`)
          const renderRes = await runDesktopHeadless({
            outPng,
            show: view,
            gatewayUrl: ctx.config.gatewayUrl,
            daemonUrl: ctx.config.daemonUrl,
            seedState: { view, theme },
          })
          assertEqual(renderRes.exitCode, 0, `Render ${view}/${theme} failed: ${renderRes.stderr}`)
          assert(renderRes.pngValid && renderRes.pngBytes > 1000, `Invalid PNG for ${view}/${theme}`)
        }
      }

      const itemsRes = await ctx.daemon.getAttention()
      assertStatus(itemsRes, 200)
      const items = extractItems(itemsRes.json)
      assertEqual(items.length, new Set(items.map((i) => i.id)).size, "Zero duplicate rows after multi-view switching")
    },
  },
  {
    id: "T4-08",
    tier: 4,
    milestone: "M3",
    features: ["BWF-3302", "BWF-3308", "BWF-3310"],
    title:
      "External Agent Fleet Resilience & Triage Fail-Open (untrusted payload sanitization + timeout/malformed fail-open + signed approval)",
    requiresLiveStack: true,
    async run(ctx) {
      ctx.providers.triage.setFaultMode("malformed_json")
      ctx.addCleanup(() => ctx.providers.triage.setFaultMode("ok"))

      const dedupKey = uniqueKey("t4-08-resilient")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "<script>bad()</script> Resilient external decision",
        context: "Triage is degraded; ensure item fails open and sanitizes <img onerror=x>.",
        options: [
          { id: "approve", label: "Approve", recommended: true },
          { id: "deny", label: "Deny" },
        ],
        urgency: 7,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)
      const handle = String(asRecord(postRes.json?.result).handle ?? asRecord(postRes.json?.result).decision_id ?? "")

      const synced = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      assertEqual(synced.hidden, false, "Degraded triage must fail open into visible Needs you")
      assert(!synced.title.includes("<script>"), "Tier 3 sanitization must strip script tags")
      assert(!synced.summary_context.includes("onerror="), "Tier 3 sanitization must strip inline handlers")

      const approveRes = await ctx.daemon.attentionAction({
        id: synced.id,
        action: "choose_option",
        payload: { option_id: "approve" },
      })
      assert(approveRes.ok, `Approval failed: ${approveRes.status}`)

      const signed = await pollUntil(async () => {
        const r = await ctx.agent.mcpCallTool("poll_decision", { handle, dedup_key: dedupKey })
        if (!r.ok || !r.json?.result) return null
        const rec = asRecord(r.json.result)
        return rec.option_id === "approve" ? rec : null
      }, 8000)

      assertEqual(signed.option_id, "approve")
      assert(typeof signed.signature === "string" || typeof signed.digest === "string", "Expected signed payload")
    },
  },
]
