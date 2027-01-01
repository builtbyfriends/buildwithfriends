import { AttentionTriage } from "./attention/triage.js"
import type { Attention } from "@bwf/schema/attention"
import type { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Option, Schema } from "effect"
import type { UpstreamTargets } from "./gateway.js"
import { asRecord } from "./mcp/context.js"

export interface TriageOptions {
  readonly baseURL?: string
  readonly apiKey?: string
  readonly model?: string
  readonly timeoutMs?: number
}

export interface StoredTriageConfig {
  readonly enabled: boolean
  readonly api_key: string | null
  readonly base_url: string | null
  readonly model: string | null
  readonly updated_at: number
}

const DEFAULT_STORED_CONFIG: StoredTriageConfig = {
  enabled: true,
  api_key: null,
  base_url: null,
  model: null,
  updated_at: 0,
}

const decodeRulesPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    rules: Schema.optionalKey(Schema.Array(Schema.Struct({ content: Schema.optionalKey(Schema.String) }))),
  }),
)

const decodeFilesPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    files: Schema.optionalKey(Schema.Array(Schema.Struct({ content: Schema.optionalKey(Schema.String) }))),
  }),
)

const decodeHubStatePayload = Schema.decodeUnknownOption(
  Schema.Struct({
    attention: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          hidden: Schema.optionalKey(Schema.Boolean),
          space_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
          thread_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
          source_provider: Schema.optionalKey(Schema.NullOr(Schema.String)),
          sender_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          title: Schema.optionalKey(Schema.String),
          summary_context: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  }),
)

export function toPublicTriageConfig(
  stored: StoredTriageConfig,
  scope: Attention.TriageScope,
  spaceID: string | null,
  systemTriage?: TriageOptions,
): Attention.TriageConfigInfo {
  const masked = AttentionTriage.maskApiKey(stored.api_key)
  const hasByoKey = masked !== null
  return {
    ok: true as const,
    scope,
    space_id: spaceID,
    enabled: stored.enabled,
    has_byo_key: hasByoKey,
    has_api_key: hasByoKey,
    key_preview: masked,
    api_key_masked: masked,
    base_url: stored.base_url ?? systemTriage?.baseURL ?? null,
    model: stored.model ?? systemTriage?.model ?? null,
    updated_at: stored.updated_at > 0 ? stored.updated_at : null,
  }
}

export async function fetchStoredTriageConfig(input: {
  readonly targets: UpstreamTargets
  readonly scope: Attention.TriageScope
  readonly userID?: User.ID
  readonly spaceID?: Tenant.ID
}): Promise<StoredTriageConfig> {
  try {
    const res =
      input.scope === "space" && input.spaceID
        ? await input.targets.forwardSocial(
            input.spaceID,
            new Request("https://social.internal/__bwf_internal__/triage/config", {
              method: "GET",
              headers: { "x-bwf-tenant-id": input.spaceID },
            }),
          )
        : input.userID
          ? await input.targets.forwardUserHub(
              input.userID,
              new Request("https://hub.internal/internal/triage/config", { method: "GET" }),
            )
          : undefined
    if (!res || !res.ok) return DEFAULT_STORED_CONFIG
    const parsed = asRecord(await res.json())
    if (!parsed) return DEFAULT_STORED_CONFIG
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      api_key: typeof parsed.api_key === "string" && parsed.api_key.trim() ? parsed.api_key.trim() : null,
      base_url: typeof parsed.base_url === "string" && parsed.base_url.trim() ? parsed.base_url.trim() : null,
      model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : null,
      updated_at: typeof parsed.updated_at === "number" ? parsed.updated_at : 0,
    }
  } catch {
    return DEFAULT_STORED_CONFIG
  }
}

export function resolveEffectiveTriageConfig(
  stored: StoredTriageConfig,
  systemTriage?: TriageOptions,
): AttentionTriage.TriageProviderConfig {
  if (!stored.enabled) {
    return { enabled: false, usedByoKey: false }
  }
  const byoKey = stored.api_key?.trim()
  if (byoKey) {
    return {
      enabled: true,
      apiKey: byoKey,
      baseURL: stored.base_url ?? systemTriage?.baseURL,
      model: stored.model ?? systemTriage?.model,
      timeoutMs: systemTriage?.timeoutMs,
      usedByoKey: true,
    }
  }
  const systemKey = systemTriage?.apiKey?.trim()
  if (systemKey) {
    return {
      enabled: true,
      apiKey: systemKey,
      baseURL: stored.base_url ?? systemTriage?.baseURL,
      model: stored.model ?? systemTriage?.model,
      timeoutMs: systemTriage?.timeoutMs,
      usedByoKey: false,
    }
  }
  return {
    enabled: true,
    apiKey: null,
    baseURL: stored.base_url ?? systemTriage?.baseURL,
    model: stored.model ?? systemTriage?.model,
    timeoutMs: systemTriage?.timeoutMs,
    usedByoKey: false,
  }
}

