import { Schema } from "effect"

export const TrustTierSchema = Schema.Literals(["self_reported", "harness_attested", "central_trusted"])

export const CheckReceiptSchema = Schema.Struct({
  id: Schema.String,
  bundleId: Schema.optional(Schema.String),
  checkName: Schema.String,
  command: Schema.String,
  treeSha: Schema.String,
  baseTestSuiteSha: Schema.String,
  exitCode: Schema.Number,
  durationMs: Schema.optional(Schema.Number),
  logDigest: Schema.String,
  runnerId: Schema.String,
  trustTier: TrustTierSchema,
  signature: Schema.String,
})

export const ProofArtifactSchema = Schema.Struct({
  label: Schema.String,
  url: Schema.String,
  sha256: Schema.optional(Schema.String),
})

export const PartSchema = Schema.Struct({
  change: Schema.Literals(["added", "changed", "renamed", "moved", "removed"]),
  kind: Schema.String,
  name: Schema.String,
  previousName: Schema.optional(Schema.String),
  path: Schema.String,
  previousPath: Schema.optional(Schema.String),
  line: Schema.Number,
  endLine: Schema.Number,
})

export const MergedPartSchema = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  by: Schema.Literals(["function", "agent"]),
})

export const IssueLinkSchema = Schema.Struct({
  key: Schema.String,
  url: Schema.String,
})

export const UndoneSchema = Schema.Struct({
  by: Schema.String,
  check: Schema.String,
  reason: Schema.String,
  issue: Schema.NullOr(IssueLinkSchema),
})

export const ChatTurnSchema = Schema.Struct({
  id: Schema.String,
  parentTurnId: Schema.NullOr(Schema.String),
  role: Schema.Literals(["user", "assistant", "tool"]),
  text: Schema.String,
  toolName: Schema.optional(Schema.String),
  ts: Schema.String,
})

export const EntityAttributionSchema = Schema.Struct({
  file: Schema.String,
  entity: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  turnId: Schema.String,
})

export const ScrubbedChatBundleSchema = Schema.Struct({
  schemaVersion: Schema.optional(Schema.Literal(1)),
  sessionId: Schema.optional(Schema.String),
  agent: Schema.String,
  intent: Schema.optional(Schema.String),
  turns: Schema.Array(ChatTurnSchema),
  entityMap: Schema.Array(EntityAttributionSchema),
  redactions: Schema.optional(Schema.Number),
  truncatedToolOutputs: Schema.optional(Schema.Number),
})

export const BisectObservationSchema = Schema.Struct({
  prefixEndIndex: Schema.Number,
  passed: Schema.Boolean,
})

export const decodeProofArtifacts = Schema.decodeUnknownOption(Schema.Array(ProofArtifactSchema))
export const decodeCheckReceipts = Schema.decodeUnknownOption(Schema.Array(CheckReceiptSchema))
export const decodeCheckReceipt = Schema.decodeUnknownOption(CheckReceiptSchema)
export const decodeParts = Schema.decodeUnknownOption(Schema.Array(PartSchema))
export const decodeMergedParts = Schema.decodeUnknownOption(Schema.Array(MergedPartSchema))
export const decodeUndone = Schema.decodeUnknownOption(UndoneSchema)
export const decodeChatTurns = Schema.decodeUnknownOption(Schema.Array(ChatTurnSchema))
export const decodeEntityAttributions = Schema.decodeUnknownOption(Schema.Array(EntityAttributionSchema))
export const decodeScrubbedChatBundle = Schema.decodeUnknownOption(ScrubbedChatBundleSchema)
export const decodeBisectObservations = Schema.decodeUnknownOption(Schema.Array(BisectObservationSchema))
export const decodeStringArray = Schema.decodeUnknownOption(Schema.Array(Schema.String))
