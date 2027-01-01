import type { TestCase } from "../lib/harness.ts"
import { ALL_FEATURES } from "../lib/types.ts"
import type { FeatureID, TierNumber } from "../lib/types.ts"
import { TIER1_M1_M2_TESTS } from "./tier1_m1_m2.ts"
import { TIER1_M3_M5_TESTS } from "./tier1_m3_m5.ts"
import { TIER2_M1_M2_TESTS } from "./tier2_m1_m2.ts"
import { TIER2_M3_M5_TESTS } from "./tier2_m3_m5.ts"
import { TIER3_PAIRWISE_TESTS } from "./tier3_pairwise.ts"
import { TIER4_SCENARIO_TESTS } from "./tier4_scenarios.ts"

export const ALL_SUITES: readonly TestCase[] = [
  ...TIER1_M1_M2_TESTS,
  ...TIER1_M3_M5_TESTS,
  ...TIER2_M1_M2_TESTS,
  ...TIER2_M3_M5_TESTS,
  ...TIER3_PAIRWISE_TESTS,
  ...TIER4_SCENARIO_TESTS,
]

export type CoverageAudit = {
  total: number
  byTier: Record<TierNumber, number>
  byFeatureTier1: Record<FeatureID, number>
  byFeatureTier2: Record<FeatureID, number>
  byFeatureTier3: Record<FeatureID, number>
  byFeatureTier4: Record<FeatureID, number>
  byFeatureAll: Record<FeatureID, number>
  duplicateIds: string[]
  meetsThresholds: boolean
  deficits: string[]
}

function emptyFeatureCounts(): Record<FeatureID, number> {
  return {
    "BWF-3302": 0,
    "BWF-3303": 0,
    "BWF-3304": 0,
    "BWF-3305": 0,
    "BWF-3306": 0,
    "BWF-3307": 0,
    "BWF-3308": 0,
    "BWF-3309": 0,
    "BWF-3310": 0,
    "BWF-3311": 0,
    "BWF-3312": 0,
    "BWF-3313": 0,
    "BWF-3314": 0,
  }
}

export function auditCoverage(suites: readonly TestCase[] = ALL_SUITES): CoverageAudit {
  const byTier: Record<TierNumber, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
  const byFeatureTier1 = emptyFeatureCounts()
  const byFeatureTier2 = emptyFeatureCounts()
  const byFeatureTier3 = emptyFeatureCounts()
  const byFeatureTier4 = emptyFeatureCounts()
  const byFeatureAll = emptyFeatureCounts()
  const seenIds = new Set<string>()
  const duplicateIdSet = new Set<string>()

  for (const tc of suites) {
    if (seenIds.has(tc.id)) {
      duplicateIdSet.add(tc.id)
    }
    seenIds.add(tc.id)
    byTier[tc.tier] += 1
    for (const feature of tc.features) {
      byFeatureAll[feature] += 1
      if (tc.tier === 1) byFeatureTier1[feature] += 1
      if (tc.tier === 2) byFeatureTier2[feature] += 1
      if (tc.tier === 3) byFeatureTier3[feature] += 1
      if (tc.tier === 4) byFeatureTier4[feature] += 1
    }
  }

  const duplicateIds = [...duplicateIdSet]
  const deficits: string[] = []
  for (const id of duplicateIds) {
    deficits.push(`Duplicate test ID: ${id}`)
  }
  if (byTier[1] < 65) deficits.push(`Tier 1 total ${byTier[1]} < 65`)
  if (byTier[2] < 65) deficits.push(`Tier 2 total ${byTier[2]} < 65`)
  if (byTier[3] < 12) deficits.push(`Tier 3 total ${byTier[3]} < 12`)
  if (byTier[4] < 7) deficits.push(`Tier 4 total ${byTier[4]} < 7`)

  for (const feature of ALL_FEATURES) {
    if (byFeatureTier1[feature] < 5) {
      deficits.push(`${feature} Tier 1 count ${byFeatureTier1[feature]} < 5`)
    }
    if (byFeatureTier2[feature] < 5) {
      deficits.push(`${feature} Tier 2 count ${byFeatureTier2[feature]} < 5`)
    }
    if (byFeatureTier3[feature] < 1) {
      deficits.push(`${feature} Tier 3 count ${byFeatureTier3[feature]} < 1`)
    }
    if (byFeatureTier4[feature] < 1) {
      deficits.push(`${feature} Tier 4 count ${byFeatureTier4[feature]} < 1`)
    }
  }

  return {
    total: suites.length,
    byTier,
    byFeatureTier1,
    byFeatureTier2,
    byFeatureTier3,
    byFeatureTier4,
    byFeatureAll,
    duplicateIds,
    meetsThresholds: deficits.length === 0,
    deficits,
  }
}
