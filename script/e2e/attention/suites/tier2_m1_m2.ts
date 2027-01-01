import path from "node:path"
import { runDesktopHeadless } from "../lib/desktop.ts"
import { assert, assertEqual, assertIncludes, assertNotEqual, assertStatus, pollUntil } from "../lib/harness.ts"
import type { TestCase, TestContext } from "../lib/harness.ts"
import { asRecord } from "../lib/types.ts"
import type { AttentionItem, Bucket } from "../lib/types.ts"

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

function parseMembers(raw: unknown): Array<{ userID: string; role: string }> | null {
  if (!Array.isArray(raw)) return null
  const out: Array<{ userID: string; role: string }> = []
  for (const item of raw as readonly unknown[]) {
    if (
      typeof item === "object" &&
      item !== null &&
      "userID" in item &&
      typeof item.userID === "string" &&
      "role" in item &&
      typeof item.role === "string"
    ) {
      out.push({ userID: item.userID, role: item.role })
    }
  }
  return out
}

async function upsertItem(
  ctx: TestContext,
  tenantID: string,
  payload: {
    dedup_key: string
    title: string
    actor?: "agent" | "human"
    epoch?: number
    urgency?: number
    bucket?: Bucket
    summary_context?: string
    summary_done?: Array<{ text: string; state: "done" | "active" | "pending" }>
    options?: Array<{ id: string; label: string }>
    draft_text?: string | null
  },
) {
  return ctx.alice.requestParsed(
    "POST",
    `/t/${encodeURIComponent(tenantID)}/social/attention/upsert`,
    parseUpsertItem,
    {
      body: {
        actor: payload.actor ?? "agent",
        ...(payload.epoch !== undefined ? { epoch: payload.epoch } : null),
        item: {
          dedup_key: payload.dedup_key,
          source_kind: "decision",
          source_provider: "coordinator",
          space_id: tenantID,
          project_id: ctx.config.projectA,
          bucket: payload.bucket ?? "needs_you",
          urgency: payload.urgency ?? 5,
          title: payload.title,
          summary_context: payload.summary_context ?? "Boundary verification item.",
          summary_done_json: JSON.stringify(payload.summary_done ?? [{ text: "Prepared", state: "done" }]),
          options_json: JSON.stringify(
            payload.options ?? [
              { id: "opt-1", label: "Approve" },
              { id: "opt-2", label: "Decline" },
            ],
          ),
          draft_text: payload.draft_text ?? null,
          autonomy_mode: "review_when_done",
        },
      },
    },
  )
}

async function mustUpsert(
  ctx: TestContext,
  tenantID: string,
  payload: Parameters<typeof upsertItem>[2],
): Promise<AttentionItem> {
  const res = await upsertItem(ctx, tenantID, payload)
  assert(res.ok, `Upsert failed: ${res.status} ${res.text}`)
  const body = res.json
  if (body && typeof body === "object" && "item" in body && body.item) {
    return body.item
  }
  if (body && typeof body === "object" && "id" in body) {
    return body
  }
  return pollUntil(async () => {
    const state = await ctx.alice.getUserState()
    assertStatus(state, 200)
    return (state.json?.attention ?? []).find((i) => i.dedup_key === payload.dedup_key) ?? null
  }, 8000)
}

