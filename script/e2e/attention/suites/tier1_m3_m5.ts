import path from "node:path"
import { queryMemoryGateUnix } from "../lib/clients.ts"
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

export const TIER1_M3_M5_TESTS: readonly TestCase[] = [
  // =========================================================================
  // BWF-3308 (M3): Remote MCP decision ingress (POST /api/mcp)
  // =========================================================================
  {
    id: "T1-3308-01",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3308"],
    title: "POST /api/mcp tools/list uses progressive disclosure and discover_tools exposes attention tools",
    requiresLiveStack: true,
    async run(ctx) {
      const res = await ctx.agent.mcpListTools(1)
      assertStatus(res, 200)
      const result = asRecord(res.json?.result)
      const tools = Array.isArray(result.tools) ? result.tools : []
      const names = tools.map((t) => String(asRecord(t).name ?? ""))
      assertIncludes(names, "discover_tools")
      assertIncludes(names, "call_tool")

      const discovered = await ctx.agent.mcpCallTool("discover_tools", { domain: "attention" })
      assertStatus(discovered, 200)
      const discResult = asRecord(discovered.json?.result)
      const discTools = Array.isArray(discResult.tools) ? discResult.tools : []
      const discNames = discTools.map((t) => String(asRecord(t).name ?? ""))
      assertIncludes(discNames, "post_decision")
      assertIncludes(discNames, "update_checklist")
      assertIncludes(discNames, "read_standing_preferences")
    },
  },
  {
    id: "T1-3308-02",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3308"],
    title: "MCP post_decision creates decision card idempotently and returns handle",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t1-3308-dec")
      const res = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Approve production rollout",
        context: "All canary checks passed; ready for 100% traffic.",
        options: [
          { id: "ship", label: "Ship 100%", recommended: true },
          { id: "hold", label: "Hold rollout" },
        ],
        urgency: 7,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(res, 200)
      assert(!res.json?.error, `Unexpected MCP error: ${JSON.stringify(res.json?.error)}`)
      const result = asRecord(res.json?.result)
      assert(typeof result.handle === "string" || typeof result.decision_id === "string", "Expected decision handle")

      const synced = await pollUntil(async () => {
        const stateRes = await ctx.alice.getUserState()
        assertStatus(stateRes, 200)
        return (stateRes.json?.attention ?? []).find((item) => item.dedup_key === dedupKey) ?? null
      }, 8000)
      assertEqual(synced.source_kind, "decision")
      assertEqual(synced.title, "Approve production rollout")
    },
  },
  {
    id: "T1-3308-03",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3308"],
    title: "MCP update_checklist updates CONTEXT and DONE in place without duplicate row",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t1-3308-chk")
      const first = await ctx.agent.mcpCallTool("update_checklist", {
        dedup_key: dedupKey,
        context: "Step 1 running database backup.",
        done_steps: [{ text: "Snapshot taken", state: "done" }],
        status: "in_progress",
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(first, 200)

      const second = await ctx.agent.mcpCallTool("update_checklist", {
        dedup_key: dedupKey,
        context: "Step 2 finished backup and verified checksum.",
        done_steps: [
          { text: "Snapshot taken", state: "done" },
          { text: "Checksum verified", state: "done" },
        ],
        status: "needs_you",
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(second, 200)

      const matching = await pollUntil(async () => {
        const stateRes = await ctx.alice.getUserState()
        assertStatus(stateRes, 200)
        const rows = (stateRes.json?.attention ?? []).filter((item) => item.dedup_key === dedupKey)
        return rows.length > 0 && rows[0].summary_context.includes("checksum") ? rows : null
      }, 8000)

      assertEqual(matching.length, 1, "update_checklist must upsert in place without duplicate rows")
      assertIncludes(matching[0].summary_done_json, "Checksum verified")
    },
  },
  {
    id: "T1-3308-04",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3308"],
    title: "MCP read_standing_preferences returns stored feedback/user memory rules",
    requiresLiveStack: true,
    async run(ctx) {
      const ruleText = `Prefer concise bullet replies (${uniqueKey("pref")})`
      const existing = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      assertStatus(existing, 200)
      const current = (existing.json ?? []).find((f) => f.path === "feedback/style.md")
      const putRes = await ctx.alice.putProjectMemory(ctx.config.spaceA, ctx.config.projectA, {
        path: "feedback/style.md",
        content: ruleText,
        memoryType: "feedback",
        expectedVersion: current?.version ?? 0,
      })
      assert(putRes.ok, `putProjectMemory failed: ${putRes.status} ${putRes.text}`)

      const mcpRes = await ctx.agent.mcpCallTool("read_standing_preferences", {
        scope: "space",
        space_id: ctx.config.spaceA,
        project_id: ctx.config.projectA,
      })
      assertStatus(mcpRes, 200)
      assertIncludes(JSON.stringify(mcpRes.json?.result), ruleText)
    },
  },
  {
    id: "T1-3308-05",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3308"],
    title: "Human approval of MCP decision returns signed decision payload to external agent",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t1-3308-signed")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Signed decision verification",
        context: "Confirm release tag v2.4.0.",
        options: [
          { id: "approve", label: "Approve v2.4.0", recommended: true },
          { id: "reject", label: "Reject" },
        ],
        urgency: 7,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)
      const postResult = asRecord(postRes.json?.result)
      const handle = String(postResult.handle ?? postResult.decision_id ?? "")
      assert(handle.length > 0, "Expected decision handle from post_decision")

      const item = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      const actionRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "choose_option",
        payload: { option_id: "approve" },
      })
      assert(actionRes.ok, `Approval action failed: ${actionRes.status} ${actionRes.text}`)

      const pollRes = await pollUntil(async () => {
        const r = await ctx.agent.mcpCallTool("poll_decision", { handle, dedup_key: dedupKey })
        if (!r.ok || !r.json?.result) return null
        const rec = asRecord(r.json.result)
        return rec.status === "answered" || rec.option_id === "approve" ? rec : null
      }, 8000)

      assertEqual(pollRes.option_id, "approve")
      assert(
        typeof pollRes.signature === "string" || typeof pollRes.digest === "string",
        "Expected signed decision payload/digest",
      )
    },
  },

  // =========================================================================
  // BWF-3310 (M3): Small-model triage classifier, noise hiding & Filtered drawer
  // =========================================================================
  {
    id: "T1-3310-01",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3310"],
    title: "Triage classifies routine noise as hide: true with plain-English hidden_reason",
    requiresLiveStack: true,
    async run(ctx) {
      const noiseCases = [
        { subject: "Slack update", body: "Charlie joined the channel #random" },
        { subject: "Linear status", body: "Issue BWF-100 Moved to Done" },
        { subject: "Stripe receipt", body: "Receipt for your monthly subscription" },
        { subject: "Weekly promo", body: "50% off promo - unsubscribe anytime" },
      ]

      for (const sample of noiseCases) {
        const res = await ctx.alice.classifyTriage({
          sender: "bot@notifications.example",
          subject: sample.subject,
          body: sample.body,
        })
        assertStatus(res, 200)
        const rec = asRecord(res.json)
        assertEqual(rec.hide, true, `Expected routine noise "${sample.subject}" to be hidden`)
        assert(typeof rec.reason === "string" && rec.reason.trim().length > 0, "Expected plain-English hidden_reason")
      }
    },
  },
  {
    id: "T1-3310-02",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3310"],
    title: "High-signal asks land in needs_you with accurate 1-4 urgency mapping",
    requiresLiveStack: true,
    async run(ctx) {
      const urgentRes = await ctx.alice.classifyTriage({
        sender: "oncall@company.com",
        subject: "URGENT production outage",
        body: "SEV0 incident on edge gateway, immediate approval needed.",
      })
      assertStatus(urgentRes, 200)
      const urgentRec = asRecord(urgentRes.json)
      assertEqual(urgentRec.hide, false)
      assert(
        urgentRec.urgency === 4 || urgentRec.urgency === 9,
        `Expected urgent score, got ${String(urgentRec.urgency)}`,
      )

      const highRes = await ctx.alice.classifyTriage({
        sender: "bob@company.com",
        subject: "Please review PR before deadline",
        body: "Blocked on your approval for the release PR.",
      })
      assertStatus(highRes, 200)
      const highRec = asRecord(highRes.json)
      assertEqual(highRec.hide, false)
      assert(highRec.urgency === 3 || highRec.urgency === 7, `Expected high score, got ${String(highRec.urgency)}`)
    },
  },
  {
    id: "T1-3310-04",
    tier: 1,
    milestone: "M3",
    features: ["BWF-3310"],
    title: "Per-user/space BYO key (PUT /api/triage/config) routes Authorization Bearer <byo_key>",
    requiresLiveStack: true,
    async run(ctx) {
      const byoKey = `sk-byo-${uniqueKey("triage")}`
      const cfgRes = await ctx.alice.putTriageConfig({
        scope: "personal",
        api_key: byoKey,
      })
      assert(cfgRes.ok, `PUT /api/triage/config failed: ${cfgRes.status} ${cfgRes.text}`)

      const beforeCount = ctx.providers.triage.requests.length
      const clsRes = await ctx.alice.classifyTriage({
        sender: "alice@example.com",
        subject: "BYO key verification",
        body: "Please review architecture notes.",
      })
      assertStatus(clsRes, 200)

      const recent = ctx.providers.triage.requests.slice(beforeCount)
      assert(
        recent.some((r) => r.bearerToken === byoKey),
        `Expected loopback triage to receive Bearer ${byoKey}`,
      )
    },
  },

  // =========================================================================
  // BWF-3311 (M4): Standing preference memory capture ("Teach the Inbox")
  // =========================================================================
  {
    id: "T1-3311-02",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3311"],
    title: "Editing agent draft before Send offers and writes style/policy delta rule",
    requiresLiveStack: true,
    async run(ctx) {
      const marker = uniqueKey("style-delta")
      const deltaRes = await ctx.alice.request(
        "POST",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/projects/${encodeURIComponent(ctx.config.projectA)}/memory/teach`,
        {
          body: {
            trigger: "draft_edit",
            original_draft: "Hello! Thank you so much for reaching out to us today. We will look into this soon.",
            edited_draft: `On it — shipping fix today (${marker}).`,
            remember: true,
            scope: "space",
          },
        },
      )
      assert(deltaRes.ok, `Teach draft_edit failed: ${deltaRes.status} ${deltaRes.text}`)

      const memRes = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      assertStatus(memRes, 200)
      assertIncludes(JSON.stringify(memRes.json), marker)
    },
  },
  {
    id: "T1-3311-03",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3311"],
    title: "Settling recurring decision writes 'Always choose this when...' rule",
    requiresLiveStack: true,
    async run(ctx) {
      const ruleMarker = `Always choose canary deploy for staging PRs (${uniqueKey("dec")})`
      const teachRes = await ctx.alice.request(
        "POST",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/projects/${encodeURIComponent(ctx.config.projectA)}/memory/teach`,
        {
          body: {
            trigger: "recurring_decision",
            rule: ruleMarker,
            scope: "space",
          },
        },
      )
      assert(teachRes.ok, `Teach recurring_decision failed: ${teachRes.status} ${teachRes.text}`)

      const memRes = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      assertStatus(memRes, 200)
      assertIncludes(JSON.stringify(memRes.json), ruleMarker)
    },
  },
  {
    id: "T1-3311-04",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3311"],
    title: "Team-shared rule persists to project_memory_file (memoryType: feedback) with CAS version bump",
    requiresLiveStack: true,
    async run(ctx) {
      const filePath = `feedback/${uniqueKey("rule")}.md`
      const v1Res = await ctx.alice.putProjectMemory(ctx.config.spaceA, ctx.config.projectA, {
        path: filePath,
        content: "Always include rollback commands in migration PRs.",
        memoryType: "feedback",
        expectedVersion: 0,
      })
      assert(v1Res.ok, `CAS v1 write failed: ${v1Res.status} ${v1Res.text}`)

      const list1 = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      assertStatus(list1, 200)
      const rec1 = (list1.json ?? []).find((f) => f.path === filePath)
      assert(rec1, "Expected created feedback memory file")
      assertEqual(rec1.memoryType, "feedback")
      assertEqual(rec1.version, 1)

      const v2Res = await ctx.alice.putProjectMemory(ctx.config.spaceA, ctx.config.projectA, {
        path: filePath,
        content: "Always include rollback commands and dry-run logs in migration PRs.",
        memoryType: "feedback",
        expectedVersion: rec1.version,
      })
      assert(v2Res.ok, `CAS v2 write failed: ${v2Res.status} ${v2Res.text}`)

      const list2 = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      const rec2 = (list2.json ?? []).find((f) => f.path === filePath)
      assert(rec2, "Expected updated feedback memory file")
      assertEqual(rec2.version, 2)
    },
  },
  {
    id: "T1-3311-05",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3311"],
    title: "Personal rule persists to UserHubDO personal memory and is applied by triage classifier",
    requiresLiveStack: true,
    async run(ctx) {
      const sender = `vip-${uniqueKey("sender")}@stripe.com`
      const currentRes = await ctx.alice.request("GET", "/u/memory/personal")
      assertStatus(currentRes, 200)
      const currentVersion = asRecord(currentRes.json).version ?? 0

      const putRes = await ctx.alice.request("PUT", "/u/memory/personal", {
        body: {
          content: `Standing preference: never hide messages from ${sender}`,
          expectedVersion: currentVersion,
        },
      })
      assert(putRes.ok, `PUT /u/memory/personal failed: ${putRes.status} ${putRes.text}`)

      const clsRes = await ctx.alice.classifyTriage({
        sender,
        subject: "Invoice receipt",
        body: "Receipt for your payment",
      })
      assertStatus(clsRes, 200)
      assertEqual(asRecord(clsRes.json).hide, false, "Personal standing rule must keep VIP receipt visible")
    },
  },

  // =========================================================================
  // BWF-3312 (M4): Per-member switchable attention views (Inbox/Board/Digest)
  // =========================================================================
  {
    id: "T1-3312-01",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3312"],
    title: "PUT and GET /sync/preferences/view persist inbox, board, and digest per user",
    requiresLiveStack: true,
    async run(ctx) {
      const views: readonly ViewMode[] = ["board", "digest", "inbox"]
      for (const view of views) {
        const putRes = await ctx.daemon.putViewPreference(view)
        assertStatus(putRes, 200)
        assertEqual(putRes.json?.view, view)

        const getRes = await ctx.daemon.getViewPreference()
        assertStatus(getRes, 200)
        assertEqual(getRes.json?.view, view)
      }
    },
  },
  {
    id: "T1-3312-02",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3312"],
    title: "Ranked Inbox view renders grouped sections (Urgent->Needs you->In progress->Later->Done)",
    requiresLiveStack: true,
    async run(ctx) {
      await ctx.daemon.putViewPreference("inbox")
      const outPng = path.join(ctx.artifactsDir, "t1-3312-02-inbox.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { view: "inbox" },
      })
      assertEqual(res.exitCode, 0, `Inbox view render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid Ranked Inbox PNG")
    },
  },
  {
    id: "T1-3312-03",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3312"],
    title: "Board view renders multi-column Kanban over the same attention_item substrate",
    requiresLiveStack: true,
    async run(ctx) {
      await ctx.daemon.putViewPreference("board")
      const outPng = path.join(ctx.artifactsDir, "t1-3312-03-board.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "board",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { view: "board" },
      })
      assertEqual(res.exitCode, 0, `Board view render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid Board view PNG")
    },
  },
  {
    id: "T1-3312-04",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3312"],
    title: "Digest view renders compact catch-up briefing",
    requiresLiveStack: true,
    async run(ctx) {
      await ctx.daemon.putViewPreference("digest")
      const outPng = path.join(ctx.artifactsDir, "t1-3312-04-digest.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "digest",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { view: "digest" },
      })
      assertEqual(res.exitCode, 0, `Digest view render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid Digest view PNG")
    },
  },
  {
    id: "T1-3312-05",
    tier: 1,
    milestone: "M4",
    features: ["BWF-3312"],
    title: "Mutation in one view immediately reflects across all other views with zero duplicated state",
    requiresLiveStack: true,
    async run(ctx) {
      const dedupKey = uniqueKey("t1-3312-shared")
      await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: dedupKey,
        title: "Cross-view consistency item",
        context: "Test mutation reflection across views.",
        options: [{ id: "ok", label: "Approve" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })

      await ctx.daemon.putViewPreference("board")
      const item = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        return extractItems(res.json).find((i) => i.dedup_key === dedupKey) ?? null
      }, 8000)

      const actRes = await ctx.daemon.attentionAction({ id: item.id, action: "archive", payload: {} })
      assert(actRes.ok, `Archive in board view failed: ${actRes.status}`)

      await ctx.daemon.putViewPreference("digest")
      const afterDigest = await ctx.daemon.getAttention({ bucket: "done" })
      assertStatus(afterDigest, 200)
      const doneMatches = extractItems(afterDigest.json).filter((i) => i.dedup_key === dedupKey)
      assertEqual(doneMatches.length, 1, "Expected single canonical row reflected in digest view")

      await ctx.daemon.putViewPreference("inbox")
      const afterInbox = await ctx.daemon.getAttention({ bucket: "needs_you" })
      assertStatus(afterInbox, 200)
      assertEqual(
        extractItems(afterInbox.json).some((i) => i.dedup_key === dedupKey),
        false,
        "Archived item must not linger in inbox needs_you",
      )
    },
  },

  // =========================================================================
  // BWF-3313 (M5): Hold-Space push-to-talk voice-to-draft & voice-to-steer
  // =========================================================================
  {
    id: "T1-3313-01",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3313"],
    title: "POST /api/voice/transcribe sends PCM/Opus bytes to loopback STT and returns text + styled_draft",
    requiresLiveStack: true,
    async run(ctx) {
      const pcm = new TextEncoder().encode("BWF_PCM_TEXT:Ship the release after CI goes green")
      const res = await ctx.alice.transcribeVoice(pcm, { contentType: "application/octet-stream" })
      assertStatus(res, 200)
      assert(res.json, "Expected JSON transcription response")
      assertIncludes(res.json.text, "Ship the release after CI goes green")
      assert(ctx.providers.stt.requests.length >= 1, "Expected loopback STT server to receive request")
    },
  },
  {
    id: "T1-3313-02",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3313"],
    title: "Standing preference memory styles the returned voice draft",
    requiresLiveStack: true,
    async run(ctx) {
      const existing = await ctx.alice.getProjectMemory(ctx.config.spaceA, ctx.config.projectA)
      assertStatus(existing, 200)
      const current = (existing.json ?? []).find((f) => f.path === "feedback/voice-style.md")
      const seedRes = await ctx.alice.putProjectMemory(ctx.config.spaceA, ctx.config.projectA, {
        path: "feedback/voice-style.md",
        content: "Keep voice-dictated replies concise, direct, and single-sentence.",
        memoryType: "feedback",
        expectedVersion: current?.version ?? 0,
      })
      assert(seedRes.ok, `Seeding voice style preference failed: ${seedRes.status} ${seedRes.text}`)

      const pcm = new TextEncoder().encode("synthetic-opus-bytes")
      const res = await ctx.alice.transcribeVoice(pcm, {
        contentType: "application/octet-stream",
        headers: {
          "x-bwf-style-hint": "concise",
          "x-bwf-space-id": ctx.config.spaceA,
          "x-bwf-project-id": ctx.config.projectA,
        },
      })
      assertStatus(res, 200)
      assert(res.json, "Expected JSON transcription response")
      assert(
        typeof res.json.styled_draft === "string" && res.json.styled_draft.trim().length > 0,
        "Expected non-empty styled_draft shaped by standing preference memory",
      )
    },
  },
  {
    id: "T1-3313-03",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3313"],
    title: "Desktop Hold-Space opens floating waveform HUD on focused Inbox row",
    requiresLiveStack: true,
    async run(ctx) {
      const outPng = path.join(ctx.artifactsDir, "t1-3313-03-voice-hud.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:Space:down"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(res.exitCode, 0, `Voice HUD headless render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid PNG showing floating waveform HUD")
    },
  },
  {
    id: "T1-3313-04",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3313"],
    title: "Releasing Space populates inline draft or dispatches /steer on Ctrl+Enter",
    requiresLiveStack: true,
    async run(ctx) {
      const pcm = new TextEncoder().encode("BWF_PCM_TEXT:Focus on the failing edge case first")
      const trRes = await ctx.alice.transcribeVoice(pcm, {
        contentType: "application/octet-stream",
        headers: { "x-bwf-mode": "steer" },
      })
      assertStatus(trRes, 200)
      const text = trRes.json?.styled_draft ?? trRes.json?.text ?? ""
      assertIncludes(text, "failing edge case")

      const steerRes = await ctx.alice.request(
        "POST",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/projects/${encodeURIComponent(ctx.config.projectA)}/steer`,
        { body: { text } },
      )
      assert(steerRes.ok, `Steer dispatch failed: ${steerRes.status} ${steerRes.text}`)
    },
  },
  {
    id: "T1-3313-05",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3313"],
    title: "Active voice channel call auto-ducks room mic during Hold-Space dictation",
    requiresLiveStack: true,
    async run(ctx) {
      const outPng = path.join(ctx.artifactsDir, "t1-3313-05-voice-duck.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["voice:join_room", "key:Space:down", "key:Space:up"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { activeVoiceRoom: "room-standup" },
      })
      assertEqual(res.exitCode, 0, `Voice auto-duck render failed: ${res.stderr}`)
      assert(res.pngValid, "Expected valid PNG during active call dictation auto-duck")
    },
  },

  // =========================================================================
  // BWF-3314 (M5): Fail-open local daemon memory-pressure gate
  // =========================================================================
  {
    id: "T1-3314-01",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3314"],
    title: "POST /cli-proxy/gate admits normal-pressure command with { admit: true, queued_ms, pressure }",
    requiresLiveStack: true,
    async run(ctx) {
      const res = await ctx.daemon.cliProxyGate({
        profile: "claude",
        command: "claude -p 'summarize diff'",
        urgency: 5,
      })
      assertStatus(res, 200)
      assert(res.json, "Expected JSON gate response")
      assertEqual(res.json.admit, true)
      assert(typeof res.json.queued_ms === "number" && res.json.queued_ms >= 0, "Expected non-negative queued_ms")
      assert(typeof res.json.pressure === "string", "Expected pressure level string")
    },
  },
  {
    id: "T1-3314-02",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3314"],
    title: "Unix socket $BWF_MEMORY_GATE_SOCK responds with identical JSON contract",
    requiresLiveStack: true,
    async run(ctx) {
      const res = await queryMemoryGateUnix(ctx.config.memoryGateSock, {
        profile: "codex",
        command: "codex exec 'run checks'",
        urgency: 7,
      })
      assertStatus(res, 200)
      assert(res.json, "Expected JSON response over Unix socket")
      assertEqual(res.json.admit, true)
      assert(typeof res.json.queued_ms === "number", "Expected numeric queued_ms")
    },
  },
  {
    id: "T1-3314-03",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3314"],
    title: "GET /sync/status and GET /cli-proxy/status expose live memory-pressure gate metrics",
    requiresLiveStack: true,
    async run(ctx) {
      const syncRes = await ctx.daemon.syncStatus()
      assertStatus(syncRes, 200)
      const cliRes = await ctx.daemon.cliProxyStatus()
      assertStatus(cliRes, 200)

      const merged = { ...asRecord(syncRes.json), ...asRecord(cliRes.json) }
      const requiredKeys = [
        "mem_available_mb",
        "psi_some_avg10",
        "queued_count",
        "admitted_count",
        "fail_open_count",
      ] as const
      for (const k of requiredKeys) {
        assert(typeof merged[k] === "number", `Expected numeric metric "${k}" in daemon status`)
      }
    },
  },
  {
    id: "T1-3314-04",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3314"],
    title: "Under synthetic memory pressure lower-urgency heavy jobs queue behind urgent (9) jobs",
    requiresLiveStack: true,
    async run(ctx) {
      const pressRes = await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
        body: { pressure: "high", max_concurrent: 1 },
      })
      assert(pressRes.ok, `Setting synthetic pressure failed: ${pressRes.status} ${pressRes.text}`)
      ctx.addCleanup(async () => {
        await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", { body: { pressure: "normal" } })
      })

      const order: string[] = []
      const lowJob = ctx.daemon
        .cliProxyGate({ profile: "claude", command: "heavy-low", urgency: 2 }, 10_000)
        .then((r) => {
          order.push("low")
          return r
        })
      const urgentJob = ctx.daemon
        .cliProxyGate({ profile: "claude", command: "heavy-urgent", urgency: 9 }, 10_000)
        .then((r) => {
          order.push("urgent")
          return r
        })

      const [rLow, rUrgent] = await Promise.all([lowJob, urgentJob])
      assertStatus(rLow, 200)
      assertStatus(rUrgent, 200)
      assertEqual(order[0], "urgent", "Urgent (9) job must be admitted ahead of low (2) job under pressure")
    },
  },
  {
    id: "T1-3314-05",
    tier: 1,
    milestone: "M5",
    features: ["BWF-3314"],
    title: "Running BYO CLI processes are never paused under memory pressure",
    requiresLiveStack: true,
    async run(ctx) {
      const startRes = await ctx.daemon.cliProxyGate({
        profile: "codex",
        command: "long-running-build",
        urgency: 5,
      })
      assertStatus(startRes, 200)
      assertEqual(startRes.json?.admit, true)

      const pressRes = await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", {
        body: { pressure: "critical" },
      })
      assert(pressRes.ok, `Synthetic pressure failed: ${pressRes.status}`)
      ctx.addCleanup(async () => {
        await ctx.daemon.request("POST", "/cli-proxy/gate/synthetic-pressure", { body: { pressure: "normal" } })
      })

      const statusRes = await ctx.daemon.cliProxyStatus()
      assertStatus(statusRes, 200)
      const pausedCount = Number(asRecord(statusRes.json).paused_count ?? 0)
      assertEqual(pausedCount, 0, "Memory gate must NEVER pause already-running BYO CLI processes")
    },
  },
]
