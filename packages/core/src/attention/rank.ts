export * as AttentionRank from "./rank.js"

import type { Attention } from "@bwf/schema/attention"

export const URGENCY = {
  low: 2,
  medium: 5,
  high: 7,
  urgent: 9,
} as const satisfies Record<string, Attention.UrgencyLevel>

export const URGENT_THRESHOLD = 9
export const RANK_STEP = 100

export type RankableItem = Pick<Attention.Item, "id" | "urgency" | "placed_score" | "updated_at">

export interface PlaceUpdate {
  readonly id: string
  readonly placed_score: number
}

export function isUrgent(urgency: Attention.UrgencyLevel): boolean {
  return urgency >= URGENT_THRESHOLD
}

/**
 * Bumps a non-urgent level by one step for teammate asks/mentions, capped at `high` (7).
 * Never auto-promotes to `urgent` (9) and never downgrades an existing `urgent` (9).
 */
export function oneLevelUp(urgency: Attention.UrgencyLevel): Attention.UrgencyLevel {
  if (urgency === URGENCY.low) return URGENCY.medium
  if (urgency === URGENCY.medium) return URGENCY.high
  return urgency
}

/**
 * Resolves the next urgency and human-override flag.
 * Human writes always win and mark `human_urgency_override = true`.
 * Agent writes never override a human-overridden urgency (neither upward nor downward).
 */
export function resolveUrgency(
  current: { readonly urgency: Attention.UrgencyLevel; readonly human_urgency_override: boolean } | undefined,
  incoming: Attention.UrgencyLevel,
  actor: Attention.ActorKind,
  teammateBoost = false,
): { readonly urgency: Attention.UrgencyLevel; readonly human_urgency_override: boolean } {
  if (actor === "human") {
    return { urgency: incoming, human_urgency_override: true }
  }
  if (current?.human_urgency_override) {
    return {
      urgency: current.urgency,
      human_urgency_override: true,
    }
  }
  const candidate = teammateBoost ? oneLevelUp(incoming) : incoming
  return { urgency: candidate, human_urgency_override: false }
}

export function effectiveScore(item: Pick<Attention.Item, "urgency" | "placed_score">): number {
  return item.placed_score ?? item.urgency * RANK_STEP
}

/**
 * Deterministic inbox comparator:
 * 1. Urgent (`>= 9`) always preempts non-urgent, even above manually placed rows.
 * 2. Effective score (`placed_score ?? urgency * 100`) descending.
 * 3. Urgency descending.
 * 4. `updated_at` descending.
 * 5. `id` ascending.
 */
export function compareItems(a: RankableItem, b: RankableItem): number {
  const aUrgent = isUrgent(a.urgency)
  const bUrgent = isUrgent(b.urgency)
  if (aUrgent !== bUrgent) return aUrgent ? -1 : 1

  const scoreDiff = effectiveScore(b) - effectiveScore(a)
  if (scoreDiff !== 0) return scoreDiff

  if (b.urgency !== a.urgency) return b.urgency - a.urgency
  if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

export function sortItems<T extends RankableItem>(items: ReadonlyArray<T>): Array<T> {
  return [...items].sort(compareItems)
}

function computeStrictDescendingScores(upper: number, lower: number, count: number): Array<number> | null {
  if (!(upper > lower)) return null
  const step = (upper - lower) / (count + 1)
  if (!(step > 0)) return null
  const scores: Array<number> = []
  for (let i = 0; i < count; i += 1) {
    const score = upper - step * (i + 1)
    if (!(score < upper && score > lower)) return null
    if (i > 0 && !(score < scores[i - 1])) return null
    scores.push(score)
  }
  return scores
}

/**
 * Computes fractional `placed_score` updates when dragging `itemID` between `beforeID` (above) and
 * `afterID` (below) in a sorted list. When neighbors have distinct scores with float64 midpoint
 * headroom, only `itemID` is updated. When neighbors are tied or float64 precision is exhausted,
 * the local crowded window is widened and re-spaced evenly with strictly descending scores.
 */
export function dropPlaces(
  items: ReadonlyArray<RankableItem>,
  itemID: string,
  beforeID?: string | null,
  afterID?: string | null,
): Array<PlaceUpdate> {
  const target = items.find((entry) => entry.id === itemID)
  if (!target) return []

  const targetUrgent = isUrgent(target.urgency)
  const band = sortItems(items.filter((entry) => entry.id !== itemID && isUrgent(entry.urgency) === targetUrgent))

  const cleanBeforeID = beforeID && beforeID !== itemID ? beforeID : null
  const cleanAfterID = afterID && afterID !== itemID ? afterID : null

  let beforeIdx = cleanBeforeID ? band.findIndex((entry) => entry.id === cleanBeforeID) : -1
  let afterIdx = cleanAfterID ? band.findIndex((entry) => entry.id === cleanAfterID) : -1

  if (beforeIdx < 0 && afterIdx < 0) {
    return []
  }

  if (beforeIdx < 0 && afterIdx >= 0) {
    if (afterIdx === 0) {
      return [{ id: itemID, placed_score: effectiveScore(band[0]) + RANK_STEP }]
    }
    beforeIdx = afterIdx - 1
  }

  if (beforeIdx >= 0 && afterIdx < 0) {
    if (beforeIdx === band.length - 1) {
      return [{ id: itemID, placed_score: effectiveScore(band[beforeIdx]) - RANK_STEP }]
    }
    afterIdx = beforeIdx + 1
  }

  const before = band[beforeIdx]
  const after = band[afterIdx]
  const hi = effectiveScore(before)
  const lo = effectiveScore(after)

  if (hi > lo) {
    const mid = (hi + lo) / 2
    if (mid < hi && mid > lo) {
      return [{ id: itemID, placed_score: mid }]
    }
  }

  let runStart = Math.min(beforeIdx, afterIdx)
  let runEnd = Math.max(beforeIdx, afterIdx)
  while (runStart > 0 && effectiveScore(band[runStart - 1]) === effectiveScore(band[runStart])) {
    runStart -= 1
  }
  while (runEnd + 1 < band.length && effectiveScore(band[runEnd + 1]) === effectiveScore(band[runEnd])) {
    runEnd += 1
  }

  while (true) {
    const upper = runStart > 0 ? effectiveScore(band[runStart - 1]) : effectiveScore(band[runStart]) + RANK_STEP
    const lower = runEnd + 1 < band.length ? effectiveScore(band[runEnd + 1]) : effectiveScore(band[runEnd]) - RANK_STEP
    const splitIdx = Math.min(beforeIdx, afterIdx) + 1
    const beforeRun = band.slice(runStart, splitIdx)
    const afterRun = band.slice(splitIdx, runEnd + 1)
    const combinedIDs = [...beforeRun.map((entry) => entry.id), itemID, ...afterRun.map((entry) => entry.id)]
    const scores = computeStrictDescendingScores(upper, lower, combinedIDs.length)
    if (scores) {
      return combinedIDs.map((id, index) => ({
        id,
        placed_score: scores[index],
      }))
    }
    const canExpandLeft = runStart > 0
    const canExpandRight = runEnd + 1 < band.length
    if (!canExpandLeft && !canExpandRight) {
      const topScore = effectiveScore(band[0]) + RANK_STEP
      return combinedIDs.map((id, index) => ({
        id,
        placed_score: topScore - index * RANK_STEP,
      }))
    }
    if (canExpandLeft) runStart -= 1
    if (canExpandRight) runEnd += 1
  }
}