export const TIER2_M1_M2_TESTS: readonly TestCase[] = [
  // =========================================================================
  // Cross-space attention_item projection (UserHubDO + daemon) boundaries
  // =========================================================================
  {
    id: "T2-3302-01",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "Stale agent epoch fencing discards patch with epoch < current_epoch",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3302-epoch")
      await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Fresh epoch 5 title",
        actor: "agent",
        epoch: 5,
      })

      await upsertItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Stale epoch 3 zombie overwrite",
        actor: "agent",
        epoch: 3,
      })

      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      const item = (stateRes.json?.attention ?? []).find((i) => i.dedup_key === key)
      assert(item, "Expected item to exist")
      assertEqual(item.title, "Fresh epoch 5 title", "Stale agent epoch must be discarded")
      assert(item.agent_epoch >= 5, `Expected agent_epoch >= 5, got ${item.agent_epoch}`)
    },
  },
  {
    id: "T2-3302-02",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "Human write with no epoch beats agent write with high epoch",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3302-human-wins")
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Agent epoch 99 card",
        actor: "agent",
        epoch: 99,
        urgency: 2,
      })

      const humanRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "set_urgency",
        payload: { urgency: 7 },
      })
      assert(humanRes.ok, `Human action failed: ${humanRes.status} ${humanRes.text}`)

      await upsertItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Agent epoch 100 downgrade attempt",
        actor: "agent",
        epoch: 100,
        urgency: 2,
      })

      const finalItem = await pollUntil(async () => {
        const res = await ctx.alice.getUserState()
        assertStatus(res, 200)
        const found = (res.json?.attention ?? []).find((i) => i.dedup_key === key)
        return found && found.agent_epoch >= 100 ? found : null
      }, 8000)

      assertEqual(finalItem.urgency, 7, "Human write must outrank subsequent agent epoch write")
      assertEqual(finalItem.human_urgency_override, true)
    },
  },
  {
    id: "T2-3302-03",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "dedup_key idempotency under parallel retry bursts produces exactly one row",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3302-burst")
      const burst = Array.from({ length: 8 }, (_, idx) =>
        upsertItem(ctx, ctx.config.spaceA, {
          dedup_key: key,
          title: `Burst attempt ${idx}`,
          actor: "agent",
          epoch: idx + 1,
        }),
      )
      await Promise.all(burst)

      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      const matching = (stateRes.json?.attention ?? []).filter((i) => i.dedup_key === key)
      assertEqual(matching.length, 1, "Parallel upserts with same dedup_key must collapse to 1 row")
    },
  },
  {
    id: "T2-3302-04",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "tenant.left triggers atomic wipe across UserHubDO and daemon SQLite",
    requiresLiveStack: true,
    async run(ctx) {
      const slug = `wipe-${crypto.randomUUID().slice(0, 8)}`
      const createRes = await ctx.bob.request("POST", "/api/tenants", {
        body: { name: "Ephemeral Wipe Space", slug },
      })
      const wipeSpace = asRecord(createRes.json).id
      assert(createRes.ok && wipeSpace, `Create ephemeral tenant failed: ${createRes.status} ${createRes.text}`)

      const inviteRes = await ctx.bob.request("POST", `/api/tenants/${encodeURIComponent(wipeSpace)}/invites`, {
        body: { email: "alice@bwf.local", role: "member" },
      })
      const inviteId = asRecord(inviteRes.json).id
      assert(inviteRes.ok && inviteId, `Invite Alice failed: ${inviteRes.status} ${inviteRes.text}`)

      const acceptRes = await ctx.alice.request("POST", `/api/invites/${encodeURIComponent(inviteId)}/accept`, {
        body: {},
      })
      assert(acceptRes.ok, `Accept invite failed: ${acceptRes.status} ${acceptRes.text}`)

      const key = uniqueKey("t2-3302-wipe-item")
      await mustUpsert(ctx, wipeSpace, {
        dedup_key: key,
        title: "Ephemeral space item to wipe",
      })

      await pollUntil(async () => {
        const hubRes = await ctx.alice.getUserState()
        assertStatus(hubRes, 200)
        const inHub = (hubRes.json?.attention ?? []).some((i) => i.space_id === wipeSpace && i.dedup_key === key)
        const daemonRes = await ctx.daemon.getAttention()
        assertStatus(daemonRes, 200)
        const inDaemon = extractItems(daemonRes.json).some((i) => i.space_id === wipeSpace && i.dedup_key === key)
        return inHub && inDaemon ? true : null
      }, 8000)

      const revokeRes = await ctx.bob.request(
        "DELETE",
        `/api/tenants/${encodeURIComponent(wipeSpace)}/members/${encodeURIComponent(ctx.config.userIdAlice)}`,
      )
      assert(revokeRes.ok, `tenant.left failed: ${revokeRes.status} ${revokeRes.text}`)

      await pollUntil(async () => {
        const hubRes = await ctx.alice.getUserState()
        assertStatus(hubRes, 200)
        const hubStill = (hubRes.json?.attention ?? []).some((i) => i.space_id === wipeSpace)
        const daemonRes = await ctx.daemon.getAttention()
        assertStatus(daemonRes, 200)
        const daemonStill = extractItems(daemonRes.json).some((i) => i.space_id === wipeSpace)
        return !hubStill && !daemonStill ? true : null
      }, 8000)
    },
  },
  {
    id: "T2-3302-05",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "Daemon POST /sync/apply returns 409 on stale access_epoch",
    requiresLiveStack: true,
    async run(ctx) {
      const epochSpace = `ten_stale_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
      const firstBump = await ctx.daemon.request("POST", "/sync/revoke", {
        body: { tenant_id: epochSpace, sign_out: false },
      })
      assertStatus(firstBump, 200, "First epoch bump via /sync/revoke must succeed")
      const secondBump = await ctx.daemon.request("POST", "/sync/revoke", {
        body: { tenant_id: epochSpace, sign_out: false },
      })
      assertStatus(secondBump, 200, "Second epoch bump via /sync/revoke must succeed")

      const res = await ctx.daemon.apply({
        tenant_id: epochSpace,
        channel_id: "ch_epoch_fencing",
        access_epoch: 1,
        messages: [],
      })
      assertStatus(res, 409, "Daemon /sync/apply must reject stale access_epoch with 409 Conflict")
    },
  },

  // =========================================================================
  // 4-level urgency scale, teammate boost, and dropPlaces ordering boundaries
  // =========================================================================
  {
    id: "T2-3303-01",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "dropPlaces resolves fractional midpoint ties and splits tied runs without full re-index",
    requiresLiveStack: true,
    async run(ctx) {
      const items: AttentionItem[] = []
      for (let i = 0; i < 4; i += 1) {
        items.push(
          await mustUpsert(ctx, ctx.config.spaceA, {
            dedup_key: uniqueKey(`t2-3303-tie-${i}`),
            title: `Tie card ${i}`,
            urgency: 5,
          }),
        )
      }

      const r1 = await ctx.daemon.reorderAttention({ id: items[2].id, after_id: items[0].id, before_id: items[1].id })
      assert(r1.ok, `First reorder failed: ${r1.status}`)
      const r2 = await ctx.daemon.reorderAttention({ id: items[3].id, after_id: items[0].id, before_id: items[2].id })
      assert(r2.ok, `Second nested midpoint reorder failed: ${r2.status}`)

      const listRes = await ctx.daemon.getAttention({ bucket: "needs_you" })
      assertStatus(listRes, 200)
      const list = extractItems(listRes.json)
      const s2 = list.find((i) => i.id === items[2].id)?.placed_score
      const s3 = list.find((i) => i.id === items[3].id)?.placed_score
      assert(typeof s2 === "number" && typeof s3 === "number", "Both reordered items must have placed_score")
      assertNotEqual(s2, s3, "Tied midpoint run must split into distinct fractional scores")
    },
  },
  {
    id: "T2-3303-02",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "oneLevelUp teammate boost is strictly capped at high (7) and never auto-escalates to urgent (9)",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3303-cap-high")
      const highItem = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Already high urgency handoff",
        urgency: 7,
      })

      const hRes = await ctx.alice.handoffAttention(ctx.config.spaceA, highItem.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assert(hRes.ok, `Handoff failed: ${hRes.status} ${hRes.text}`)

      const bobItem = await pollUntil(async () => {
        const res = await ctx.bob.getUserState()
        assertStatus(res, 200)
        return (res.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      assertEqual(bobItem.urgency, 7, "oneLevelUp must cap at high (7) and NEVER auto-escalate to urgent (9)")
    },
  },
  {
    id: "T2-3303-03",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "human_urgency_override is immutable against subsequent classifier and agent downgrades",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3303-immutable")
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Protected urgency card",
        urgency: 5,
        epoch: 1,
      })

      const setRes = await ctx.daemon.attentionAction({
        id: item.id,
        action: "set_urgency",
        payload: { urgency: 9 },
      })
      assert(setRes.ok, `set_urgency failed: ${setRes.status}`)

      await upsertItem(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Protected urgency card",
        actor: "agent",
        epoch: 2,
        urgency: 2,
      })

      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      const current = (stateRes.json?.attention ?? []).find((i) => i.dedup_key === key)
      assert(current, "Expected item to remain present")
      assertEqual(current.urgency, 9)
      assertEqual(current.human_urgency_override, true)
    },
  },
  {
    id: "T2-3303-04",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "Invalid urgency values outside {2, 5, 7, 9} are rejected with 400",
    requiresLiveStack: true,
    async run(ctx) {
      const invalidValues = [0, 1, 3, 10, -5]
      for (const bad of invalidValues) {
        const res = await upsertItem(ctx, ctx.config.spaceA, {
          dedup_key: uniqueKey(`t2-3303-bad-${bad}`),
          title: `Invalid urgency ${bad}`,
          urgency: bad,
        })
        assertStatus(res, 400, `Expected 400 for invalid urgency ${bad}`)
      }
    },
  },
  {
    id: "T2-3303-05",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3303"],
    title: "Urgent (9) always preempts manually placed high (7) card regardless of placed_score",
    requiresLiveStack: true,
    async run(ctx) {
      const highA = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3303-ha"),
        title: "High card A",
        urgency: 7,
      })
      const highB = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3303-hb"),
        title: "High card B",
        urgency: 7,
      })
      await ctx.daemon.reorderAttention({ id: highB.id, before_id: highA.id, after_id: null })

      const urgent = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3303-urg"),
        title: "Urgent preemption above placed high",
        urgency: 9,
      })

      const ordered = await pollUntil(async () => {
        const res = await ctx.daemon.getAttention({ bucket: "needs_you" })
        assertStatus(res, 200)
        const ids = new Set([highA.id, highB.id, urgent.id])
        const subset = extractItems(res.json).filter((i) => ids.has(i.id))
        return subset.length === 3 ? subset : null
      }, 8000)

      assertEqual(ordered[0].id, urgent.id)
    },
  },

  // =========================================================================
  // Native desktop Attention Inbox view boundaries
  // =========================================================================
  {
    id: "T2-3304-01",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Empty Inbox state renders cleanly without crashing",
    requiresLiveStack: true,
    async run(ctx) {
      const outPng = path.join(ctx.artifactsDir, "t2-3304-01-empty.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
        seedState: { emptyInbox: true },
      })
      assertEqual(res.exitCode, 0, `Empty inbox render failed: ${res.stderr}`)
      assert(res.pngValid && res.pngBytes > 1000, "Expected valid PNG for empty Inbox state")
    },
  },
  {
    id: "T2-3304-02",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Oversized CONTEXT (>45 words) and DONE (>6 lines) clamp cleanly without overflow",
    requiresLiveStack: true,
    async run(ctx) {
      const longContext = Array.from({ length: 70 }, (_, i) => `word${i}`).join(" ")
      const longDone = Array.from({ length: 10 }, (_, i) => ({
        text: `Checklist step number ${i + 1}`,
        state: "done" as const,
      }))
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3304-clamp"),
        title: "Clamping boundary card",
        summary_context: longContext,
        summary_done: longDone,
      })

      const words = item.summary_context.trim().split(/\s+/).length
      assert(words <= 46, `Expected CONTEXT clamped to <=45 words (+ellipsis), got ${words}`)
      const rawSteps: unknown = JSON.parse(item.summary_done_json)
      const steps = Array.isArray(rawSteps) ? rawSteps : []
      assert(steps.length <= 6, `Expected DONE clamped to <=6 steps, got ${steps.length}`)
    },
  },
  {
    id: "T2-3304-03",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Rapid bucket and source filter switching stays responsive and renders valid PNG",
    requiresLiveStack: true,
    async run(ctx) {
      const outPng = path.join(ctx.artifactsDir, "t2-3304-03-rapid-switch.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:g", "key:p", "key:g", "key:l", "key:g", "key:d", "key:g", "key:i", "key:j", "key:k"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(res.exitCode, 0, `Rapid switching failed: ${res.stderr}`)
      assert(res.pngValid, "Expected valid PNG after rapid bucket switching")
    },
  },
  {
    id: "T2-3304-04",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Simultaneous multiplayer claim avatar collision resolves cleanly across Alice and Bob",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3304-claim-race"),
        title: "Concurrent claim collision test",
      })

      const [claimAlice, claimBob] = await Promise.all([
        ctx.alice.request(
          "POST",
          `/t/${encodeURIComponent(ctx.config.spaceA)}/social/attention/${encodeURIComponent(item.id)}/claim`,
          { body: { claimed: true } },
        ),
        ctx.bob.request(
          "POST",
          `/t/${encodeURIComponent(ctx.config.spaceA)}/social/attention/${encodeURIComponent(item.id)}/claim`,
          { body: { claimed: true } },
        ),
      ])

      assert(claimAlice.ok || claimBob.ok, "At least one concurrent claim must succeed")
      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      const current = (stateRes.json?.attention ?? []).find((i) => i.id === item.id)
      assert(current && current.claimed_by_user_id !== null, "Claim owner must be deterministically recorded")
    },
  },
  {
    id: "T2-3304-05",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "Dark and light theme renders stay isolated via separate XDG_STATE_HOME directories",
    requiresLiveStack: true,
    async run(ctx) {
      const darkState = path.join(ctx.tempDir, "xdg-dark")
      const lightState = path.join(ctx.tempDir, "xdg-light")
      const darkPng = path.join(ctx.artifactsDir, "t2-3304-05-dark.png")
      const lightPng = path.join(ctx.artifactsDir, "t2-3304-05-light.png")

      const [darkRes, lightRes] = await Promise.all([
        runDesktopHeadless({
          outPng: darkPng,
          show: "inbox",
          xdgStateHome: darkState,
          seedState: { theme: "dark" },
          gatewayUrl: ctx.config.gatewayUrl,
          daemonUrl: ctx.config.daemonUrl,
        }),
        runDesktopHeadless({
          outPng: lightPng,
          show: "inbox",
          xdgStateHome: lightState,
          seedState: { theme: "light" },
          gatewayUrl: ctx.config.gatewayUrl,
          daemonUrl: ctx.config.daemonUrl,
        }),
      ])

      assertEqual(darkRes.exitCode, 0)
      assertEqual(lightRes.exitCode, 0)
      assert(darkRes.pngValid && lightRes.pngValid, "Both isolated theme renders must produce valid PNGs")
    },
  },

  // =========================================================================
  // 1-key keyboard decision velocity & global allow/deny boundaries
  // =========================================================================
  {
    id: "T2-3305-01",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "Focus-gated shortcuts (1-9, E, L, Z, H) are suppressed when text input is focused",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3305-focus-gate"),
        title: "Do not archive while typing",
      })

      const outPng = path.join(ctx.artifactsDir, "t2-3305-01-focus-gate.png")
      const res = await runDesktopHeadless({
        outPng,
        show: "inbox",
        steps: ["key:r", "text:1e l z h", "key:Escape"],
        gatewayUrl: ctx.config.gatewayUrl,
        daemonUrl: ctx.config.daemonUrl,
      })
      assertEqual(res.exitCode, 0, `Focus-gate render failed: ${res.stderr}`)

      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      const current = (stateRes.json?.attention ?? []).find((i) => i.id === item.id)
      assert(current && current.bucket === "needs_you", "Typing 1/e/l/z/h in reply box must NOT archive or answer card")
    },
  },
  {
    id: "T2-3305-02",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "E archive strictly never approves open decision or dispatches attached draft",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3305-e-never-approves"),
        title: "Sensitive prod migration approval",
        draft_text: "Approved — run migration now",
      })

      const res = await ctx.daemon.attentionAction({
        id: item.id,
        action: "archive",
        payload: { shortcut_key: "E" },
      })
      assert(res.ok, `Archive failed: ${res.status}`)
      assertNotEqual(asRecord(res.json).approved, true)
    },
  },
  {
    id: "T2-3305-03",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "O reopen toast expires after 2-minute window",
    requiresLiveStack: true,
    async run(ctx) {
      const res = await ctx.daemon.attentionAction({
        id: "toast-expired",
        action: "reopen_toast",
        payload: { toast_created_at: Date.now() - 125_000 },
      })
      assert(
        res.status === 200 || res.status === 409 || res.status === 410,
        `Expired toast (>2m) must return 200/409/410 with JSON body (got status=${res.status} body=${res.text})`,
      )
      const body = asRecord(res.json)
      assert(
        res.json !== null && (body.reopened === false || body.expired === true),
        `Expired toast (>2m) response must confirm reopened=false or expired=true (got body=${res.text})`,
      )
    },
  },
  {
    id: "T2-3305-04",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "Out-of-range numeric key (9 on 2-option card) is safely ignored",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3305-key9"),
        title: "Two-option card only",
        options: [
          { id: "opt-1", label: "Yes" },
          { id: "opt-2", label: "No" },
        ],
      })

      const res = await ctx.daemon.attentionAction({
        id: item.id,
        action: "choose_option",
        payload: { shortcut_key: "9", option_index: 8 },
      })
      assert(
        res.status === 400 || asRecord(res.json).ignored === true,
        "Out-of-range option 9 must be ignored/rejected",
      )

      const stateRes = await ctx.alice.getUserState()
      const current = (stateRes.json?.attention ?? []).find((i) => i.id === item.id)
      assertEqual(current?.bucket, "needs_you", "Card must remain unanswered after out-of-range key 9")
    },
  },
  {
    id: "T2-3305-05",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3305"],
    title: "Global Ctrl+1/Ctrl+2 with zero pending cards no-ops cleanly",
    requiresLiveStack: true,
    async run(ctx) {
      const res = await ctx.daemon.attentionAction({
        id: "",
        action: "global_allow",
        payload: { shortcut: "Ctrl+1", allow_empty_noop: true },
      })
      assertStatus(res, 200, `Global Ctrl+1 with zero pending cards must return 200 (got ${res.status})`)
      const body = asRecord(res.json)
      assert(
        res.json !== null && (body.ok === true || body.noop === true),
        `Expected JSON { ok: true } or { noop: true } for empty global allow no-op (got ${res.text})`,
      )
    },
  },

  // =========================================================================
  // 10-second outbound undo grace window boundaries
  // =========================================================================
  {
    id: "T2-3306-02",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Viewer RBAC returns 403 on outbound schedule, cancel, and decision answer",
    requiresLiveStack: true,
    async run(ctx) {
      const viewerSched = await ctx.viewer.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: "Viewer unauthorized send" },
      })
      assertStatus(viewerSched, 403, "Viewer must receive 403 on outbound schedule")

      const aliceSched = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: "Alice owned outbound" },
      })
      assert(aliceSched.ok && aliceSched.json, `Alice schedule failed: ${aliceSched.status}`)
      const aliceSchedId = aliceSched.json.id
      ctx.addCleanup(async () => {
        await ctx.alice.cancelOutbound(ctx.config.spaceA, aliceSchedId)
      })

      const viewerCancel = await ctx.viewer.cancelOutbound(ctx.config.spaceA, aliceSched.json.id)
      assertStatus(viewerCancel, 403, "Viewer must receive 403 on outbound cancel")

      const viewerAnswer = await ctx.viewer.answerDecision(
        ctx.config.spaceA,
        ctx.config.projectA,
        "dec-viewer-rbac",
        "opt-1",
      )
      assertStatus(viewerAnswer, 403, "Viewer must receive 403 on decision answer")
    },
  },
  {
    id: "T2-3306-04",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Double-cancel on already cancelled outbound handles idempotently or returns 409",
    requiresLiveStack: true,
    async run(ctx) {
      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: "Double cancel test" },
      })
      assert(schedRes.ok && schedRes.json, `Schedule failed: ${schedRes.status}`)

      const first = await ctx.alice.cancelOutbound(ctx.config.spaceA, schedRes.json.id)
      assertStatus(first, 200)

      const second = await ctx.alice.cancelOutbound(ctx.config.spaceA, schedRes.json.id)
      assert(
        second.status === 200 || second.status === 409,
        `Expected 200 (idempotent) or 409 on double-cancel, got ${second.status}`,
      )
    },
  },
  {
    id: "T2-3306-05",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3306"],
    title: "Cross-tenant cancel attempt is rejected with 403 or 404",
    requiresLiveStack: true,
    async run(ctx) {
      const schedRes = await ctx.alice.scheduleOutbound(ctx.config.spaceA, {
        provider: "slack",
        action: "chat.postMessage",
        payload: { channel: "C-eng", text: "Cross-tenant cancel guard" },
      })
      assert(schedRes.ok && schedRes.json, `Schedule failed: ${schedRes.status}`)
      const schedId = schedRes.json.id
      ctx.addCleanup(async () => {
        await ctx.alice.cancelOutbound(ctx.config.spaceA, schedId)
      })

      const crossRes = await ctx.alice.cancelOutbound(ctx.config.spaceB, schedRes.json.id)
      assert(
        crossRes.status === 403 || crossRes.status === 404,
        `Cross-tenant cancel must return 403 or 404, got ${crossRes.status}`,
      )
    },
  },

  // =========================================================================
  // Dynamic shortcut prompt injection & 1-key handoff (H) boundaries
  // =========================================================================
  {
    id: "T2-3307-01",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Handoff (H) to non-member is rejected with 403",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3307-nonmember"),
        title: "Non-member handoff guard",
      })
      const res = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: "usr_outsidernotinspace",
      })
      assertStatus(res, 403, "Handoff to non-member must return 403")
    },
  },
  {
    id: "T2-3307-02",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Viewer RBAC returns 403 on handoff",
    requiresLiveStack: true,
    async run(ctx) {
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: uniqueKey("t2-3307-viewer"),
        title: "Viewer handoff guard",
      })
      const res = await ctx.viewer.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: ctx.config.userIdBob,
      })
      assertStatus(res, 403, "Viewer must receive 403 on handoff")
    },
  },
  {
    id: "T2-3307-03",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Handoff of high (7) item stays capped at high (7) and never becomes urgent (9)",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3307-high-cap")
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "High priority handoff cap",
        urgency: 7,
      })

      const res = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, { target_user_id: ctx.config.userIdBob })
      assert(res.ok, `Handoff failed: ${res.status}`)

      const bobItem = await pollUntil(async () => {
        const state = await ctx.bob.getUserState()
        assertStatus(state, 200)
        return (state.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      assertEqual(bobItem.urgency, 7)
    },
  },
  {
    id: "T2-3307-04",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "Handoff preserves attached draft and CONTEXT/DONE with zero truncation",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("t2-3307-preserve")
      const draft = "Detailed multi-line draft:\n- Verified schema\n- Ready to merge after Bob's signoff."
      const context = "Three integration tests passed; waiting for final review."
      const item = await mustUpsert(ctx, ctx.config.spaceA, {
        dedup_key: key,
        title: "Preserve draft on handoff",
        summary_context: context,
        summary_done: [
          { text: "Unit tests green", state: "done" },
          { text: "E2E smoke green", state: "done" },
        ],
        draft_text: draft,
      })

      const res = await ctx.alice.handoffAttention(ctx.config.spaceA, item.id, {
        target_user_id: ctx.config.userIdBob,
        draft_text: draft,
      })
      assert(res.ok, `Handoff failed: ${res.status}`)

      const bobItem = await pollUntil(async () => {
        const state = await ctx.bob.getUserState()
        assertStatus(state, 200)
        return (state.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      assertEqual(bobItem.draft_text, draft)
      assertEqual(bobItem.summary_context, context)
      assertIncludes(bobItem.summary_done_json, "E2E smoke green")
    },
  },
  {
    id: "T2-3307-05",
    tier: 2,
    milestone: "M2",
    features: ["BWF-3307"],
    title: "keysForAgents differentiates macOS (⌘1/⌘2/⌘↵) vs Linux/Windows (Ctrl+1/Ctrl+2/Ctrl+↵)",
    requiresLiveStack: true,
    async run(ctx) {
      const macRes = await ctx.alice.request(
        "GET",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/shortcuts/prompt?os=macos`,
      )
      assertStatus(macRes, 200)
      const macPrompt = asRecord(macRes.json).prompt ?? ""
      assertIncludes(macPrompt, "⌘1")
      assertIncludes(macPrompt, "⌘2")
      assertIncludes(macPrompt, "⌘↵")
      assert(!macPrompt.includes("Ctrl+1"), "macOS prompt should not emit Ctrl+1")

      const winRes = await ctx.alice.request(
        "GET",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/shortcuts/prompt?os=windows`,
      )
      assertStatus(winRes, 200)
      const winPrompt = asRecord(winRes.json).prompt ?? ""
      assertIncludes(winPrompt, "Ctrl+1")
      assertIncludes(winPrompt, "Ctrl+2")
      assert(!winPrompt.includes("⌘1"), "Windows prompt should not emit ⌘1")
    },
  },
  {
    id: "T2-3302-06",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3302"],
    title: "Sole-owner POST /leave returns 400 without wiping TenantSocialDO or UserHubDO attention state",
    requiresLiveStack: true,
    async run(ctx) {
      const slug = `sole-owner-${crypto.randomUUID().slice(0, 8)}`
      const createRes = await ctx.alice.request("POST", "/api/tenants", {
        body: { name: "Sole Owner Guard Space", slug },
      })
      const soleSpace = asRecord(createRes.json).id
      assert(createRes.ok && soleSpace, `Create space failed: ${createRes.status} ${createRes.text}`)

      const key = uniqueKey("t2-3302-sole-owner")
      await mustUpsert(ctx, soleSpace, {
        dedup_key: key,
        title: "Sole owner must keep this item on rejected leave",
      })

      const leaveRes = await ctx.alice.request("POST", `/t/${encodeURIComponent(soleSpace)}/social/leave`, {
        body: {},
      })
      assertStatus(leaveRes, 400, "Sole owner leave must be rejected with 400")

      const membersRes = await ctx.alice.requestParsed(
        "GET",
        `/api/tenants/${encodeURIComponent(soleSpace)}/members`,
        parseMembers,
      )
      assertStatus(membersRes, 200)
      const owners = (membersRes.json ?? []).filter((m) => m.role === "owner")
      assert(
        owners.some((m) => m.userID === ctx.config.userIdAlice),
        "Alice must remain owner after rejected leave",
      )

      const stateRes = await ctx.alice.getUserState()
      assertStatus(stateRes, 200)
      assert(
        (stateRes.json?.attention ?? []).some((i) => i.dedup_key === key && i.space_id === soleSpace),
        "Rejected sole-owner leave must not wipe UserHubDO attention items",
      )
    },
  },
  {
    id: "T2-3304-06",
    tier: 2,
    milestone: "M1",
    features: ["BWF-3304"],
    title: "WS disconnect clears multiplayer claim on non-prefixed space MCP dedup_key",
    requiresLiveStack: true,
    async run(ctx) {
      const key = uniqueKey("mcp-nonprefixed-claim")
      const postRes = await ctx.agent.mcpCallTool("post_decision", {
        dedup_key: key,
        title: "Non-prefixed MCP claim cleanup",
        context: "Claimed while WS connected; must clear on disconnect.",
        options: [{ id: "ok", label: "OK" }],
        urgency: 5,
        target_space_id: ctx.config.spaceA,
      })
      assertStatus(postRes, 200)

      const aliceItem = await pollUntil(async () => {
        const st = await ctx.alice.getUserState()
        assertStatus(st, 200)
        return (st.json?.attention ?? []).find((i) => i.dedup_key === key) ?? null
      }, 8000)

      const wsUrl = `${ctx.config.gatewayUrl.replace(/^http/u, "ws")}/t/${encodeURIComponent(ctx.config.spaceA)}/social/ws?auth_token=${encodeURIComponent(ctx.config.tokenAlice)}`
      const ws = new WebSocket(wsUrl)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Social WS connect timed out")), 5000)
        ws.addEventListener("open", () => {
          clearTimeout(timer)
          resolve()
        })
        ws.addEventListener("error", () => {
          clearTimeout(timer)
          reject(new Error("Social WS connect error"))
        })
      })
      ctx.addCleanup(async () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close()
        }
      })

      const claimRes = await ctx.alice.request(
        "POST",
        `/t/${encodeURIComponent(ctx.config.spaceA)}/social/attention/${encodeURIComponent(aliceItem.id)}/claim`,
        { body: { claimed: true } },
      )
      assertStatus(claimRes, 200)

      await pollUntil(async () => {
        const st = await ctx.bob.getUserState()
        assertStatus(st, 200)
        const item = (st.json?.attention ?? []).find((i) => i.dedup_key === key)
        return item?.claimed_by_user_id === ctx.config.userIdAlice ? item : null
      }, 8000)

      ws.close()

      await pollUntil(async () => {
        const st = await ctx.bob.getUserState()
        assertStatus(st, 200)
        const item = (st.json?.attention ?? []).find((i) => i.dedup_key === key)
        return item && item.claimed_by_user_id === null ? item : null
      }, 8000)
    },
  },
]
