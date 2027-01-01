import { cloudflare } from "@anomaly/tear-cloudflare"
import type { WorkerAction } from "@anomaly/tear-cloudflare"
import { assert, choice, env, expect, test } from "@anomaly/tear/mbt"
import type { TestAction } from "@anomaly/tear/mbt"
import { Attention } from "@bwf/schema/attention"
import { Schema } from "effect"

const decodeHttpReply = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Number, body: Schema.Unknown }))
const decodeWorkerRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    method: Schema.optional(Schema.String),
    path: Schema.String,
    body: Schema.optional(Schema.Unknown),
  }),
)
const decodeStateBody = Schema.decodeUnknownSync(
  Schema.Struct({
    epoch: Schema.String,
    head: Schema.Number,
    attention: Schema.Array(Attention.Item),
  }),
)
const decodeUpsertBody = Schema.decodeUnknownSync(Schema.Struct({ applied: Schema.Boolean, item: Attention.Item }))
const decodePokeBody = Schema.decodeUnknownSync(Schema.Struct({ head: Schema.Number, coalesced: Schema.Boolean }))
const decodeAttentionItem = Schema.decodeUnknownSync(Attention.Item)
const decodeWipeSpaceBody = Schema.decodeUnknownSync(Schema.Struct({ space_id: Schema.String }))

const USER_ID = "user:u1"
const DO_NODE = `do:UserHubDO/${USER_ID}`
const QUERY = `?user=${encodeURIComponent(USER_ID)}`

const edge = cloudflare({
  main: new URL("./user-hub-worker.ts", import.meta.url),
  bindings: [{ name: "USER_HUB", className: "UserHubDO" }],
})

interface State {
  epoch: string | null
  minHead: number
  /** Dedup keys currently expected to exist in SQLite: `dedup_key -> { id, spaceID, done }`. */
  items: Record<string, { id: string; spaceID: string; done: boolean }>
  woken: boolean
}

type SystemAction = { readonly worker: WorkerAction } | TestAction

const SPACES = ["s1", "s2"] as const
const KEYS = ["k1", "k2"] as const

export default test<SystemAction, State, { worker: typeof edge }>({
  id: "user-hub-do",
  hosts: { worker: edge },
  links: { worker: ["do:UserHubDO/*"] },
  maxSteps: 14,
  state: () => ({ epoch: null, minHead: 0, items: {}, woken: false }),

  choices(w) {
    const out: ReturnType<typeof choice<SystemAction>>[] = [
      choice<SystemAction>({ worker: { method: "GET", path: `/internal/state${QUERY}` } }),
      choice<SystemAction>({
        worker: { method: "POST", path: `/internal/attention/wipe-space${QUERY}`, body: { space_id: "s1" } },
      }),
    ]
    for (const space of SPACES) {
      out.push(
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: `/internal/space/poke${QUERY}`,
            body: { tenantID: `ten_${space}`, channelID: "chn_general", epoch: "a".repeat(32), head: 1 },
          },
        }),
      )
      for (const key of KEYS) {
        const dedup = `${space}:${key}`
        out.push(
          choice<SystemAction>({
            worker: {
              method: "POST",
              path: `/internal/attention/upsert${QUERY}`,
              body: {
                item: { dedup_key: dedup, space_id: space, title: `Task ${dedup}` },
                actor: "agent",
                epoch: 1,
              },
            },
          }),
        )
      }
    }
    for (const entry of Object.values(w.state.items)) {
      out.push(
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: `/internal/attention/action${QUERY}`,
            body: { id: entry.id, action: entry.done ? "reopen" : "archive" },
          },
        }),
      )
    }
    if (w.state.woken) {
      out.push(choice<SystemAction>(env.evict(DO_NODE)))
    }
    return out
  },

  reply(w, sent, rawReply) {
    const reply = decodeHttpReply(rawReply)
    w.state.woken = true
    const req = decodeWorkerRequest(sent.action)
    const pathname = req.path.split("?")[0]

    if (pathname === "/internal/state") {
      expect(reply.status, "state-http-ok").toEqual(200)
      const body = decodeStateBody(reply.body)
      assert(typeof body.epoch === "string" && body.epoch.length > 0, "epoch-non-empty")
      if (w.state.epoch === null) {
        w.state.epoch = body.epoch
      } else {
        expect(body.epoch, "epoch-stable-across-evict").toEqual(w.state.epoch)
      }
      assert(body.head >= w.state.minHead, "head-monotonic")
      w.state.minHead = body.head

      const actualByDedup = new Map(body.attention.map((item) => [item.dedup_key, item]))
      expect(actualByDedup.size, "attention-count-matches-model").toEqual(Object.keys(w.state.items).length)
      for (const [dedup, expected] of Object.entries(w.state.items)) {
        const found = actualByDedup.get(dedup)
        assert(found !== undefined, "expected-attention-item-present")
        expect(found.space_id, "attention-space-matches").toEqual(expected.spaceID)
        expect(found.bucket === "done", "attention-done-state-matches").toEqual(expected.done)
      }
      return
    }

    if (pathname === "/internal/space/poke") {
      expect(reply.status, "poke-http-ok").toEqual(200)
      const body = decodePokeBody(reply.body)
      if (!body.coalesced) w.state.minHead += 1
      assert(body.head >= w.state.minHead, "poke-head-monotonic")
      return
    }

    if (pathname === "/internal/attention/upsert") {
      expect(reply.status, "upsert-http-ok").toEqual(200)
      const body = decodeUpsertBody(reply.body)
      const spaceID = body.item.space_id ?? ""
      if (!w.state.items[body.item.dedup_key]) {
        w.state.items[body.item.dedup_key] = {
          id: body.item.id,
          spaceID,
          done: body.item.bucket === "done",
        }
      } else {
        w.state.items[body.item.dedup_key].done = body.item.bucket === "done"
      }
      if (body.applied) w.state.minHead += 1
      return
    }

    if (pathname === "/internal/attention/action") {
      // A concurrent wipe-space in the same round may remove the item before this action runs.
      if (reply.status === 404) return
      expect(reply.status, "action-http-ok").toEqual(200)
      const item = decodeAttentionItem(reply.body)
      if (w.state.items[item.dedup_key]) {
        w.state.items[item.dedup_key].done = item.bucket === "done"
      }
      w.state.minHead += 1
      return
    }

    if (pathname === "/internal/attention/wipe-space") {
      expect(reply.status, "wipe-space-http-ok").toEqual(200)
      const { space_id: spaceID } = decodeWipeSpaceBody(req.body)
      for (const [dedup, entry] of Object.entries(w.state.items)) {
        if (entry.spaceID === spaceID) delete w.state.items[dedup]
      }
      w.state.minHead += 1
    }
  },
})
