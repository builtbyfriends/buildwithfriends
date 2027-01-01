export * as Attention from "./attention.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const SourceKind = Schema.Literals(["decision", "thread", "mention", "board", "external"])
export type SourceKind = typeof SourceKind.Type

export const Bucket = Schema.Literals(["needs_you", "in_progress", "later", "done"])
export type Bucket = typeof Bucket.Type

export const UrgencyLevel = Schema.Literals([2, 5, 7, 9])
export type UrgencyLevel = typeof UrgencyLevel.Type

export const AutonomyMode = Schema.Literals(["review_when_done", "act_and_notify", "background"])
export type AutonomyMode = typeof AutonomyMode.Type

export const ViewMode = Schema.Literals(["inbox", "board", "digest"])
export type ViewMode = typeof ViewMode.Type

export const DoneStepState = Schema.Literals(["done", "active", "pending"])
export type DoneStepState = typeof DoneStepState.Type

export const ActorKind = Schema.Literals(["agent", "human"])
export type ActorKind = typeof ActorKind.Type

export const DoneStep = Schema.Struct({
  text: Schema.String,
  state: DoneStepState,
}).annotate({ identifier: "Bwf.Attention.DoneStep" })
export type DoneStep = typeof DoneStep.Type

export const DecisionOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: optional(Schema.String),
  recommended: optional(Schema.Boolean),
}).annotate({ identifier: "Bwf.Attention.DecisionOption" })
export type DecisionOption = typeof DecisionOption.Type

export class Item extends Schema.Class<Item>("Bwf.Attention.Item")({
  id: Schema.String,
  dedup_key: Schema.String,
  source_kind: SourceKind,
  source_provider: Schema.NullOr(Schema.String),
  space_id: Schema.NullOr(Schema.String),
  project_id: Schema.NullOr(Schema.String),
  thread_id: Schema.NullOr(Schema.String),
  decision_id: Schema.NullOr(Schema.String),
  bucket: Bucket,
  urgency: UrgencyLevel,
  human_urgency_override: Schema.Boolean,
  placed_score: Schema.NullOr(Schema.Number),
  snoozed_until: Schema.NullOr(Schema.Number),
  claimed_by_user_id: Schema.NullOr(Schema.String),
  claimed_by_name: Schema.NullOr(Schema.String),
  title: Schema.String,
  sender_name: Schema.NullOr(Schema.String),
  summary_context: Schema.String,
  summary_done_json: Schema.String,
  options_json: Schema.String,
  draft_text: Schema.NullOr(Schema.String),
  hidden: Schema.Boolean,
  hidden_reason: Schema.NullOr(Schema.String),
  human_visibility_override: Schema.Boolean,
  autonomy_mode: AutonomyMode,
  agent_epoch: NonNegativeInt,
  expires_at: Schema.NullOr(Schema.Number),
  updated_at: Schema.Number,
}) {}

export const UpsertItem = Schema.Struct({
  id: optional(Schema.String),
  dedup_key: Schema.String.check(Schema.isNonEmpty()),
  source_kind: optional(SourceKind),
  source_provider: optional(Schema.NullOr(Schema.String)),
  space_id: optional(Schema.NullOr(Schema.String)),
  project_id: optional(Schema.NullOr(Schema.String)),
  thread_id: optional(Schema.NullOr(Schema.String)),
  decision_id: optional(Schema.NullOr(Schema.String)),
  bucket: optional(Bucket),
  urgency: optional(UrgencyLevel),
  human_urgency_override: optional(Schema.Boolean),
  placed_score: optional(Schema.NullOr(Schema.Number)),
  snoozed_until: optional(Schema.NullOr(Schema.Number)),
  claimed_by_user_id: optional(Schema.NullOr(Schema.String)),
  claimed_by_name: optional(Schema.NullOr(Schema.String)),
  title: optional(Schema.String),
  sender_name: optional(Schema.NullOr(Schema.String)),
  summary_context: optional(Schema.String),
  summary_done_json: optional(Schema.String),
  options_json: optional(Schema.String),
  draft_text: optional(Schema.NullOr(Schema.String)),
  hidden: optional(Schema.Boolean),
  hidden_reason: optional(Schema.NullOr(Schema.String)),
  human_visibility_override: optional(Schema.Boolean),
  autonomy_mode: optional(AutonomyMode),
  expires_at: optional(Schema.NullOr(Schema.Number)),
  updated_at: optional(Schema.Number),
}).annotate({ identifier: "Bwf.Attention.UpsertItem" })
export type UpsertItem = typeof UpsertItem.Type

