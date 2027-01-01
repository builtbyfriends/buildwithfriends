import { cloudflare } from "@anomaly/tear-cloudflare"
import type { WorkerAction } from "@anomaly/tear-cloudflare"
import { assert, choice, env, expect, test } from "@anomaly/tear/mbt"
import type { TestAction } from "@anomaly/tear/mbt"
import { Schema } from "effect"

const IssueSnapshotSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  version: Schema.Number,
})
const ReplyBodySchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  version: Schema.optional(Schema.Number),
  issue: Schema.optional(IssueSnapshotSchema),
  issues: Schema.optional(Schema.Array(IssueSnapshotSchema)),
})
const ReplySchema = Schema.Struct({
  status: Schema.Number,
  body: Schema.optional(ReplyBodySchema),
})
const SentRequestSchema = Schema.Struct({
  method: Schema.optional(Schema.String),
  path: Schema.String,
  body: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      expectedVersion: Schema.optional(Schema.Number),
    }),
  ),
})
const decodeReply = Schema.decodeUnknownSync(ReplySchema)
const decodeSentRequest = Schema.decodeUnknownSync(SentRequestSchema)
const decodeIssueSnapshot = Schema.decodeUnknownSync(IssueSnapshotSchema)

const TENANT_ID = "ten_founders1"
const DO_NODE = `do:TenantSocialDO/${TENANT_ID}`
const QUERY = `?tenant=${encodeURIComponent(TENANT_ID)}`

const edge = cloudflare({
  main: new URL("./social-worker.ts", import.meta.url),
  bindings: [{ name: "SOCIAL_TENANT", className: "TenantSocialDO" }],
})

interface TrackedIssue {
  readonly id: string
  status: string
  version: number
}

interface State {
  nextSeq: number
  issues: Record<string, TrackedIssue>
  woken: boolean
}

type SystemAction = { readonly worker: WorkerAction } | TestAction

export default test<SystemAction, State, { worker: typeof edge }>({
  id: "tenant-social-do",
  hosts: { worker: edge },
  links: { worker: ["do:TenantSocialDO/*"] },
  maxSteps: 14,
  state: () => ({ nextSeq: 1, issues: {}, woken: false }),

  choices(w) {
    const seq = w.state.nextSeq
    const out: ReturnType<typeof choice<SystemAction>>[] = [
      choice<SystemAction>({
        worker: { method: "POST", path: `/__bwf_internal__/issues/list${QUERY}`, body: { includeCompleted: true } },
      }),
      choice<SystemAction>({
        worker: { method: "GET", path: `/heads${QUERY}` },
      }),
      choice<SystemAction>({
        worker: {
          method: "POST",
          path: `/__bwf_internal__/issues/save${QUERY}`,
          body: { title: `Issue ${seq}`, status: "todo" },
        },
      }),
    ]
    for (const issue of Object.values(w.state.issues)) {
      const nextStatus = issue.status === "todo" ? "in_progress" : "done"
      out.push(
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: `/__bwf_internal__/issues/save${QUERY}`,
            body: { id: issue.id, status: nextStatus, expectedVersion: issue.version },
          },
        }),
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: `/__bwf_internal__/issues/save${QUERY}`,
            body: { id: issue.id, status: "done", expectedVersion: issue.version + 99 },
          },
        }),
      )
      if (issue.status !== "cancelled") {
        out.push(
          choice<SystemAction>({
            worker: {
              method: "POST",
              path: `/__bwf_internal__/issues/delete${QUERY}`,
              body: { id: issue.id, expectedVersion: issue.version, mode: "cancel" },
            },
          }),
        )
      }
    }
    if (w.state.woken) {
      out.push(choice<SystemAction>(env.evict(DO_NODE)))
    }
    return out
  },

  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply)
    w.state.woken = true
    const req = decodeSentRequest(sent.action)
    const pathname = req.path.split("?")[0]

    if (pathname === "/heads") {
      expect(reply.status, "heads-http-ok").toEqual(200)
      return
    }

    if (pathname === "/__bwf_internal__/issues/save") {
      const id = req.body?.id
      const expectedVersion = req.body?.expectedVersion
      if (id && expectedVersion !== undefined && w.state.issues[id] && expectedVersion !== w.state.issues[id].version) {
        expect(reply.status, "stale-version-rejected").toEqual(409)
        return
      }
      expect(reply.status, "save-issue-http-ok").toEqual(id ? 200 : 201)
      const saved = reply.body?.issue ?? decodeIssueSnapshot(reply.body)
      if (!id) {
        w.state.issues[saved.id] = { id: saved.id, status: saved.status, version: saved.version }
        w.state.nextSeq += 1
      } else if (w.state.issues[id]) {
        assert(saved.version === w.state.issues[id].version + 1, "issue-version-increments")
        w.state.issues[id].status = saved.status
        w.state.issues[id].version = saved.version
      }
      return
    }

    if (pathname === "/__bwf_internal__/issues/delete") {
      expect(reply.status, "delete-issue-http-ok").toEqual(200)
      const id = req.body?.id
      const res = reply.body
      if (id && w.state.issues[id] && res?.issue) {
        w.state.issues[id].status = res.issue.status
        w.state.issues[id].version = res.issue.version
      }
      return
    }

    if (pathname === "/__bwf_internal__/issues/list") {
      expect(reply.status, "list-issues-http-ok").toEqual(200)
      const list = reply.body?.issues ?? []
      const byId = new Map(list.map((i) => [i.id, i]))
      expect(byId.size, "issue-count-survives-evict").toEqual(Object.keys(w.state.issues).length)
      for (const expected of Object.values(w.state.issues)) {
        const found = byId.get(expected.id)
        assert(found !== undefined, "expected-issue-present")
        expect(found.status, "issue-status-matches").toEqual(expected.status)
        expect(found.version, "issue-version-matches").toEqual(expected.version)
      }
    }
  },
})
