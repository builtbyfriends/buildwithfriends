import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { ProjectStore } from "@bwf/core/project/store"
import type { SocialEngine } from "@bwf/core/social/engine"

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  ) {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

function memorySql(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const rows = db.query<Row, SQLQueryBindings[]>(query).all(...bindings.map(toSqlBinding))
      return { toArray: () => rows }
    },
  }
}

describe("ProjectStore (Board, touched_scopes, Memory CAS, Checklists)", () => {
  test("creates, updates, and detects overlapping touched_scopes on active cards", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    const c1 = ProjectStore.upsertCard(sql, {
      projectID: "prj_lp",
      keyPrefix: "LP",
      title: "Ship habit streaks",
      status: "working",
      touchedScopes: ["packages/streaks/src", "packages/bwf-core/src/auth.ts"],
      now: 100,
    })
    expect(c1.key).toBe("LP-1")
    expect(c1.version).toBe(1)

    const c2 = ProjectStore.upsertCard(sql, {
      projectID: "prj_lp",
      keyPrefix: "LP",
      title: "Merge deep link fix",
      status: "done",
      touchedScopes: ["packages/streaks/src/links.ts"],
      now: 200,
    })
    expect(c2.key).toBe("LP-2")

    // Active card overlaps subdirectory; done card is ignored.
    const overlaps = ProjectStore.findOverlappingCards(sql, "prj_lp", ["packages/streaks/src/counter.ts"])
    expect(overlaps).toHaveLength(1)
    expect(overlaps[0]?.card.id).toBe(c1.id)
    expect(overlaps[0]?.overlappingScopes).toEqual(["packages/streaks/src"])

    // Updating card bumps version and preserves untouched fields.
    const updated = ProjectStore.upsertCard(sql, {
      id: c1.id,
      projectID: "prj_lp",
      title: "Ship habit streaks (8/13)",
      prURL: "https://github.com/builtbyfriends/buildwithfriends/pull/214",
      now: 300,
    })
    expect(updated.version).toBe(2)
    expect(updated.prURL).toBe("https://github.com/builtbyfriends/buildwithfriends/pull/214")
    expect(updated.touchedScopes).toEqual(["packages/streaks/src", "packages/bwf-core/src/auth.ts"])
  })

  test("enforces compare-and-swap (CAS) on concurrent project memory writes", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    const first = ProjectStore.updateMemory(sql, {
      projectID: "prj_lp",
      path: "MEMORY.md",
      content: "# Launch Pad\n- Streaks reset at midnight UTC.",
      expectedVersion: 0,
      updatedBy: "coordinator",
      now: 100,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.file.version).toBe(1)

    // Stale write against version 0 is refused and returns current version 1.
    const stale = ProjectStore.updateMemory(sql, {
      projectID: "prj_lp",
      path: "MEMORY.md",
      content: "Stale overwrite",
      expectedVersion: 0,
      updatedBy: "thread_2",
      now: 150,
    })
    expect(stale.ok).toBe(false)
    if (stale.ok) return
    expect(stale.current?.version).toBe(1)

    // Write against current version 1 succeeds and advances to version 2.
    const second = ProjectStore.updateMemory(sql, {
      projectID: "prj_lp",
      path: "MEMORY.md",
      content: "# Launch Pad\n- Streaks reset at midnight UTC.\n- Reminder runs at 8 PM.",
      expectedVersion: 1,
      updatedBy: "usr_zack",
      now: 200,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.file.version).toBe(2)
    expect(ProjectStore.readMemory(sql, "prj_lp", "MEMORY.md")?.content).toContain("8 PM")
  })

  test("replaces thread live checklists in place per (project, thread)", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    ProjectStore.upsertThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_1",
      sessionID: "ses_1",
      checklist: "Streak reminder\n\n✱ Wire scheduler\n○ Add tests",
      now: 100,
    })
    ProjectStore.upsertThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_1",
      sessionID: "ses_1",
      checklist: "Streak reminder\n\n**✓ Wire scheduler**\n✱ Add tests",
      now: 200,
    })

    const lists = ProjectStore.listThreadChecklists(sql, "prj_lp")
    expect(lists).toHaveLength(1)
    expect(lists[0]?.checklist).toContain("**✓ Wire scheduler**")
  })

  test("creates, answers (server-attested), closes, and expires durable decision cards", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    const d1 = ProjectStore.createDecision(sql, {
      projectID: "prj_lp",
      sessionID: "ses_coord",
      question: "Deploy auth fix to staging?",
      options: [
        { id: "cancel", label: "Not yet" },
        { id: "deploy", label: "Deploy now" },
      ],
      expiresAt: 1000,
      now: 100,
    })
    expect(d1.status).toBe("open")
    expect(ProjectStore.nextDecisionExpiry(sql)).toBe(1000)

    const answered = ProjectStore.answerDecision(sql, {
      projectID: "prj_lp",
      decisionID: d1.id,
      optionID: "deploy",
      userID: "usr_zack",
      userName: "Zack",
      now: 200,
    })
    expect(answered.ok).toBe(true)
    if (!answered.ok) return
    expect(answered.decision.approvedByUserID).toBe("usr_zack")
    expect(answered.decision.resolution).toBe("Deploy now")
    expect(ProjectStore.nextDecisionExpiry(sql)).toBeUndefined()

    // Second answer is refused (already answered).
    const dup = ProjectStore.answerDecision(sql, {
      projectID: "prj_lp",
      decisionID: d1.id,
      optionID: "cancel",
      userID: "usr_other",
      userName: "Other",
      now: 250,
    })
    expect(dup.ok).toBe(false)

    // Expiring decision via TenantSocialDO.alarm()
    const d2 = ProjectStore.createDecision(sql, {
      projectID: "prj_lp",
      sessionID: "ses_coord",
      question: "Pick empty state",
      options: [{ id: "a", label: "Option A" }],
      expiresAt: 500,
      now: 300,
    })
    expect(ProjectStore.expireDueDecisions(sql, 499)).toHaveLength(0)
    const expired = ProjectStore.expireDueDecisions(sql, 500)
    expect(expired.map((d) => d.id)).toEqual([d2.id])
    expect(expired[0]?.status).toBe("expired")
  })

  test("settles stale in-progress checklist steps on failure or stop", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    ProjectStore.upsertThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_1",
      sessionID: "ses_1",
      checklist: "Building auth\n\n✓ Read code\n✱ Running tests\n○ Open PR",
      now: 100,
    })

    const stopped = ProjectStore.settleStaleThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_1",
      outcome: "stopped",
      now: 200,
    })
    expect(stopped?.checklist).toBe("Building auth\n\n✓ Read code\n○ Running tests\n○ Open PR")

    ProjectStore.upsertThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_2",
      sessionID: "ses_2",
      checklist: "Deploy fix\n\n✱ Patching worker",
      now: 300,
    })

    const failed = ProjectStore.settleStaleThreadChecklist(sql, {
      projectID: "prj_lp",
      threadID: "thd_2",
      outcome: "failed",
      now: 400,
    })
    expect(failed?.checklist).toBe("Deploy fix\n\n✗ Patching worker")
  })

  test("persists Hearth room messages, reactions, status, and syncs PR status onto Board cards", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    const posted = ProjectStore.postRoomMessage(sql, {
      projectID: "prj_lp",
      sessionID: "ses_coord",
      message: "Kicking off streak work.",
      kind: "status",
      now: 100,
    })
    const edited = ProjectStore.updateRoomMessage(sql, {
      projectID: "prj_lp",
      messageID: posted.id,
      message: "Streaks 8/13 done.",
      now: 150,
    })
    expect(edited?.body).toBe("Streaks 8/13 done.")

    const reacted = ProjectStore.reactRoomMessage(sql, {
      projectID: "prj_lp",
      messageID: posted.id,
      emoji: "🚀",
      actorID: "ses_coord",
      now: 160,
    })
    expect(reacted?.reactions).toEqual({ "🚀": ["ses_coord"] })

    const unreacted = ProjectStore.reactRoomMessage(sql, {
      projectID: "prj_lp",
      messageID: posted.id,
      emoji: "🚀",
      actorID: "ses_coord",
      remove: true,
      now: 170,
    })
    expect(unreacted?.reactions).toEqual({})
    expect(ProjectStore.listRoomMessages(sql, "prj_lp")).toHaveLength(1)

    const status = ProjectStore.setRoomStatus(sql, {
      projectID: "prj_lp",
      sessionID: "ses_coord",
      status: "waiting_on_user",
      summary: "Waiting for empty-state pick",
      now: 180,
    })
    expect(ProjectStore.getRoomStatus(sql, "prj_lp")).toEqual(status)

    // PR auto-sync onto Board card matched by branch.
    const card = ProjectStore.upsertCard(sql, {
      projectID: "prj_lp",
      keyPrefix: "LP",
      title: "Deep link fix",
      status: "working",
      branch: "bwf/thd_14",
      now: 200,
    })
    const opened = ProjectStore.syncCardPullRequest(sql, {
      projectID: "prj_lp",
      branch: "bwf/thd_14",
      prURL: "https://github.com/acme/app/pull/214",
      prState: "open",
      now: 210,
    })
    expect(opened?.id).toBe(card.id)
    expect(opened?.status).toBe("needs_you")
    expect(opened?.prURL).toBe("https://github.com/acme/app/pull/214")

    const merged = ProjectStore.syncCardPullRequest(sql, {
      projectID: "prj_lp",
      branch: "bwf/thd_14",
      prURL: "https://github.com/acme/app/pull/214",
      prState: "merged",
      now: 220,
    })
    expect(merged?.status).toBe("done")
  })

  test("leases outbound actions atomically, fences stale claims, and blocks cancel while processing", () => {
    const sql = memorySql()
    ProjectStore.migrateProjectSchema(sql)

    const scheduled = ProjectStore.scheduleOutboundAction(sql, {
      tenantID: "ten_1",
      actorUserID: "usr_1",
      actionKind: "reply",
      payload: { text: "hello" },
      now: 1_000,
    })
    const dueAt = scheduled.executeAt

    const firstClaim = ProjectStore.claimDueOutboundActions(sql, dueAt, 60_000)
    expect(firstClaim).toHaveLength(1)
    expect(firstClaim[0]?.status).toBe("processing")
    expect(firstClaim[0]?.claimedAt).toBe(dueAt)

    // Re-claiming within lease window yields nothing and cancel is refused.
    expect(ProjectStore.claimDueOutboundActions(sql, dueAt + 10_000, 60_000)).toHaveLength(0)
    expect(ProjectStore.cancelOutboundAction(sql, scheduled.id, dueAt - 1).ok).toBe(false)

    // Expired lease can be reclaimed with a newer claimedAt; stale claimant is fenced out.
    const reclaimed = ProjectStore.claimDueOutboundActions(sql, dueAt + 60_000, 60_000)
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0]?.claimedAt).toBe(dueAt + 60_000)

    expect(ProjectStore.recordOutboundAuditResult(sql, scheduled.id, { dispatched: true }, dueAt, dueAt + 60_001)).toBe(
      null,
    )
    const committed = ProjectStore.recordOutboundAuditResult(
      sql,
      scheduled.id,
      { dispatched: true },
      dueAt + 60_000,
      dueAt + 60_002,
    )
    expect(committed).toBe(JSON.stringify({ dispatched: true }))
    const final = ProjectStore.getOutboundAction(sql, scheduled.id)
    expect(final?.status).toBe("executed")
    expect(final?.executedAt).toBe(dueAt + 60_002)
  })

  test("deduplicates legacy project_board_card keys before creating unique index", () => {
    const sql = memorySql()
    sql.exec(`
      CREATE TABLE project_board_card (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        assignee_id TEXT,
        linked_thread_id TEXT,
        branch TEXT,
        pr_url TEXT,
        touched_scopes TEXT NOT NULL DEFAULT '[]',
        parent_card_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    sql.exec(
      `INSERT INTO project_board_card (id, project_id, key, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      "abcdef1111",
      "prj_1",
      "LP-1",
      "First",
      1,
      1,
    )
    sql.exec(
      `INSERT INTO project_board_card (id, project_id, key, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      "9876542222",
      "prj_1",
      "LP-1",
      "Duplicate",
      2,
      2,
    )

    ProjectStore.migrateProjectSchema(sql)

    const cards = ProjectStore.listCards(sql, "prj_1")
    expect(cards.map((card) => ({ id: card.id, key: card.key }))).toContainEqual({ id: "abcdef1111", key: "LP-1" })
    expect(cards.map((card) => ({ id: card.id, key: card.key }))).toContainEqual({
      id: "9876542222",
      key: "LP-1-987654",
    })
  })
})