export const UpsertInput = Schema.Struct({
  item: UpsertItem,
  actor: ActorKind,
  epoch: optional(NonNegativeInt),
  teammate_boost: optional(Schema.Boolean),
}).annotate({ identifier: "Bwf.Attention.UpsertInput" })
export type UpsertInput = typeof UpsertInput.Type

export const ActionKind = Schema.Literals([
  "archive",
  "undo",
  "snooze",
  "reopen",
  "set_bucket",
  "set_urgency",
  "set_autonomy",
  "set_draft",
  "claim",
  "unclaim",
  "hide",
  "hide_and_remember",
  "unhide",
  "restore",
  "restore_and_remember",
  "choose_option",
  "global_allow",
  "global_deny",
  "reopen_toast",
  "remove",
])
export type ActionKind = typeof ActionKind.Type

export const ActionInput = Schema.Struct({
  id: optional(Schema.String),
  action: ActionKind,
  bucket: optional(Bucket),
  urgency: optional(UrgencyLevel),
  snoozed_until: optional(Schema.NullOr(Schema.Number)),
  autonomy_mode: optional(AutonomyMode),
  draft_text: optional(Schema.NullOr(Schema.String)),
  claimed_by_user_id: optional(Schema.NullOr(Schema.String)),
  claimed_by_name: optional(Schema.NullOr(Schema.String)),
  hidden_reason: optional(Schema.NullOr(Schema.String)),
  option_id: optional(Schema.String),
  remember: optional(Schema.Boolean),
  rule_text: optional(Schema.String),
  rule: optional(Schema.String),
  scope: optional(Schema.Literals(["personal", "space"])),
  payload: optional(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: "Bwf.Attention.ActionInput" })
export type ActionInput = typeof ActionInput.Type

export const ReorderInput = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  before_id: optional(Schema.NullOr(Schema.String)),
  after_id: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Attention.ReorderInput" })
export type ReorderInput = typeof ReorderInput.Type

export const WipeSpaceInput = Schema.Struct({
  space_id: Schema.String.check(Schema.isNonEmpty()),
}).annotate({ identifier: "Bwf.Attention.WipeSpaceInput" })
export type WipeSpaceInput = typeof WipeSpaceInput.Type

export const OutboundStatus = Schema.Literals(["pending", "cancelled", "executed"])
export type OutboundStatus = typeof OutboundStatus.Type

export class OutboundAction extends Schema.Class<OutboundAction>("Bwf.Attention.OutboundAction")({
  id: Schema.String,
  tenant_id: Schema.String,
  actor_user_id: Schema.String,
  action_kind: Schema.String,
  target_provider: Schema.NullOr(Schema.String),
  attention_id: Schema.NullOr(Schema.String),
  thread_id: Schema.NullOr(Schema.String),
  decision_id: Schema.NullOr(Schema.String),
  status: OutboundStatus,
  payload_json: Schema.String,
  draft_snapshot: Schema.NullOr(Schema.String),
  execute_at: Schema.Number,
  created_at: Schema.Number,
  executed_at: Schema.NullOr(Schema.Number),
  cancelled_at: Schema.NullOr(Schema.Number),
  audit_result_json: Schema.NullOr(Schema.String),
}) {}

export const ScheduleOutboundInput = Schema.Struct({
  action_kind: optional(Schema.String.check(Schema.isNonEmpty())),
  action: optional(Schema.String.check(Schema.isNonEmpty())),
  target_provider: optional(Schema.NullOr(Schema.String)),
  provider: optional(Schema.NullOr(Schema.String)),
  attention_id: optional(Schema.NullOr(Schema.String)),
  thread_id: optional(Schema.NullOr(Schema.String)),
  decision_id: optional(Schema.NullOr(Schema.String)),
  payload: optional(Schema.Unknown),
  draft_snapshot: optional(Schema.NullOr(Schema.String)),
  draft_text: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Attention.ScheduleOutboundInput" })
export type ScheduleOutboundInput = typeof ScheduleOutboundInput.Type

export const CancelOutboundResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literal("cancelled"),
  restored_draft: Schema.NullOr(Schema.String),
  cancelled_at: Schema.Number,
}).annotate({ identifier: "Bwf.Attention.CancelOutboundResult" })
export type CancelOutboundResult = typeof CancelOutboundResult.Type

export const HandoffInput = Schema.Struct({
  target_user_id: Schema.String.check(Schema.isNonEmpty()),
  draft_text: optional(Schema.NullOr(Schema.String)),
  note: optional(Schema.String),
  title: optional(Schema.String),
  summary_context: optional(Schema.String),
  summary_done_json: optional(Schema.String),
  options_json: optional(Schema.String),
  urgency: optional(UrgencyLevel),
  source_kind: optional(SourceKind),
  project_id: optional(Schema.NullOr(Schema.String)),
  thread_id: optional(Schema.NullOr(Schema.String)),
  decision_id: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Attention.HandoffInput" })
export type HandoffInput = typeof HandoffInput.Type

export const HandoffResult = Schema.Struct({
  ok: Schema.Literal(true),
  attention_id: Schema.String,
  target_user_id: Schema.String,
  urgency: UrgencyLevel,
  item: Item,
}).annotate({ identifier: "Bwf.Attention.HandoffResult" })
export type HandoffResult = typeof HandoffResult.Type

export class AgentTokenInfo extends Schema.Class<AgentTokenInfo>("Bwf.Attention.AgentTokenInfo")({
  id: Schema.String,
  name: Schema.String,
  token_prefix: Schema.String,
  tenant_id: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  created_at: Schema.Number,
  last_used_at: Schema.NullOr(Schema.Number),
  expires_at: Schema.NullOr(Schema.Number),
  revoked_at: Schema.NullOr(Schema.Number),
}) {}

export const CreateAgentTokenInput = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  tenant_id: optional(Schema.String.check(Schema.isNonEmpty())),
  space_id: optional(Schema.String.check(Schema.isNonEmpty())),
  scopes: optional(Schema.Array(Schema.String.check(Schema.isNonEmpty()))),
  expires_in_s: optional(Schema.Number),
}).annotate({ identifier: "Bwf.Attention.CreateAgentTokenInput" })
export type CreateAgentTokenInput = typeof CreateAgentTokenInput.Type

export const CreateAgentTokenResult = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  token: Schema.String,
  token_prefix: Schema.String,
  tenant_id: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  created_at: Schema.Number,
  expires_at: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "Bwf.Attention.CreateAgentTokenResult" })
