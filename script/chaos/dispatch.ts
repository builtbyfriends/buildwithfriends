import type { ChaosFinding, ChaosReport } from "./types.ts"

export interface SpawnedFixChat {
  readonly groupKey: string
  readonly title: string
  readonly conversationId: string
  readonly findingCount: number
}

interface FindingGroup {
  readonly key: string
  readonly title: string
  readonly findings: ReadonlyArray<ChaosFinding>
}

/**
 * Deduplicates and clusters raw chaos findings into focused, actionable bug groups
 * so each spawned fix conversation owns one clean root cause.
 */
export function groupFindingsForFix(findings: ReadonlyArray<ChaosFinding>): ReadonlyArray<FindingGroup> {
  const buckets = new Map<string, { title: string; items: Array<ChaosFinding> }>()

  const add = (key: string, title: string, finding: ChaosFinding) => {
    const existing = buckets.get(key)
    if (existing) {
      existing.items.push(finding)
      return
    }
    buckets.set(key, { title, items: [finding] })
  }

  for (const f of findings) {
    if (f.category === "race-condition" && f.message.includes("invite link")) {
      add("invite-link-race", "Fix single-use invite link (maxUses=1) concurrent join race", f)
      continue
    }
    if (f.category === "frame-stall") {
      add("desktop-bomb-stall", "Fix desktop 2s frame stall & RSS spike under large payload bombs", f)
      continue
    }
    if (f.category === "ui-audit") {
      const rule = typeof f.detail?.rule === "string" ? f.detail.rule : "unknown"
      if (rule === "clip_violation") {
        add("ui-clip-violation", "Fix desktop strict UI audit clip_violation (unclipped draws outside viewport)", f)
        continue
      }
      if (rule === "sibling_overlap" || rule === "pill_pad_asymmetry") {
        add("ui-overlap-padding", "Fix desktop UI audit sibling_overlap and pill_pad_asymmetry", f)
        continue
      }
      if (rule === "content_overflow" || rule === "text_below_6pt") {
        add("ui-text-overflow-size", "Fix desktop UI audit content_overflow and text_below_6pt (1pt font)", f)
        continue
      }
      add(`ui-${rule}`, `Fix desktop UI audit [${rule}]`, f)
      continue
    }
    add(`${f.category}:T${f.tier}`, `Fix chaos finding [${f.category}] (Tier ${f.tier})`, f)
  }

  return [...buckets.entries()].map(([key, bucket]) => ({
    key,
    title: bucket.title,
    findings: bucket.items,
  }))
}

function buildFixPrompt(group: FindingGroup, report: ChaosReport): string {
  const sampleLines = group.findings
    .slice(0, 8)
    .map(
      (f) =>
        `- [${f.severity.toUpperCase()}][${f.category}] ${f.message}${f.detail ? ` (${JSON.stringify(f.detail)})` : ""}`,
    )
    .join("\n")

  return [
    `The BWF Chaos QA Suite uncovered a real bug (${group.findings.length} occurrence(s)) in run \`${report.runId}\` (seed \`${report.config.seed}\`).`,
    "",
    `### Bug Group: ${group.title}`,
    sampleLines,
    "",
    "### Reproduction & Artifacts",
    `- Chaos report: \`${report.replayLogPath.replace(/replay\.jsonl$/u, "report.json")}\``,
    `- Replay log: \`${report.replayLogPath}\``,
    `- Repro command: \`bun run chaos --seed ${report.config.seed} --tiers ${report.config.tiers.join(",")} --bots ${report.config.bots} --duration 12\``,
    "",
    "### Task",
    "1. Create a clean worktree from `origin/main` (never edit root `main`).",
    "2. Reproduce and isolate the root cause in the codebase.",
    "3. Implement a clean fix (no hacks, no suppressing/softening the check).",
    "4. Verify the fix by re-running the chaos reproducer and confirming this finding is gone, plus run the relevant repo lint/typecheck/build checks.",
  ].join("\n")
}

/**
 * Spawns one Antigravity conversation per distinct bug group via local `ConversationService/CreateConversation`.
 */
export async function spawnFixChatsForReport(
  report: ChaosReport,
  model = "pro",
): Promise<ReadonlyArray<SpawnedFixChat>> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID

  if (!lsAddress || !csrfToken) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must be set to spawn fix conversations.")
  }

  const groups = groupFindingsForFix(report.findings)
  const spawned: Array<SpawnedFixChat> = []

  for (const group of groups) {
    const body: {
      title: string
      model: string
      tags: string[]
      prompt: Array<{ text: string }>
      projectId?: string
    } = {
      title: group.title,
      model,
      tags: ["chaos-qa", "bug-fix", group.key],
      prompt: [{ text: buildFixPrompt(group, report) }],
    }
    if (projectId) body.projectId = projectId

    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`CreateConversation failed (${res.status}) for "${group.title}": ${errText.slice(0, 200)}`)
    }
    const rawJson: unknown = await res.json()
    const conversationId =
      typeof rawJson === "object" &&
      rawJson !== null &&
      "conversation" in rawJson &&
      typeof rawJson.conversation === "object" &&
      rawJson.conversation !== null &&
      "id" in rawJson.conversation &&
      typeof rawJson.conversation.id === "string"
        ? rawJson.conversation.id
        : "unknown"
    spawned.push({
      groupKey: group.key,
      title: group.title,
      conversationId,
      findingCount: group.findings.length,
    })
  }

  return spawned
}
