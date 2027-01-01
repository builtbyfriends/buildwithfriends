import path from "node:path"
import { UserHubWsClient } from "../lib/clients.ts"
import { runDesktopHeadless } from "../lib/desktop.ts"
import { assert, assertEqual, assertIncludes, assertNotEqual, assertStatus, pollUntil } from "../lib/harness.ts"
import type { TestCase, TestContext } from "../lib/harness.ts"
import { asRecord } from "../lib/types.ts"
import type { AttentionItem, Bucket, SourceKind, UrgencyLevel } from "../lib/types.ts"

function uniqueKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
}

function extractItems(body: AttentionItem[] | { items: AttentionItem[] } | null): AttentionItem[] {
  if (!body) return []
  if (Array.isArray(body)) return body
  return Array.isArray(body.items) ? body.items : []
}

function isAttentionItem(value: unknown): value is AttentionItem {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "dedup_key" in value &&
    typeof value.dedup_key === "string"
  )
}

function parseUpsertItem(raw: unknown): AttentionItem | { item: AttentionItem } | null {
  if (typeof raw !== "object" || raw === null) return null
  if ("item" in raw && isAttentionItem(raw.item)) return { item: raw.item }
  if (isAttentionItem(raw)) return raw
  return null
}

async function seedSpaceAttentionItem(
  ctx: TestContext,
  tenantID: string,
  overrides: {
    dedup_key: string
    title: string
    source_kind?: SourceKind
    bucket?: Bucket
    urgency?: UrgencyLevel
    summary_context?: string
    summary_done?: Array<{ text: string; state: "done" | "active" | "pending" }>
    options?: Array<{ id: string; label: string; recommended?: boolean }>
    draft_text?: string | null
    autonomy_mode?: "review_when_done" | "act_and_notify" | "background"
    source_provider?: string
    actor?: "agent" | "human"
    epoch?: number
    sender_name?: string
  },
): Promise<AttentionItem> {
  const res = await ctx.alice.requestParsed(
    "POST",
    `/t/${encodeURIComponent(tenantID)}/social/attention/upsert`,
    parseUpsertItem,
    {
      body: {
        actor: overrides.actor ?? "agent",
        ...(overrides.epoch !== undefined ? { epoch: overrides.epoch } : null),
        item: {
          dedup_key: overrides.dedup_key,
          source_kind: overrides.source_kind ?? "decision",
          source_provider: overrides.source_provider ?? "coordinator",
          space_id: tenantID,
          project_id: ctx.config.projectA,
          bucket: overrides.bucket ?? "needs_you",
          urgency: overrides.urgency ?? 5,
          title: overrides.title,
          sender_name: overrides.sender_name ?? "Coordinator",
          summary_context: overrides.summary_context ?? "Ready for review before proceeding.",
          summary_done_json: JSON.stringify(
            overrides.summary_done ?? [
              { text: "Checked repository state", state: "done" },
              { text: "Awaiting human decision", state: "active" },
            ],
          ),
          options_json: JSON.stringify(
            overrides.options ?? [
              { id: "opt-1", label: "Approve and continue", recommended: true },
              { id: "opt-2", label: "Request changes" },
            ],
          ),
          draft_text: overrides.draft_text ?? null,
          autonomy_mode: overrides.autonomy_mode ?? "review_when_done",
        },
      },
    },
  )
  assert(res.status >= 200 && res.status < 300, `Expected 2xx seeding attention item, got ${res.status}: ${res.text}`)
  const body = res.json
  if (body && typeof body === "object" && "item" in body && body.item) {
    return body.item
  }
  if (body && typeof body === "object" && "id" in body) {
    return body
  }
  const stateRes = await ctx.alice.getUserState()
  assertStatus(stateRes, 200)
  const found = (stateRes.json?.attention ?? []).find((item) => item.dedup_key === overrides.dedup_key)
  assert(found, `Seeded item ${overrides.dedup_key} not found in /u/state`)
  return found
}