export type CreateAgentTokenResult = typeof CreateAgentTokenResult.Type

export const PersonalMemoryType = Schema.Literals(["user", "feedback", "project", "reference"])
export type PersonalMemoryType = typeof PersonalMemoryType.Type

export const PersonalMemoryFile = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  memory_type: PersonalMemoryType,
  version: Schema.Number,
  updated_by: Schema.String,
  updated_at: Schema.Number,
}).annotate({ identifier: "Bwf.Attention.PersonalMemoryFile" })
export type PersonalMemoryFile = typeof PersonalMemoryFile.Type

export const PersonalMemoryResponse = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  memory_type: PersonalMemoryType,
  version: Schema.Number,
  updated_by: Schema.String,
  updated_at: Schema.Number,
  files: Schema.Array(PersonalMemoryFile),
}).annotate({ identifier: "Bwf.Attention.PersonalMemoryResponse" })
export type PersonalMemoryResponse = typeof PersonalMemoryResponse.Type

export const UpdatePersonalMemoryInput = Schema.Struct({
  path: optional(Schema.String.check(Schema.isNonEmpty())),
  content: Schema.String,
  memory_type: optional(PersonalMemoryType),
  memoryType: optional(PersonalMemoryType),
  expected_version: optional(Schema.Number),
  expectedVersion: optional(Schema.Number),
}).annotate({ identifier: "Bwf.Attention.UpdatePersonalMemoryInput" })
export type UpdatePersonalMemoryInput = typeof UpdatePersonalMemoryInput.Type

export const TeachTrigger = Schema.Literals(["hide_fingerprint", "draft_edit", "recurring_decision"])
export type TeachTrigger = typeof TeachTrigger.Type

