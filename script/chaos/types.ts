export type ChaosTier = 1 | 2 | 3

export type ChaosMode = "integrated" | "live" | "dev-backend"

export interface ChaosConfig {
  readonly seed: number
  readonly tiers: ReadonlyArray<ChaosTier>
  readonly mode: ChaosMode
  readonly bots: number
  readonly desktops: number
  readonly durationSec: number
  readonly faultRate: number
  readonly convergenceIntervalSec: number
  readonly gatewayUrl?: string
  readonly authUrl?: string
  readonly token?: string
  readonly tenantID?: string
  readonly desktopBin?: string
  readonly outDir: string
  readonly film: boolean
  readonly gremlinSteps: number
  readonly llmProvider?: "gemini" | "anthropic" | "openai" | "heuristic"
  readonly llmEndpoint?: string
  readonly replayPath?: string
  readonly shrinkPath?: string
}

export type FindingSeverity = "critical" | "high" | "medium" | "low"

export type ChaosDetailPrimitive = string | number | boolean | null | undefined

export type ChaosDetailValue =
  | ChaosDetailPrimitive
  | ReadonlyArray<ChaosDetailPrimitive | Readonly<Record<string, ChaosDetailPrimitive>>>

export interface ChaosFinding {
  readonly id: string
  readonly tier: ChaosTier
  readonly severity: FindingSeverity
  readonly category:
    | "server-5xx"
    | "rbac-breach"
    | "race-condition"
    | "idempotency-violation"
    | "desync"
    | "metamorphic-mismatch"
    | "monotonicity"
    | "resource-leak"
    | "client-crash"
    | "client-freeze"
    | "client-sync-miss"
    | "backend-log-error"
    | "frame-stall"
    | "ui-audit"
    | "ui-tarpit"
    | "gremlin-anomaly"
    | "protocol-violation"
  readonly message: string
  readonly timestampMs: number
  readonly seed: number
  readonly detail?: Readonly<Record<string, ChaosDetailValue>>
}

export interface ReplayEvent {
  readonly seq: number
  readonly ts: number
  readonly tier: ChaosTier
  readonly actor: string
  readonly action: string
  readonly payload?: unknown
  readonly fault?: string
  readonly outcome?: string
}

export interface ProxyStats {
  httpRequests: number
  httpFaultsInjected: number
  wsConnections: number
  wsFramesIn: number
  wsFramesOut: number
  wsFramesDropped: number
  wsFramesDelayed: number
  wsFramesCorrupted: number
  wsForcedCloses: number
}

export interface Tier1Stats {
  readonly bots: number
  readonly surfacesHit: ReadonlyArray<string>
  readonly httpSent: number
  readonly http2xx: number
  readonly http4xx: number
  readonly http5xx: number
  readonly httpReal5xx: number
  readonly httpNetworkErrors: number
  readonly rbacProbes: number
  readonly rbacBreaches: number
  readonly wsCommandsSent: number
  readonly wsEventsReceived: number
  readonly userHubEventsReceived: number
  readonly wsReconnects: number
  readonly convergenceChecks: number
  readonly convergencePassed: number
  readonly metamorphicChecks: number
  readonly metamorphicPassed: number
  readonly idempotencyChecks: number
  readonly idempotencyPassed: number
  readonly rssDeltaMb: number
}

export interface Tier2Stats {
  readonly desktopsLaunched: number
  readonly signedIn: boolean
  readonly desktopConnected: boolean
  readonly canaryRendered: boolean
  readonly canaryText?: string
  readonly postStormCanaryRendered: boolean
  readonly postStormCanaryText?: string
  readonly actionsExecuted: number
  readonly tarpitEscapes: number
  readonly auditChecks: number
  readonly auditFindingsTotal: number
  readonly uniqueAuditFindings: number
  readonly maxFrameDeltaMs: number
  readonly maxDesktopRssMb: number
  readonly crashes: number
  readonly filmPath?: string
  readonly screenshotPaths: ReadonlyArray<string>
}

export interface Tier3Stats {
  readonly provider: string
  readonly personasRun: ReadonlyArray<string>
  readonly stepsExecuted: number
  readonly screenshotsAttached: number
  readonly screenshotPaths: ReadonlyArray<string>
  readonly anomaliesReported: number
}

export interface ReplayStats {
  readonly sourcePath: string
  readonly replayedEvents: number
  readonly replayedHttp: number
  readonly replayedWs: number
  readonly replayedUi: number
  readonly orderedActions: ReadonlyArray<string>
}

export interface ShrinkStats {
  readonly sourcePath: string
  readonly originalEvents: number
  readonly minimalEvents: number
  readonly iterations: number
  readonly minimalReplayPath: string
}

export interface ChaosReport {
  readonly runId: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly config: ChaosConfig
  readonly proxy: ProxyStats
  readonly tier1?: Tier1Stats
  readonly tier2?: Tier2Stats
  readonly tier3?: Tier3Stats
  readonly replay?: ReplayStats
  readonly shrink?: ShrinkStats
  readonly findings: ReadonlyArray<ChaosFinding>
  readonly replayLogPath: string
  readonly passed: boolean
}
