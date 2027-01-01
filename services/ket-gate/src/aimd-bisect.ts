export type AimdBounds = {
  readonly floor: number
  readonly ceiling: number
}

export const DEFAULT_AIMD_BOUNDS: AimdBounds = { floor: 1, ceiling: 8 }

/**
 * AIMD batch window controller (Zuul / Chiu-Jain):
 * Additive increase (+1) on green Tier-2 batches; multiplicative decrease (floor(k/2)) on red.
 */
export function nextAimdWindow(current: number, passed: boolean, bounds: AimdBounds = DEFAULT_AIMD_BOUNDS) {
  if (passed) return Math.min(bounds.ceiling, Math.max(bounds.floor, current) + 1)
  return Math.min(bounds.ceiling, Math.max(bounds.floor, Math.floor(current / 2)))
}

export type BisectObservation = {
  readonly prefixEndIndex: number
  readonly passed: boolean
}

export type BayesianBisectResult = {
  readonly posteriors: { readonly bundleId: string; readonly probability: number }[]
  readonly topBundleId: string
  readonly topProbability: number
  readonly readyToRevert: boolean
  readonly nextSplitIndex: number
}

/**
 * Flake-aware Bayesian noisy binary search (Burnashev-Zigangirov / Google SafeRevert ICST '24).
 * Computes posterior culprit probabilities over `bundleIds` given prefix test observations,
 * gating automated revert on `confidenceThreshold` (default 0.99).
 */
export function evaluateBayesianCulprit(opts: {
  bundleIds: string[]
  observations: BisectObservation[]
  flakeRate?: number
  detectRate?: number
  confidenceThreshold?: number
}): BayesianBisectResult {
  const n = opts.bundleIds.length
  if (n === 0) throw new Error("bundleIds must not be empty")

  const pFlake = opts.flakeRate ?? 0.02
  const pDetect = opts.detectRate ?? 0.98
  const threshold = opts.confidenceThreshold ?? 0.99
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error("confidenceThreshold must be in (0, 1]")
  }

  for (const obs of opts.observations) {
    if (!Number.isInteger(obs.prefixEndIndex) || obs.prefixEndIndex < 0 || obs.prefixEndIndex >= n) {
      throw new Error(`prefixEndIndex must be an integer in [0, ${n - 1}]`)
    }
  }

  const weights = new Array<number>(n).fill(1 / n)

  for (const obs of opts.observations) {
    let total = 0
    for (let i = 0; i < n; i++) {
      const inPrefix = i <= obs.prefixEndIndex
      const likelihood = obs.passed ? (inPrefix ? 1 - pDetect : 1 - pFlake) : inPrefix ? pDetect : pFlake
      weights[i] = weights[i] * likelihood
      total += weights[i]
    }
    if (total > 0) {
      for (let i = 0; i < n; i++) {
        weights[i] = weights[i] / total
      }
    }
  }

  let topIdx = 0
  for (let i = 1; i < n; i++) {
    if (weights[i] > weights[topIdx]) topIdx = i
  }

  // Ask where a pass is as likely as a failure, because that answer says the most. Around a suspect that alternates
  // between its own commit and the one before it, which tells them apart. The last one is known to fail already.
  let nextSplitIndex = 0
  let cumulative = 0
  let distance = Number.POSITIVE_INFINITY
  for (let i = 0; i < n - 1; i++) {
    cumulative += weights[i]
    if (Math.abs(cumulative - 0.5) < distance) {
      distance = Math.abs(cumulative - 0.5)
      nextSplitIndex = i
    }
  }

  const hasFailingCoverage = opts.observations.some((obs) => !obs.passed && topIdx <= obs.prefixEndIndex)

  return {
    posteriors: opts.bundleIds.map((bundleId, idx) => ({
      bundleId,
      probability: Number(weights[idx].toFixed(6)),
    })),
    topBundleId: opts.bundleIds[topIdx],
    topProbability: Number(weights[topIdx].toFixed(6)),
    readyToRevert: hasFailingCoverage && weights[topIdx] >= threshold,
    nextSplitIndex,
  }
}