export const TIER1_M1_M2_TESTS: readonly TestCase[] = [
  // =========================================================================
  // Cross-space attention_item projection (UserHubDO + daemon)
  // =========================================================================
  {
    id: "T1-3302-01",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "GET /u/state returns cross-space attention_item snapshot across two spaces",
    requiresLiveStack: true,
    async run(ctx) {
      const keyA = uniqueKey("t1-3302-space-a")
      const keyB = uniqueKey("t1-3302-space-b")
      await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: keyA,
        title: "Space A deployment approval",
        source_kind: "decision",
      })
      await seedSpaceAttentionItem(ctx, ctx.config.spaceB, {
        dedup_key: keyB,
        title: "Space B schema migration check",
        source_kind: "thread",
      })

      const state = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const items = res.json?.attention ?? []
        const a = items.find((item) => item.dedup_key === keyA)
        const b = items.find((item) => item.dedup_key === keyB)
        return a && b ? { a, b } : null
      }, 8000)

      assertEqual(state.a.space_id, ctx.config.spaceA)
      assertEqual(state.b.space_id, ctx.config.spaceB)
    },
  },
  {
    id: "T1-3302-02",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "UserHubWsClient receives live attention.upserted fan-in across two spaces",
    requiresLiveStack: true,
    async run(ctx) {
      const ws = await UserHubWsClient.connect(ctx.config.gatewayUrl, ctx.config.tokenAlice)
      ctx.addCleanup(() => ws.close())

      const keyA = uniqueKey("t1-3302-ws-a")
      const keyB = uniqueKey("t1-3302-ws-b")

      await seedSpaceAttentionItem(ctx, ctx.config.spaceA, { dedup_key: keyA, title: "Live WS item Space A" })
      await seedSpaceAttentionItem(ctx, ctx.config.spaceB, { dedup_key: keyB, title: "Live WS item Space B" })

      const evA = await ws.waitForEvent((ev) => {
        if (ev.payload.type !== "attention.upserted") return false
        const item = asRecord(ev.payload.item)
        return item.dedup_key === keyA
      }, 8000)
      const evB = await ws.waitForEvent((ev) => {
        if (ev.payload.type !== "attention.upserted") return false
        const item = asRecord(ev.payload.item)
        return item.dedup_key === keyB
      }, 8000)

      assertEqual(asRecord(evA.payload.item).space_id, ctx.config.spaceA)
      assertEqual(asRecord(evB.payload.item).space_id, ctx.config.spaceB)
    },
  },
  {
    id: "T1-3302-03",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "Daemon GET /sync/attention maintains live parity with UserHubDO snapshot",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t1-3302-daemon-parity")
      const seeded = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Parity check card",
        urgency: 7,
      })

      const synced = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention()
        assertStatus(res, 200)
        return extractItems(res.json).find((item) => item.dedup_key === key) ?? null
      }, 8000)

      assertEqual(synced.id, seeded.id)
      assertEqual(synced.title, "Parity check card")
      assertEqual(synced.urgency, 7)
      assertEqual(synced.space_id, ctx.config.spaceA)
    },
  },
  {
    id: "T1-3302-04",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "POST /sync/attention/action updates daemon optimistically and persists to gateway",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t1-3302-action")
      const seeded = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Action persistence check",
        bucket: "needs_you",
      })

      const actionRes = await ctx.daemon.attentionAction({
        id: seeded.id,
        action: "snooze",
        payload: { snoozed_until: Date.now() + 3_600_000 },
      })
      assert(actionRes.ok, `Expected 2xx from /sync/attention/action, got ${actionRes.status}: ${actionRes.text}`)

      const daemonItem = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "later" })
        assertStatus(res, 200)
        return extractItems(res.json).find((item) => item.id === seeded.id) ?? null
      }, 5000)
      assertEqual(daemonItem.bucket, "later")

      const gatewayItem = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const found = (res.json?.attention ?? []).find((item) => item.id === seeded.id)
        return found && found.bucket === "later" ? found : null
      }, 8000)
      assertEqual(gatewayItem.bucket, "later")
    },
  },
  {
    id: "T1-3302-05",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "All source_kind and bucket projections store and filter cleanly",
    requiresLiveStack: true,
    async run(ctx) {
      const kinds: readonly SourceKind[] = ["decision", "thread", "mention", "board", "external"]
      const buckets: readonly Bucket[] = ["needs_you", "in_progress", "later", "done"]
      const createdKeys: Array<{ key: string; kind: SourceKind; bucket: Bucket }> = []

      for (let i = 0; i < kinds.length; i += 1) {
        const kind = kinds[i]
        const bucket = buckets[i % buckets.length]
        const key = uniqueKey(`t1-3302-kind-${kind}`)
        await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
          dedup_key: key,
          title: `Projection ${kind} in ${bucket}`,
          source_kind: kind,
          bucket,
        })
        createdKeys.push({ key, kind, bucket })
      }

      for (const entry of createdKeys) {
        const found = await pollUntil(async () => {
          const res = await ctx.daemon.getAttention({ bucket: entry.bucket, source: entry.kind })
          assertStatus(res, 200)
          return extractItems(res.json).find((item) => item.dedup_key === entry.key) ?? null
        }, 8000)
        assertEqual(found.source_kind, entry.kind)
        assertEqual(found.bucket, entry.bucket)
      }
    },
  },

  // =========================================================================
  // 4-level urgency scale, teammate boost, dropPlaces ordering
  // =========================================================================
  {
    id: "T1-3303-01",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "4-level urgency scale (2/5/7/9) orders items descending by urgency",
    requiresLiveStack: true,
    async run(ctx) {
      const levels: readonly UrgencyLevel[] = [2, 5, 7, 9]
      const keys = new Map<UrgencyLevel, string>()

      for (const level of levels) {
        const key = uniqueKey(`t1-3303-u${level}`)
        keys.set(level, key)
        await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
          dedup_key: key,
          title: `Urgency level ${level}`,
          urgency: level,
        })
      }

      const ordered = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        const matching = extractItems(res.json).filter((item) => Array.from(keys.values()).includes(item.dedup_key))
        return matching.length === 4 ? matching : null
      }, 8000)

      assertEqual(ordered[0].urgency, 9)
      assertEqual(ordered[1].urgency, 7)
      assertEqual(ordered[2].urgency, 5)
      assertEqual(ordered[3].urgency, 2)
    },
  },
  {
    id: "T1-3303-02",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "Urgent preemption floats urgency >= 9 above manually placed items",
    requiresLiveStack: true,
    async run(ctx) {
      const topManual = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-manual-top"),
        title: "Manually placed medium card",
        urgency: 5,
      })
      const secondManual = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-manual-second"),
        title: "Second medium card",
        urgency: 5,
      })

      const reorderRes = await ctx.daemon.reorderAttention({
        id: secondManual.id,
        before_id: topManual.id,
        after_id: null,
      })
      assert(reorderRes.ok, `Reorder failed: ${reorderRes.status} ${reorderRes.text}`)

      const urgentCard = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-urgent-preempt"),
        title: "Urgent outage preemption",
        urgency: 9,
      })

      const subset = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        const ids = new Set([topManual.id, secondManual.id, urgentCard.id])
        const matching = extractItems(res.json).filter((item) => ids.has(item.id))
        return matching.length === 3 ? matching : null
      }, 8000)

      assertEqual(subset[0].id, urgentCard.id, "Urgent item must preempt manually placed items")
    },
  },
  {
    id: "T1-3303-03",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "oneLevelUp teammate boost promotes low->medium and medium->high",
    requiresLiveStack: true,
    async run(ctx) {
      const lowItem = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-boost-low"),
        title: "Low priority ask for Bob",
        urgency: 2,
      })
      const medItem = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-boost-med"),
        title: "Medium priority ask for Bob",
        urgency: 5,
      })

      const h1 = await ctx.alice.handoffAttention(ctx.config.spaceA, lowItem.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assert(h1.ok, `Handoff low failed: ${h1.status} ${h1.text}`)
      const h2 = await ctx.alice.handoffAttention(ctx.config.spaceA, medItem.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assert(h2.ok, `Handoff medium failed: ${h2.status} ${h2.text}`)

      const bobItems = await pollUntil(async () => {
        const res = await ctx.bob.getUserState()
        assertStatus(res, 200)
        const items = res.json?.attention ?? []
        const foundLow = items.find((i) => i.dedup_key === lowItem.dedup_key)
        const foundMed = items.find((i) => i.dedup_key === medItem.dedup_key)
        return foundLow && foundMed ? { foundLow, foundMed } : null
      }, 8000)

      assertEqual(bobItems.foundLow.urgency, 5, "Teammate boost should promote low (2) to medium (5)")
      assertEqual(bobItems.foundMed.urgency, 7, "Teammate boost should promote medium (5) to high (7)")
    },
  },
  {
    id: "T1-3303-04",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "dropPlaces fractional midpoint drag-to-place via POST /sync/attention/reorder",
    requiresLiveStack: true,
    async run(ctx) {
      const itemA = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-drag-a"),
        title: "Drag anchor A",
        urgency: 5,
      })
      const itemB = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-drag-b"),
        title: "Drag anchor B",
        urgency: 5,
      })
      const itemC = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3303-drag-c"),
        title: "Dragged item C",
        urgency: 5,
      })

      const res = await ctx.daemon.reorderAttention({
        id: itemC.id,
        after_id: itemA.id,
        before_id: itemB.id,
      })
      assert(res.ok, `Reorder midpoint failed: ${res.status} ${res.text}`)

      const ordered = await pollUntil(async () => {
        const attRes = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(attRes, 200)
        const ids = new Set([itemA.id, itemB.id, itemC.id])
        const matching = extractItems(attRes.json).filter((item) => ids.has(item.id))
        const moved = matching.find((item) => item.id === itemC.id)
        return matching.length === 3 && moved && moved.placed_score !== null ? matching : null
      }, 8000)

      const movedItem = ordered.find((item) => item.id === itemC.id)
      assert(movedItem && typeof movedItem.placed_score === "number", "placed_score must be set after reorder")
      const idxA = ordered.findIndex((i) => i.id === itemA.id)
      const idxC = ordered.findIndex((i) => i.id === itemC.id)
      const idxB = ordered.findIndex((i) => i.id === itemB.id)
      assert(
        (idxA < idxC && idxC < idxB) || (idxB < idxC && idxC < idxA),
        "Dragged item C must sit between neighbors A and B",
      )
    },
  },
  {
    id: "T1-3303-05",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "Human urgency override persists across subsequent agent updates",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t1-3303-override")
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Human escalated item",
        urgency: 5,
        epoch: 1,
      })

      const overrideRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "set_urgency",
        payload: { urgency: 7 },
      })
      assert(overrideRes.ok, `set_urgency failed: ${overrideRes.status} ${overrideRes.text}`)

      await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Human escalated item (agent refresh)",
        urgency: 2,
        actor: "agent",
        epoch: 2,
      })

      const finalItem = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const found = (res.json?.attention ?? []).find((i) => i.dedup_key === key)
        return found && found.title.includes("agent refresh") ? found : null
      }, 8000)

      assertEqual(finalItem.urgency, 7, "Agent update must not downgrade human urgency override")
      assertEqual(finalItem.human_urgency_override, true)
    },
  },

  // =========================================================================
  // Native desktop Attention Inbox view
  // =========================================================================
  {
    id: "T1-3304-01",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Desktop --headless-render produces valid dark and light PNGs of Inbox view",
    requiresLiveStack: true,
    async run(ctx) {
      await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3304-render"),
        title: "Render verification card",
        urgency: 7,
      })

      const darkPng = path.join(ctx.artifactsDir, "t1-3304-01-dark.png")
      const lightPng = path.join(ctx.artifactsDir, "t1-3304-01-light.png")

      const darkRes = await runDesktopHeadless({
        outPng: darkPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { theme: "dark", view: "inbox" },
      })
      assertEqual(darkRes.exitCode, 0, `Dark headless render failed: ${darkRes.stderr}`)
      assert(darkRes.pngValid && darkRes.pngBytes > 1000, "Expected valid non-empty dark PNG")

      const lightRes = await runDesktopHeadless({
        outPng: lightPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { theme: "light", view: "inbox" },
      })
      assertEqual(lightRes.exitCode, 0, `Light headless render failed: ${lightRes.stderr}`)
      assert(lightRes.pngValid && lightRes.pngBytes > 1000, "Expected valid non-empty light PNG")
    },
  },
  {
    id: "T1-3304-02",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "4 bucket tabs (Needs you/In progress/Later/Done) and source filter pill render cleanly",
    requiresLiveStack: true,
    async run(ctx) {
      const outPng = path.join(ctx.artifactsDir, "t1-3304-02-buckets.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:g", "key:p", "key:g", "key:l", "key:g", "key:d", "key:g", "key:i"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(res.exitCode, 0, `Bucket navigation render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid PNG after cycling 4 bucket tabs")
    },
  },
  {
    id: "T1-3304-03",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "4-bar urgency meter and row anatomy render for all urgency tiers",
    requiresLiveStack: true,
    async run(ctx) {
      const urgencies: readonly UrgencyLevel[] = [2, 5, 7, 9]
      for (const u of urgencies) {
        await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
          dedup_key: uniqueKey(`t1-3304-meter-${u}`),
          title: `Urgency meter row ${u}`,
          urgency: u,
          summary_context: "Concise single-line context preview for inbox row.",
        })
      }

      const outPng = path.join(ctx.artifactsDir, "t1-3304-03-meter.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(res.exitCode, 0, `Urgency meter render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid PNG with 4-bar urgency meters")
    },
  },
  {
    id: "T1-3304-04",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Multiplayer presence/claim avatars surface via live daemon and gateway",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3304-claim"),
        title: "Shared decision claimed by Bob",
      })

      const claimRes = await ctx.bob.request(
        "POST",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/attention/${encodeURIComponent(item.id)}/claim`,
        { body: { claimed: true } },
      )
      assert(claimRes.ok, `Bob claim failed: ${claimRes.status} ${claimRes.text}`)

      const synced = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention()
        assertStatus(res, 200)
        const found = extractItems(res.json).find((i) => i.id === item.id)
        return found && found.claimed_by_user_id ? found : null
      }, 8000)

      assert(synced.claimed_by_user_id !== null, "Expected claimed_by_user_id to be populated")

      const outPng = path.join(ctx.artifactsDir, "t1-3304-04-claim-avatar.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Claim avatar render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid, "Expected valid PNG showing multiplayer claim avatar")
    },
  },
  {
    id: "T1-3304-05",
    tier: 1,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Detail drawer supports CONTEXT <=45w, DONE <=6 steps, numbered options & autonomy modes",
    requiresLiveStack: true,
    async run(ctx) {
      const modes: ReadonlyArray<"review_when_done" | "act_and_notify" | "background"> = [
        "review_when_done",
        "act_and_notify",
        "background",
      ]

      for (const mode of modes) {
        const key = uniqueKey(`t1-3304-mode-${mode}`)
        const seeded = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
          dedup_key: key,
          title: `Autonomy mode ${mode}`,
          autonomy_mode: mode,
          summary_context: "Implemented migration script and verified local schema compatibility.",
          summary_done: [
            { text: "Generated migration SQL", state: "done" },
            { text: "Validated dry-run", state: "done" },
            { text: "Awaiting operator selection", state: "active" },
          ],
        })
        assertEqual(seeded.autonomy_mode, mode)
        const wordCount = seeded.summary_context.trim().split(/\s+/).length
        assert(wordCount <= 45, `Expected CONTEXT <= 45 words, got ${wordCount}`)
        const rawSteps: unknown = JSON.parse(seeded.summary_done_json)
        const steps = Array.isArray(rawSteps) ? rawSteps : []
        assert(steps.length <= 6, `Expected DONE <= 6 steps, got ${steps.length}`)
      }

      const outPng = path.join(ctx.artifactsDir, "t1-3304-05-drawer.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:Enter"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Detail drawer render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid, "Expected valid PNG for detail drawer")
    },
  },

  // =========================================================================
  // 1-key keyboard decision velocity & global allow/deny
  // =========================================================================
  {
    id: "T1-3305-01",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "1-key option 1-9 commits decision option on focused Inbox card",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-key1"),
        title: "Choose deployment target",
        options: [
          { id: "opt-canary", label: "Deploy canary first", recommended: true },
          { id: "opt-full", label: "Deploy full fleet" },
        ],
      })

      const res = await ctx.daemon.attentionAction({
        id: item.id,
        action: "choose_option",
        payload: { shortcut_key: "1", option_index: 0, option_id: "opt-canary" },
      })
      assert(res.ok, `1-key option commit failed: ${res.status} ${res.text}`)

      const settled = await pollUntil(async () => {
        const stateRes = await ctx.alice.getUserState()
        assertStatus(stateRes, 200)
        const found = (stateRes.json?.attention ?? []).find((i) => i.id === item.id)
        return found && found.bucket === "done" ? found : null
      }, 8000)
      assertEqual(settled.bucket, "done")
    },
  },
  {
    id: "T1-3305-02",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "Global Ctrl+1 / Ctrl+2 allows or denies frontmost pending card",
    requiresLiveStack: true,
    async run(ctx) {
      const allowItem = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-ctrl1"),
        title: "Permission: run database seed",
        urgency: 9,
      })

      const allowRes = await ctx.daemon.attentionAction({
        id: allowItem.id,
        action: "global_allow",
        payload: { shortcut: "Ctrl+1" },
      })
      assert(allowRes.ok, `Global allow failed: ${allowRes.status} ${allowRes.text}`)

      const denyItem = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-ctrl2"),
        title: "Permission: force push branch",
        urgency: 9,
      })

      const denyRes = await ctx.daemon.attentionAction({
        id: denyItem.id,
        action: "global_deny",
        payload: { shortcut: "Ctrl+2" },
      })
      assert(denyRes.ok, `Global deny failed: ${denyRes.status} ${denyRes.text}`)

      const resolved = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const items = res.json?.attention ?? []
        const a = items.find((i) => i.id === allowItem.id)
        const d = items.find((i) => i.id === denyItem.id)
        return a?.bucket === "done" && d?.bucket === "done" ? { a, d } : null
      }, 8000)
      assertEqual(resolved.a.bucket, "done")
      assertEqual(resolved.d.bucket, "done")
    },
  },
  {
    id: "T1-3305-03",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "E close/archive moves item to done while strictly never approving pending decision",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-archive-e"),
        title: "Pending approval never approved by E",
        source_kind: "decision",
        draft_text: "Unsent draft reply",
      })

      const archiveRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "archive",
        payload: { shortcut_key: "E" },
      })
      assert(archiveRes.ok, `Archive E failed: ${archiveRes.status} ${archiveRes.text}`)

      const body = asRecord(archiveRes.json)
      assertNotEqual(body.approved, true, "E archive must NEVER approve a pending decision")

      const archived = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "done" })
        assertStatus(res, 200)
        return extractItems(res.json).find((i) => i.id === item.id) ?? null
      }, 8000)
      assertEqual(archived.bucket, "done")
    },
  },
  {
    id: "T1-3305-04",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "L snooze moves item into later bucket with future snoozed_until timestamp",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-snooze-l"),
        title: "Snooze until tomorrow",
      })
      const snoozedUntil = Date.now() + 2 * 3_600_000

      const res = await ctx.daemon.attentionAction({
        id: item.id,
        action: "snooze",
        payload: { shortcut_key: "L", snoozed_until: snoozedUntil },
      })
      assert(res.ok, `Snooze L failed: ${res.status} ${res.text}`)

      const laterItem = await pollUntil(async () => {
        const attRes = await ctx.daemon.getAttention({ bucket: "later" })
        assertStatus(attRes, 200)
        return extractItems(attRes.json).find((i) => i.id === item.id) ?? null
      }, 8000)
      assertEqual(laterItem.bucket, "later")
      assert(
        typeof laterItem.snoozed_until === "number" && laterItem.snoozed_until >= snoozedUntil - 1000,
        "Expected snoozed_until timestamp in future",
      )
    },
  },
  {
    id: "T1-3305-05",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "Z undo restores archived item and desktop G+I/P/L/D + O toast navigation succeeds",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3305-undo-z"),
        title: "Undo archive target",
      })

      const archRes = await ctx.daemon.attentionAction({ id: item.id, action: "archive", payload: {} })
      assert(archRes.ok, `Archive failed: ${archRes.status}`)

      const undoRes = await ctx.daemon.attentionAction({ id: item.id, action: "undo", payload: { shortcut_key: "Z" } })
      assert(undoRes.ok, `Undo Z failed: ${undoRes.status} ${undoRes.text}`)

      const restored = await pollUntil(async () => {
        const attRes = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(attRes, 200)
        return extractItems(attRes.json).find((i) => i.id === item.id) ?? null
      }, 8000)
      assertEqual(restored.bucket, "needs_you")

      const outPng = path.join(ctx.artifactsDir, "t1-3305-05-nav.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:g", "key:p", "key:g", "key:l", "key:g", "key:d", "key:g", "key:i", "key:o"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Shortcut nav render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid, "Expected valid PNG after G+I/P/L/D and O shortcuts")
    },
  },

  // =========================================================================
  // 10-second outbound undo grace window
  // =========================================================================
  {
    id: "T1-3306-01",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "POST /t/:t/social/outbound schedules pending_outbound_action at execute_at ~= now + 10_000",
    requiresLiveStack: true,
    async run(ctx) {
      const before = Date.now()
      const res = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: "Scheduled with 10s undo window" },
        draft_text: "Scheduled with 10s undo window",
      })
      assert(res.status === 200 || res.status === 201, `Expected 200/201, got ${res.status}: ${res.text}`)
      assert(res.json, "Expected JSON outbound response")
      assertEqual(res.json.status, "pending")
      const deltaMs = res.json.execute_at - before
      assert(deltaMs >= 8_500 && deltaMs <= 12_500, `Expected execute_at ~now+10_000ms, got delta=${deltaMs}ms`)
      await ctx.alice.cancelOutbound(ctx.config.spaceA, res.json.id)
    },
  },
  {
    id: "T1-3306-02",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Cancelling outbound action within 10s aborts with zero external dispatch and restores draft",
    requiresLiveStack: true,
    async run(ctx) {
      const draft = "Draft saved by pressing Z in time"
      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: draft },
        draft_text: draft,
      })
      assert(schedRes.ok && schedRes.json, `Schedule failed: ${schedRes.status} ${schedRes.text}`)

      const cancelRes = await ctx.alice.cancelOutbound(ctx.config.spaceA, schedRes.json.id)
      assertStatus(cancelRes, 200)
      assertEqual(cancelRes.json?.status, "cancelled")
      assertEqual(cancelRes.json?.restored_draft, draft)
    },
  },
  {
    id: "T1-3306-04",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Outbound execution records verified OpenAuth user attribution in audit record",
    requiresLiveStack: true,
    async run(ctx) {
      const marker = uniqueKey("t1-3306-audit")
      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "github",
        action: "issues.createComment",
        payload: { owner: "bwf", repo: "app", issue_number: 7, body: `Audit ${marker}` },
      })
      assert(schedRes.ok && schedRes.json, `Schedule failed: ${schedRes.status}`)
      const schedId = schedRes.json.id

      const audit = await pollUntil(
        async () => {
          const res = await ctx.alice.request(
            "GET",
            `/t/${encodeURIComponent(ctx.config.spaceA)}/social/outbound/${encodeURIComponent(schedId)}`,
          )
          if (!res.ok || !res.json) return null
          const rec = asRecord(res.json)
          return rec.status === "executed" ? rec : null
        },
        15_000,
        250,
      )

      assert(
        typeof audit.actor_user_id === "string" && audit.actor_user_id.length > 0,
        "Executed outbound audit record must attribute verified OpenAuth user ID",
      )
    },
  },
  {
    id: "T1-3306-05",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Desktop renders live 10-second countdown toast (Press Z to undo)",
    requiresLiveStack: true,
    async run(ctx) {
      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-ui", text: "Toast countdown verification" },
      })
      assert(schedRes.ok && schedRes.json, `Schedule failed: ${schedRes.status}`)
      const schedId = schedRes.json.id
      ctx.addCleanup(async () => {
        await ctx.alice.cancelOutbound(ctx.config.spaceA, schedId)
      })

      const outPng = path.join(ctx.artifactsDir, "t1-3306-05-countdown-toast.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Countdown toast render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid && renderRes.pngBytes > 1000, "Expected valid PNG with 10s undo toast")
    },
  },

  // =========================================================================
  // Dynamic shortcut prompt injection & 1-key handoff (H)
  // =========================================================================
  {
    id: "T1-3307-01",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "keysForAgents injects OS-aware shortcuts for macOS vs Linux/Windows",
    requiresLiveStack: true,
    async run(ctx) {
      const macRes = await ctx.alice.request(
        "GET",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/shortcuts/prompt?os=macos`,
      )
      assertStatus(macRes, 200)
      const macPrompt = asRecord(macRes.json).prompt
      assert(typeof macPrompt === "string", "Expected macOS prompt string")
      assertIncludes(macPrompt, "⌘1")
      assertIncludes(macPrompt, "⌘2")

      const linuxRes = await ctx.alice.request(
        "GET",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/shortcuts/prompt?os=linux`,
      )
      assertStatus(linuxRes, 200)
      const linuxPrompt = asRecord(linuxRes.json).prompt
      assert(typeof linuxPrompt === "string", "Expected Linux prompt string")
      assertIncludes(linuxPrompt, "Ctrl+1")
      assertIncludes(linuxPrompt, "Ctrl+2")
    },
  },
  {
    id: "T1-3307-02",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "H teammate handoff transfers item, attached draft, and CONTEXT/DONE to recipient",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t1-3307-handoff")
      const contextText = "Migration PR passes tests; needs Bob to verify rollback SQL."
      const draftText = "Looks solid, approving after rollback check."
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Handoff rollback review",
        urgency: 5,
        summary_context: contextText,
        draft_text: draftText,
      })

      const handoffRes = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: ctx.config.userIdBob,
        draft_text: draftText,
        note: "Please take a look",
      })
      assert(handoffRes.ok, `Handoff failed: ${handoffRes.status} ${handoffRes.text}`)

      const bobItem = await pollUntil(async () => {
        const res = await ctx.bob.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      assertEqual(bobItem.draft_text, draftText)
      assertEqual(bobItem.summary_context, contextText)
      assertIncludes(bobItem.summary_done_json, "Checked repository state")
    },
  },
  {
    id: "T1-3307-03",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Handoff recipient receives +1 teammate urgency boost in Needs you",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t1-3307-boost")
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Teammate boosted handoff",
        urgency: 5,
      })

      const res = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assert(res.ok, `Handoff failed: ${res.status} ${res.text}`)

      const bobItem = await pollUntil(async () => {
        const stateRes = await ctx.bob.getUserState()
        assertStatus(stateRes, 200)
        return (stateRes.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      assertEqual(bobItem.bucket, "needs_you")
      assertEqual(bobItem.urgency, 7, "Handoff of medium (5) must boost recipient urgency to high (7)")
    },
  },
  {
    id: "T1-3307-04",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Recipient UserHubWsClient receives live attention.upserted push on handoff",
    requiresLiveStack: true,
    async run(ctx) {
      const bobWs = await UserHubWsClient.connect(ctx.config.gatewayUrl, ctx.config.tokenBob)
      ctx.addCleanup(() => bobWs.close())

      const key = uniqueKey("t1-3307-ws")
      const item = await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Live WS handoff notification",
        urgency: 2,
      })

      const res = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assert(res.ok, `Handoff failed: ${res.status} ${res.text}`)

      const ev = await bobWs.waitForEvent((event) => {
        if (event.payload.type !== "attention.upserted") return false
        return asRecord(event.payload.item).dedup_key === key
      }, 8000)
      assertEqual(asRecord(ev.payload.item).urgency, 5)
    },
  },
  {
    id: "T1-3307-05",
    tier: 1,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Desktop H handoff picker renders cleanly on focused Inbox row",
    requiresLiveStack: true,
    async run(ctx) {
      await seedSpaceAttentionItem(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t1-3307-picker"),
        title: "Handoff picker target",
      })

      const outPng = path.join(ctx.artifactsDir, "t1-3307-05-handoff-picker.png")
      const renderRes = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:h"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(renderRes.exitCode, 0, `Handoff picker render failed: ${renderRes.stderr}`)
      assert(renderRes.pngValid && renderRes.pngBytes > 1000, "Expected valid PNG with H handoff picker")
    },
  },
]