export async function loadStandingRules(input: {
  readonly targets: UpstreamTargets
  readonly scope: Attention.TriageScope
  readonly userID?: User.ID
  readonly spaceID?: Tenant.ID
  readonly projectID?: string
}): Promise<Array<string>> {
  try {
    if (input.scope === "space" && input.spaceID) {
      const qs = input.projectID ? `?project_id=${encodeURIComponent(input.projectID)}` : ""
      const res = await input.targets.forwardSocial(
        input.spaceID,
        new Request(`https://social.internal/__bwf_internal__/mcp/preferences${qs}`, {
          method: "GET",
          headers: { "x-bwf-tenant-id": input.spaceID },
        }),
      )
      if (!res.ok) return []
      const data = Option.getOrUndefined(decodeRulesPayload(await res.json()))
      return (data?.rules ?? [])
        .map((rule) => rule.content)
        .filter((content): content is string => typeof content === "string" && content.trim().length > 0)
    }
    if (input.userID) {
      const res = await input.targets.forwardUserHub(
        input.userID,
        new Request("https://hub.internal/internal/memory/personal?types=feedback,user", { method: "GET" }),
      )
      if (!res.ok) return []
      const data = Option.getOrUndefined(decodeFilesPayload(await res.json()))
      return (data?.files ?? [])
        .map((file) => file.content)
        .filter((content): content is string => typeof content === "string" && content.trim().length > 0)
    }
    return []
  } catch {
    return []
  }
}

export async function loadNearbyContext(input: {
  readonly targets: UpstreamTargets
  readonly userID?: User.ID
  readonly scope?: Attention.TriageScope
  readonly spaceID?: Tenant.ID | null
  readonly threadID?: string | null
  readonly sender?: string | null
  readonly sourceProvider?: string
}): Promise<Array<string>> {
  if (!input.userID) return []
  const normalizedThreadID = input.threadID?.trim() || null
  const normalizedSender = input.sender?.trim().toLowerCase() || null
  if (!normalizedThreadID && !normalizedSender) return []
  try {
    const res = await input.targets.forwardUserHub(
      input.userID,
      new Request("https://hub.internal/internal/state", { method: "GET" }),
    )
    if (!res.ok) return []
    const data = Option.getOrUndefined(decodeHubStatePayload(await res.json()))
    const targetSpaceID = input.scope === "space" ? (input.spaceID ?? null) : null
    const items = (data?.attention ?? []).filter((item) => {
      if (item.hidden) return false
      const itemSpaceID = item.space_id ?? null
      if (itemSpaceID !== targetSpaceID) return false
      const matchesThread =
        normalizedThreadID !== null &&
        typeof item.thread_id === "string" &&
        item.thread_id.trim() === normalizedThreadID
      const matchesSender =
        normalizedSender !== null &&
        typeof item.sender_name === "string" &&
        item.sender_name.trim().toLowerCase() === normalizedSender
      return matchesThread || matchesSender
    })
    const prioritized = input.sourceProvider
      ? [
          ...items.filter((item) => item.source_provider === input.sourceProvider),
          ...items.filter((item) => item.source_provider !== input.sourceProvider),
        ]
      : items
    return prioritized.slice(0, 5).map((item) => {
      const sender = item.sender_name ? `[${item.sender_name}] ` : ""
      const summary = item.summary_context ? ` — ${item.summary_context.slice(0, 120)}` : ""
      return `${sender}${item.title ?? ""}${summary}`.trim()
    })
  } catch {
    return []
  }
}

export async function classifyForIngestion(input: {
  readonly config: AttentionTriage.TriageProviderConfig
  readonly sender?: string | null
  readonly subject?: string | null
  readonly body?: string | null
  readonly nearbyContext?: ReadonlyArray<string>
  readonly standingRules?: ReadonlyArray<string>
  readonly fallbackUrgency: Attention.UrgencyLevel
}): Promise<AttentionTriage.ClassifyResult> {
  return AttentionTriage.classify(
    {
      sender: input.sender,
      subject: input.subject,
      body: input.body,
      nearby_context: input.nearbyContext,
      standing_rules: input.standingRules,
      fallbackUrgency: input.fallbackUrgency,
    },
    input.config,
  )
}
