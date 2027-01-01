import { Database } from "bun:sqlite"
import type { SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ProjectStore } from "@bwf/core/project/store"
import { SearchEngine } from "@bwf/core/search/engine"
import { SocialEngine } from "@bwf/core/social/engine"
import { Schema } from "effect"
import { LinearClient } from "../src/linear/client.js"
import { LinearDocuments } from "../src/linear/documents.js"
import { LinearMap } from "../src/linear/map.js"

const CassetteFileSchema = Schema.Struct({
  name: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      request: Schema.Struct({
        method: Schema.String,
        url: Schema.String,
        body: Schema.optional(Schema.String),
      }),
      response: Schema.Struct({
        status: Schema.Number,
        headers: Schema.Record(Schema.String, Schema.String),
        body: Schema.String,
      }),
    }),
  ),
})

const decodeCassette = Schema.decodeUnknownSync(Schema.fromJsonString(CassetteFileSchema))

function replayCassette(filePath: string) {
  const data = decodeCassette(readFileSync(filePath, "utf8"))
  let cursor = 0
  const replayFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = typeof input === "object" && input !== null && "method" in input ? input : new Request(input, init)
      const entry = data.entries[cursor]
      if (!entry) throw new Error(`Cassette exhausted at ${req.method} ${req.url}`)
      if (entry.request.method !== req.method || entry.request.url !== req.url) {
        throw new Error(`Cassette mismatch at ${cursor}: expected ${entry.request.method} ${entry.request.url}`)
      }
      cursor += 1
      return new Response(entry.response.body, { status: entry.response.status, headers: entry.response.headers })
    },
    { preconnect: fetch.preconnect },
  )
  return {
    fetch: replayFetch,
    finish: () => {
      if (cursor !== data.entries.length) {
        throw new Error(`Cassette had ${data.entries.length - cursor} unused recording(s)`)
      }
    },
  }
}

function toSqlBinding(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  ) {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

function memorySql(): SocialEngine.SqlStorageAdapter {
  const db = new Database(":memory:")
  return {
    exec: <Row extends Record<string, unknown>>(query: string, ...bindings: ReadonlyArray<unknown>) => {
      const rows = db.query<Row, SQLQueryBindings[]>(query).all(...bindings.map(toSqlBinding))
      return { toArray: () => rows }
    },
  }
}

describe("Linear integration", () => {
  test("replays Linear GraphQL responses, rate limits, and auth errors without network", async () => {
    const cassette = replayCassette(fileURLToPath(new URL("./fixtures/cassettes/linear-graphql.json", import.meta.url)))
    const endpoint: LinearClient.Endpoint = { url: LinearClient.API_URL, fetch: cassette.fetch }
    const ViewerData = Schema.Struct({
      viewer: Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
    })

    const viewer = await LinearClient.query(
      endpoint,
      "Bearer test_only",
      ViewerData,
      "query { viewer { id name email } }",
    )
    expect(viewer.viewer).toEqual({ id: "usr_lin_1", name: "Zack", email: "zack@example.com" })

    await expect(
      LinearClient.query(endpoint, "Bearer test_only", ViewerData, "query { viewer { id } }"),
    ).rejects.toMatchObject({
      problem: "rate_limited",
      retryAt: 1767225900000,
    })
    await expect(
      LinearClient.query(endpoint, "Bearer test_only", ViewerData, "query { viewer { id } }"),
    ).rejects.toMatchObject({
      problem: "signed_out",
    })
    cassette.finish()
  })

  test("maps Linear icons and emoji to design system icons", () => {
    expect(LinearMap.projectIcon("Rocket")).toBe("rocket")
    expect(LinearMap.projectIcon(":rocket:")).toBe("rocket")
    expect(LinearMap.projectIcon("LightBulb")).toBe("light-bulb")
    expect(LinearMap.projectIcon("Skull")).toBeUndefined()
    expect(LinearMap.projectIcon(null)).toBeUndefined()
  })

  test("indexes Linear documents in SearchEngine", () => {
    const sql = memorySql()
    SocialEngine.migrateSocialSchema(sql)
    ProjectStore.migrateProjectSchema(sql)
    LinearDocuments.migrate(sql)
    SearchEngine.migrateSearchSchema(sql, "social")

    LinearDocuments.save(
      sql,
      {
        id: "doc_arch",
        projectID: "prj_1",
        kind: "document",
        title: "Architecture Spec",
        issueKey: "ENG-42",
        url: "https://linear.app/doc/arch",
        updatedAt: 1_000,
        version: "v1",
      },
      "Full-text search indexing with prefix trees and BM25 ranking.",
    )

    const docRes = SearchEngine.queryIndex(sql, "social", { query: "BM25", kinds: ["document"] })
    expect(docRes.hits).toHaveLength(1)
    expect(docRes.hits[0]?.id).toBe("doc_arch")
    expect(docRes.hits[0]?.kind).toBe("document")
  })
})
