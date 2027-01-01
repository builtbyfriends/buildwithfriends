import type { SearchEngine } from "@bwf/core/search/engine"
import { SocialInternalPaths, socialInternalUrl } from "@bwf/protocol/internal/do-rpc"
import type { Tenant } from "@bwf/schema/tenant"
import { Tool } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import type { DurableObjectBinding } from "./adapters.js"
import type { ToolAdder } from "./plugin-context.js"

const SearchKindSchema = Schema.Literals([
  "channel",
  "project",
  "issue",
  "change",
  "card",
  "decision",
  "document",
  "memory",
  "file",
  "commit",
  "member",
  "attention",
  "thread",
  "message",
  "room_message",
  "issue_comment",
  "media",
])

const SearchWorkspaceInput = Schema.Struct({
  query: Schema.String.check(Schema.isNonEmpty()),
  kinds: Schema.optional(Schema.Array(SearchKindSchema)),
  scopeID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  author: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  after: Schema.optional(Schema.Number),
  before: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Int),
  offset: Schema.optional(Schema.Int),
  searchID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
})

export interface SearchToolDeps {
  readonly tenantID: Tenant.ID
  readonly social?: DurableObjectBinding
}

function toolError(action: string, cause: unknown): Tool.Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Tool.Error({ message: `${action} failed: ${detail}` })
}

function formatSearchHits(result: SearchEngine.SearchResponse): string {
  if (result.hits.length === 0) {
    return `No matches for "${result.query}" (${result.tookMs}ms).`
  }
  const header = `Found ${result.total} matches for "${result.query}" in ${result.tookMs}ms (showing ${result.offset + 1}-${result.offset + result.hits.length}, searchID=${result.searchID}${result.hasMore ? ", more available via offset" : ""}):`
  const lines = result.hits.map((hit, idx) => {
    const rank = result.offset + idx + 1
    const titlePart = hit.title ? ` ${hit.title}` : ""
    const authorPart = hit.authorName ? ` by ${hit.authorName}` : ""
    const scopePart = hit.scopeID ? ` [${hit.scopeID}]` : ""
    return `${rank}. [${hit.kind}]${titlePart}${authorPart}${scopePart} (id=${hit.id})\n   ${hit.snippet}`
  })
  return `${header}\n${lines.join("\n")}`
}

export function registerSearchTools(editor: ToolAdder, deps: SearchToolDeps): void {
  editor.add({
    name: "bwf_search",
    description:
      "Ultra-fast full-text search across everything in the BWF space (chat messages, issues, issue comments, board cards, Linear documents, project room messages, memory files, decisions, media, and members). Returns ranked compact hits with a cached `searchID` for instant pagination via `offset`.",
    input: SearchWorkspaceInput,
    execute: Tool.idempotent((input: typeof SearchWorkspaceInput.Type) =>
      Effect.gen(function* () {
        if (!deps.social) {
          return yield* Effect.fail(new Tool.Error({ message: "bwf_search unavailable: social hub is not bound." }))
        }
        const stub = deps.social.get(deps.social.idFromName(deps.tenantID.toLowerCase()))
        const response = yield* Effect.tryPromise({
          try: () =>
            stub.fetch(
              new Request(socialInternalUrl(SocialInternalPaths.search), {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-bwf-tenant-id": deps.tenantID,
                },
                body: JSON.stringify({
                  query: input.query,
                  kinds: input.kinds,
                  scopeID: input.scopeID,
                  author: input.author,
                  after: input.after,
                  before: input.before,
                  limit: input.limit ?? 10,
                  offset: input.offset ?? 0,
                  searchID: input.searchID,
                }),
              }),
            ),
          catch: (cause) => toolError("bwf_search", cause),
        })
        if (!response.ok) {
          return {
            content: `bwf_search failed with HTTP ${response.status}.`,
            metadata: { ok: false, status: response.status },
          }
        }
        const data = yield* Effect.tryPromise({
          // SAFETY: social hub /__bwf_internal__/search always returns SearchEngine.SearchResponse JSON on 2xx.
          try: () => response.json<SearchEngine.SearchResponse>(),
          catch: (cause) => toolError("bwf_search", cause),
        })
        return {
          content: formatSearchHits(data),
          metadata: {
            searchID: data.searchID,
            total: data.total,
            offset: data.offset,
            hasMore: data.hasMore,
            tookMs: data.tookMs,
          },
        }
      }),
    ),
  })
}