export const TeachMemoryInput = Schema.Struct({
  trigger: TeachTrigger,
  scope: optional(Schema.Literals(["personal", "space"])),
  remember: optional(Schema.Boolean),
  path: optional(Schema.String.check(Schema.isNonEmpty())),
  expectedVersion: optional(Schema.Number),
  expected_version: optional(Schema.Number),
  original_draft: optional(Schema.String),
  edited_draft: optional(Schema.String),
  rule: optional(Schema.String),
  question: optional(Schema.String),
  chosen_option: optional(Schema.String),
  condition: optional(Schema.String),
  decision_id: optional(Schema.String),
  option_id: optional(Schema.String),
  sender: optional(Schema.String),
  subject: optional(Schema.String),
  first_line: optional(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "Bwf.Attention.TeachMemoryInput" })
export type TeachMemoryInput = typeof TeachMemoryInput.Type

export const TeachMemoryResult = Schema.Struct({
  ok: Schema.Literal(true),
  saved: Schema.Boolean,
  remembered: Schema.Boolean,
  trigger: TeachTrigger,
  rule: Schema.String,
  rule_line: Schema.String,
  delta: optional(Schema.String),
  version: optional(Schema.Number),
  path: optional(Schema.String),
}).annotate({ identifier: "Bwf.Attention.TeachMemoryResult" })
export type TeachMemoryResult = typeof TeachMemoryResult.Type

export const ViewPreference = Schema.Struct({
  view: ViewMode,
}).annotate({ identifier: "Bwf.Attention.ViewPreference" })
export type ViewPreference = typeof ViewPreference.Type

/** The spotlights that the person has seen, so that each opens by itself once, on any computer. */
export const SpotlightsSeen = Schema.Struct({
  seen: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))).check(Schema.isMaxLength(100)),
}).annotate({ identifier: "Bwf.Attention.SpotlightsSeen" })
export type SpotlightsSeen = typeof SpotlightsSeen.Type

export const TriageScope = Schema.Literals(["personal", "space"])
export type TriageScope = typeof TriageScope.Type

export const TriageClassifierLevel = Schema.Literals([1, 2, 3, 4])
export type TriageClassifierLevel = typeof TriageClassifierLevel.Type

export const TriageConfigInfo = Schema.Struct({
  ok: optional(Schema.Literal(true)),
  scope: TriageScope,
  space_id: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  has_byo_key: Schema.Boolean,
  has_api_key: Schema.Boolean,
  key_preview: Schema.NullOr(Schema.String),
  api_key_masked: Schema.NullOr(Schema.String),
  base_url: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  updated_at: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "Bwf.Attention.TriageConfigInfo" })
export type TriageConfigInfo = typeof TriageConfigInfo.Type

export const UpdateTriageConfigInput = Schema.Struct({
  scope: optional(TriageScope),
  space_id: optional(Schema.String.check(Schema.isNonEmpty())),
  tenant_id: optional(Schema.String.check(Schema.isNonEmpty())),
  enabled: optional(Schema.Boolean),
  api_key: optional(Schema.NullOr(Schema.String)),
  base_url: optional(Schema.NullOr(Schema.String)),
  model: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "Bwf.Attention.UpdateTriageConfigInput" })
export type UpdateTriageConfigInput = typeof UpdateTriageConfigInput.Type

export const TriageClassifyInput = Schema.Struct({
  sender: optional(Schema.String),
  subject: optional(Schema.String),
  body: optional(Schema.String),
  thread_context: optional(Schema.String),
  nearby_context: optional(Schema.Array(Schema.String)),
  standing_rules: optional(Schema.Array(Schema.String)),
  scope: optional(TriageScope),
  space_id: optional(Schema.String.check(Schema.isNonEmpty())),
  tenant_id: optional(Schema.String.check(Schema.isNonEmpty())),
  project_id: optional(Schema.String.check(Schema.isNonEmpty())),
}).annotate({ identifier: "Bwf.Attention.TriageClassifyInput" })
export type TriageClassifyInput = typeof TriageClassifyInput.Type

export const TriageClassifyResult = Schema.Struct({
  urgency: UrgencyLevel,
  level: TriageClassifierLevel,
  raw_urgency: TriageClassifierLevel,
  hide: Schema.Boolean,
  reason: Schema.String,
  fail_open: Schema.Boolean,
  used_byo_key: Schema.Boolean,
  model: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Bwf.Attention.TriageClassifyResult" })
export type TriageClassifyResult = typeof TriageClassifyResult.Type

export const RestoreAttentionInput = Schema.Struct({
  remember: optional(Schema.Boolean),
  rule_text: optional(Schema.String),
  rule: optional(Schema.String),
  scope: optional(TriageScope),
}).annotate({ identifier: "Bwf.Attention.RestoreAttentionInput" })
export type RestoreAttentionInput = typeof RestoreAttentionInput.Type

export const VoiceTranscribeMode = Schema.Literals(["draft", "steer"])
export type VoiceTranscribeMode = typeof VoiceTranscribeMode.Type

export const VoiceTranscribeResult = Schema.Struct({
  text: Schema.String,
  styled_draft: Schema.String,
  mode: VoiceTranscribeMode,
  duration_ms: optional(Schema.Number),
  model: optional(Schema.NullOr(Schema.String)),
  applied_rules: optional(Schema.Array(Schema.String)),
}).annotate({ identifier: "Bwf.Attention.VoiceTranscribeResult" })
export type VoiceTranscribeResult = typeof VoiceTranscribeResult.Type
