export type SourceKind = "decision" | "thread" | "mention" | "board" | "external"

export type SourceProvider = "coordinator" | "thread" | "teammate" | "gmail" | "slack" | "linear" | "github" | "mcp"

export type Bucket = "needs_you" | "in_progress" | "later" | "done"

export type UrgencyLevel = 2 | 5 | 7 | 9

export type AutonomyMode = "review_when_done" | "act_and_notify" | "background"

export type ViewMode = "inbox" | "board" | "digest"

export type ChecklistStepState = "done" | "active" | "pending"

export type ChecklistStep = {
  text: string
  state: ChecklistStepState
}

export type DecisionOption = {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export type AttentionItem = {
  id: string
  dedup_key: string
  source_kind: SourceKind
  source_provider: SourceProvider | null
  space_id: string | null
  project_id: string | null
  thread_id: string | null
  decision_id: string | null
  bucket: Bucket
  urgency: UrgencyLevel
  human_urgency_override: boolean
  placed_score: number | null
  snoozed_until: number | null
  claimed_by_user_id: string | null
  claimed_by_name: string | null
  title: string
  sender_name: string | null
  summary_context: string
  summary_done_json: string
  options_json: string
  draft_text: string | null
  hidden: boolean
  hidden_reason: string | null
  human_visibility_override: boolean
  autonomy_mode: AutonomyMode
  agent_epoch: number
  expires_at: number | null
  updated_at: number
}

export type UserHubStateResponse = {
  epoch: string
  seq: number
  tenants: unknown[]
  invites: unknown[]
  attention: AttentionItem[]
}

export type HubEventPayload = {
  type: string
  id?: string
  item_id?: string
  item?: AttentionItem
  dedup_key?: string
  bucket?: Bucket | string
  urgency?: UrgencyLevel | number
  hidden?: boolean
  reason?: string
  status?: string
  space_id?: string
  project_id?: string
  thread_id?: string
  decision_id?: string
  title?: string
  draft_text?: string | null
  claimed_by_user_id?: string | null
  snoozed_until?: number | null
  autonomy_mode?: AutonomyMode | string
}

export type HubEvent = {
  seq: number
  id: string
  at: number
  payload: HubEventPayload
}

export type HubWsFrame =
  | { type: "hello"; epoch: string; head: number }
  | { type: "events"; events: HubEvent[] }
  | { type: "live"; head: number }
  | { type: "resync"; epoch: string; head: number }
  | { type: "pong" }

export type OutboundActionResponse = {
  id: string
  execute_at: number
  status: "pending" | "executed" | "cancelled"
  restored_draft?: string | null
}

export type MemoryFileRecord = {
  path: string
  content: string
  memoryType: string
  version: number
  updatedAt?: number
}

export type MemoryGateRequest = {
  profile: string
  command: string
  urgency: UrgencyLevel | number
}

export type MemoryGateResponse = {
  admit: boolean
  queued_ms: number
  pressure?: string
  fail_open?: boolean
}

export type McpJsonRpcRequest = {
  jsonrpc: "2.0"
  id: string | number
  method: string
  params?: object
}

export type McpJsonRpcResponse = {
  jsonrpc: "2.0"
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export const ALL_FEATURES = [
  "BWF-3302",
  "BWF-3303",
  "BWF-3304",
  "BWF-3305",
  "BWF-3306",
  "BWF-3307",
  "BWF-3308",
  "BWF-3309",
  "BWF-3310",
  "BWF-3311",
  "BWF-3312",
  "BWF-3313",
  "BWF-3314",
] as const

export type FeatureID = (typeof ALL_FEATURES)[number]

export const ALL_MILESTONES = ["M1", "M2", "M3", "M4", "M5"] as const

export type MilestoneID = (typeof ALL_MILESTONES)[number]

export const ALL_TIERS = [1, 2, 3, 4] as const

export type TierNumber = (typeof ALL_TIERS)[number]

export const FEATURE_MILESTONE: Record<FeatureID, MilestoneID> = {
  "BWF-3302": "M1",
  "BWF-3303": "M1",
  "BWF-3304": "M1",
  "BWF-3305": "M2",
  "BWF-3306": "M2",
  "BWF-3307": "M2",
  "BWF-3308": "M3",
  "BWF-3309": "M3",
  "BWF-3310": "M3",
  "BWF-3311": "M4",
  "BWF-3312": "M4",
  "BWF-3313": "M5",
  "BWF-3314": "M5",
}

export type RecordedRequest = {
  id: string
  method: string
  path: string
  query: string
  headers: Record<string, string>
  bodyText: string
  bodyJson: unknown
  timestamp: number
}

export type ProviderFaultMode = "ok" | "timeout" | "http_500"

export type TriageFaultMode = "ok" | "timeout" | "malformed_json" | "http_500"

export type SttFaultMode = "ok" | "timeout" | "http_503"

export type RunConfig = {
  gatewayUrl: string
  daemonUrl: string
  authUrl: string
  memoryGateSock: string
  desktopBin: string
  tokenAlice: string
  tokenBob: string
  tokenViewer: string
  agentToken: string
  userIdAlice: string
  userIdBob: string
  spaceA: string
  spaceB: string
  projectA: string
  artifactsDir: string
}

export type HttpResponse<T = unknown> = {
  status: number
  ok: boolean
  headers: Headers
  text: string
  json: T | null
}

export type TestResult = {
  id: string
  tier: TierNumber
  milestone: MilestoneID
  features: readonly FeatureID[]
  title: string
  status: "passed" | "failed" | "skipped"
  durationMs: number
  error?: string
}

export type SuiteSummary = {
  total: number
  passed: number
  failed: number
  skipped: number
  durationMs: number
  results: TestResult[]
}

export type JsonRecord = {
  id?: string
  name?: string
  title?: string
  status?: string
  dedup_key?: string
  space_id?: string
  tenant_id?: string
  urgency?: number
  hide?: boolean
  reason?: string
  approved?: boolean
  ignored?: boolean
  reopened?: boolean
  expired?: boolean
  ok?: boolean
  noop?: boolean
  conflict?: boolean
  revoked?: boolean
  handle?: string
  decision_id?: string
  option_id?: string
  session_token?: string
  token?: string
  actor_user_id?: string
  fail_open_count?: number
  paused_count?: number
  admitted_count?: number
  queued_count?: number
  mem_available_mb?: number
  psi_some_avg10?: number
  prompt?: string
  view?: ViewMode
  version?: number
  bucket?: string
  admit?: boolean
  fail_open?: boolean
  current?: unknown
  result?: unknown
  tools?: readonly unknown[]
  decisions?: readonly unknown[]
  spaces?: readonly unknown[]
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

export function asRecord(value: unknown): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const out: JsonRecord = {}
  if ("id" in value && typeof value.id === "string") out.id = value.id
  if ("name" in value && typeof value.name === "string") out.name = value.name
  if ("title" in value && typeof value.title === "string") out.title = value.title
  if ("status" in value && typeof value.status === "string") out.status = value.status
  if ("dedup_key" in value && typeof value.dedup_key === "string") out.dedup_key = value.dedup_key
  if ("space_id" in value && typeof value.space_id === "string") out.space_id = value.space_id
  if ("tenant_id" in value && typeof value.tenant_id === "string") out.tenant_id = value.tenant_id
  if ("urgency" in value && typeof value.urgency === "number") out.urgency = value.urgency
  if ("hide" in value && typeof value.hide === "boolean") out.hide = value.hide
  if ("reason" in value && typeof value.reason === "string") out.reason = value.reason
  if ("approved" in value && typeof value.approved === "boolean") out.approved = value.approved
  if ("ignored" in value && typeof value.ignored === "boolean") out.ignored = value.ignored
  if ("reopened" in value && typeof value.reopened === "boolean") out.reopened = value.reopened
  if ("expired" in value && typeof value.expired === "boolean") out.expired = value.expired
  if ("ok" in value && typeof value.ok === "boolean") out.ok = value.ok
  if ("noop" in value && typeof value.noop === "boolean") out.noop = value.noop
  if ("conflict" in value && typeof value.conflict === "boolean") out.conflict = value.conflict
  if ("revoked" in value && typeof value.revoked === "boolean") out.revoked = value.revoked
  if ("handle" in value && typeof value.handle === "string") out.handle = value.handle
  if ("decision_id" in value && typeof value.decision_id === "string") out.decision_id = value.decision_id
  if ("option_id" in value && typeof value.option_id === "string") out.option_id = value.option_id
  if ("session_token" in value && typeof value.session_token === "string") out.session_token = value.session_token
  if ("token" in value && typeof value.token === "string") out.token = value.token
  if ("actor_user_id" in value && typeof value.actor_user_id === "string") out.actor_user_id = value.actor_user_id
  if ("fail_open_count" in value && typeof value.fail_open_count === "number")
    out.fail_open_count = value.fail_open_count
  if ("paused_count" in value && typeof value.paused_count === "number") out.paused_count = value.paused_count
  if ("admitted_count" in value && typeof value.admitted_count === "number") out.admitted_count = value.admitted_count
  if ("queued_count" in value && typeof value.queued_count === "number") out.queued_count = value.queued_count
  if ("mem_available_mb" in value && typeof value.mem_available_mb === "number")
    out.mem_available_mb = value.mem_available_mb
  if ("psi_some_avg10" in value && typeof value.psi_some_avg10 === "number") out.psi_some_avg10 = value.psi_some_avg10
  if ("prompt" in value && typeof value.prompt === "string") out.prompt = value.prompt
  if ("view" in value && (value.view === "inbox" || value.view === "board" || value.view === "digest")) {
    out.view = value.view
  }
  if ("version" in value && typeof value.version === "number") out.version = value.version
  if ("bucket" in value && typeof value.bucket === "string") out.bucket = value.bucket
  if ("admit" in value && typeof value.admit === "boolean") out.admit = value.admit
  if ("fail_open" in value && typeof value.fail_open === "boolean") out.fail_open = value.fail_open
  if ("current" in value) out.current = value.current
  if ("result" in value) out.result = value.result
  if ("tools" in value && isUnknownArray(value.tools)) out.tools = value.tools
  if ("decisions" in value && isUnknownArray(value.decisions)) out.decisions = value.decisions
  if ("spaces" in value && isUnknownArray(value.spaces)) out.spaces = value.spaces
  return out
}

export function isFeatureID(value: string): value is FeatureID {
  return (ALL_FEATURES as readonly string[]).includes(value)
}

export function isMilestoneID(value: string): value is MilestoneID {
  return (ALL_MILESTONES as readonly string[]).includes(value)
}

export function isTierNumber(value: number): value is TierNumber {
  return (ALL_TIERS as readonly number[]).includes(value)
}
