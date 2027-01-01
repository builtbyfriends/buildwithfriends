import { Attention } from "@bwf/schema/attention"
import { BwfError } from "@bwf/schema/error"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

export const TriageGroup = HttpApiGroup.make("bwf.triage")
  .add(
    HttpApiEndpoint.get("triage.config.get", "/api/triage/config", {
      query: {
        scope: Schema.optional(Attention.TriageScope),
        space_id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
        tenant_id: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
      },
      success: Attention.TriageConfigInfo,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "triage.config.get",
        summary: "Get triage classifier configuration",
        description: "Read personal or space triage configuration metadata without exposing any raw BYO API key.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("triage.config.update", "/api/triage/config", {
      payload: Attention.UpdateTriageConfigInput,
      success: Attention.TriageConfigInfo,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "triage.config.update",
        summary: "Update triage classifier configuration",
        description:
          "Configure personal or space BYO API key, base URL, model, or enabled state for small-model triage.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("triage.classify", "/api/triage/classify", {
      payload: Attention.TriageClassifyInput,
      success: Attention.TriageClassifyResult,
      error: [BwfError.ForbiddenError, BwfError.InvalidRequestError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "triage.classify",
        summary: "Classify an attention item",
        description:
          "Run small-model triage classification with standing preference rules and fail-open fallback semantics.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "triage",
      description: "Small-model attention triage configuration and classification routes.",
    }),
  )
