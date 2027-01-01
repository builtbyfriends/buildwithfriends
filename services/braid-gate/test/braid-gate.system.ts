import { cloudflare } from "@anomaly/tear-cloudflare"
import type { WorkerAction } from "@anomaly/tear-cloudflare"
import { assert, choice, env, expect, test } from "@anomaly/tear/mbt"
import type { TestAction } from "@anomaly/tear/mbt"
import { Option, Schema } from "effect"
import { DEFAULT_AIMD_BOUNDS } from "../src/aimd-bisect.js"
import type { LandRequest } from "../src/types.js"

const ReplySchema = Schema.Struct({
  status: Schema.Number,
  body: Schema.Unknown,
})

const SentActionSchema = Schema.Struct({
  method: Schema.optional(Schema.String),
  path: Schema.String,
  body: Schema.optional(Schema.Unknown),
})

const LandBodySchema = Schema.Struct({
  id: Schema.String,
  commitSha: Schema.String,
  receipts: Schema.Array(Schema.Unknown),
})

const PromoteBodySchema = Schema.Struct({
  bundleIds: Schema.Array(Schema.String),
})

const BundleCountArraySchema = Schema.Array(Schema.Struct({ count: Schema.optional(Schema.Number) }))
const BundleCountRecordSchema = Schema.Record(Schema.String, Schema.Number)

const StatusBodySchema = Schema.Struct({
  aimdWindow: Schema.Number,
  bundles: Schema.Unknown,
})

const decodeReply = Schema.decodeUnknownOption(ReplySchema)
const decodeSentAction = Schema.decodeUnknownOption(SentActionSchema)
const decodeLandBody = Schema.decodeUnknownOption(LandBodySchema)
const decodePromoteBody = Schema.decodeUnknownOption(PromoteBodySchema)
const decodeStatusBody = Schema.decodeUnknownOption(StatusBodySchema)
const decodeBundleCountArray = Schema.decodeUnknownOption(BundleCountArraySchema)
const decodeBundleCountRecord = Schema.decodeUnknownOption(BundleCountRecordSchema)

const DO_NODE = "do:BraidGateDO/default"

const edge = cloudflare({
  main: new URL("./braid-gate-worker.ts", import.meta.url),
  bindings: [{ name: "BRAID_GATE", className: "BraidGateDO" }],
})

interface State {
  nextSeq: number
  admitted: Array<{ readonly id: string; readonly commitSha: string; promoted: boolean; quarantined: boolean }>
  woken: boolean
}

type SystemAction = { readonly worker: WorkerAction } | TestAction

function hexSha(prefix: string, seq: number): string {
  return `${prefix}${String(seq).padStart(40 - prefix.length, "0")}`
}

const BASE_SUITE_SHA = "c".repeat(40)

function makeValidLandRequest(seq: number): LandRequest {
  const id = `bnd_${String(seq).padStart(3, "0")}`
  const commitSha = hexSha("a", seq)
  const treeSha = hexSha("b", seq)
  return {
    id,
    commitSha,
    parentSha: seq === 1 ? hexSha("0", 0) : hexSha("a", seq - 1),
    treeSha,
    baseTestSuiteSha: BASE_SUITE_SHA,
    domain: "services",
    touchedPaths: ["services/api/src/index.ts"],
    intent: `Land change ${seq}`,
    entry: `Title: Change ${seq}\nFor: nobody | only this check lands it\nWhy: Landings have to work | bwf\nTried: Landed it | https://proof.buildwithfriends.dev/api.log`,
    author: "zack",
    agent: "opencode",
    chatRef: "r2://bwf-context/chat_sha_1",
    proofs: [{ label: "Live log", url: "https://proof.buildwithfriends.dev/api.log", sha256: "deadbeef" }],
    receipts: [
      {
        id: `rcp_${seq}_1`,
        checkName: "ts:lint",
        command: "bun run lint",
        treeSha,
        baseTestSuiteSha: BASE_SUITE_SHA,
        exitCode: 0,
        logDigest: "sha256:1",
        runnerId: "mac-1",
        trustTier: "harness_attested",
        signature: "ssh-ed25519:sig1",
      },
      {
        id: `rcp_${seq}_2`,
        checkName: "ts:typecheck",
        command: "bun run typecheck:tsc",
        treeSha,
        baseTestSuiteSha: BASE_SUITE_SHA,
        exitCode: 0,
        logDigest: "sha256:2",
        runnerId: "mac-1",
        trustTier: "harness_attested",
        signature: "ssh-ed25519:sig2",
      },
    ],
  }
}

export default test<SystemAction, State, { worker: typeof edge }>({
  id: "braid-gate-do",
  hosts: { worker: edge },
  links: { worker: ["do:BraidGateDO/*"] },
  maxSteps: 14,
  state: () => ({ nextSeq: 1, admitted: [], woken: false }),

  choices(w) {
    const seq = w.state.nextSeq
    const out: ReturnType<typeof choice<SystemAction>>[] = [
      choice<SystemAction>({ worker: { method: "GET", path: "/train/status" } }),
      choice<SystemAction>({ worker: { method: "POST", path: "/bundles/land", body: makeValidLandRequest(seq) } }),
      choice<SystemAction>({
        worker: { method: "POST", path: "/bundles/land", body: { ...makeValidLandRequest(seq + 100), receipts: [] } },
      }),
      choice<SystemAction>({ worker: { method: "POST", path: "/train/tick" } }),
      choice<SystemAction>(env.advance(60_000)),
    ]
    const unpromoted = w.state.admitted.find((b) => !b.promoted)
    if (unpromoted) {
      out.push(
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: "/bundles/promote",
            body: {
              sha: unpromoted.commitSha,
              domain: "services",
              bundleIds: [unpromoted.id],
              centralReceipt: {
                id: `central_${unpromoted.id}`,
                checkName: "central:tier2",
                command: "bun run check",
                treeSha: hexSha("b", Number(unpromoted.id.slice(4))),
                baseTestSuiteSha: BASE_SUITE_SHA,
                exitCode: 0,
                logDigest: "sha256:central",
                runnerId: "braid-central",
                trustTier: "central_trusted",
                signature: "ssh-ed25519:central",
              },
            },
          },
        }),
      )
    }
    const promoted = w.state.admitted.find((b) => b.promoted && !b.quarantined)
    if (promoted) {
      out.push(
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: `/landings/${promoted.commitSha}/quarantine`,
            body: {
              reason: "regression detected",
              failingCheckName: "ts:typecheck",
              revertSha: hexSha("f", Number(promoted.id.slice(4))),
            },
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
    const replyOpt = decodeReply(rawReply)
    assert(Option.isSome(replyOpt), "reply-shape")
    if (Option.isNone(replyOpt)) return
    const reply = replyOpt.value
    w.state.woken = true
    const reqOpt = decodeSentAction(sent.action)
    assert(Option.isSome(reqOpt), "request-shape")
    if (Option.isNone(reqOpt)) return
    const req = reqOpt.value

    if (req.path === "/bundles/land") {
      const landOpt = decodeLandBody(req.body)
      assert(Option.isSome(landOpt), "land-body-shape")
      if (Option.isNone(landOpt)) return
      if (landOpt.value.receipts.length === 0) {
        expect(reply.status, "missing-receipts-rejected").toEqual(422)
        return
      }
      expect(reply.status, "valid-bundle-admitted").toEqual(201)
      w.state.admitted.push({
        id: landOpt.value.id,
        commitSha: landOpt.value.commitSha,
        promoted: false,
        quarantined: false,
      })
      w.state.nextSeq += 1
      return
    }

    if (req.path === "/bundles/promote") {
      expect(reply.status, "promote-http-ok").toEqual(200)
      const promoteOpt = decodePromoteBody(req.body)
      const ids = Option.isSome(promoteOpt) ? promoteOpt.value.bundleIds : []
      for (const b of w.state.admitted) {
        if (ids.includes(b.id)) b.promoted = true
      }
      return
    }

    if (req.path.startsWith("/landings/") && req.path.endsWith("/quarantine")) {
      expect(reply.status, "quarantine-http-ok").toEqual(200)
      const sha = req.path.slice("/landings/".length, -"/quarantine".length)
      for (const b of w.state.admitted) {
        if (b.commitSha === sha) b.quarantined = true
      }
      return
    }

    if (req.path === "/train/tick") {
      expect(reply.status, "tick-http-ok").toEqual(200)
      return
    }

    if (req.path === "/train/status") {
      expect(reply.status, "status-http-ok").toEqual(200)
      const statusOpt = decodeStatusBody(reply.body)
      assert(Option.isSome(statusOpt), "status-body-shape")
      if (Option.isNone(statusOpt)) return
      const aimdWindow = statusOpt.value.aimdWindow
      assert(
        aimdWindow >= DEFAULT_AIMD_BOUNDS.floor && aimdWindow <= DEFAULT_AIMD_BOUNDS.ceiling,
        "aimd-window-in-bounds",
      )
      const arrayCounts = decodeBundleCountArray(statusOpt.value.bundles)
      const recordCounts = decodeBundleCountRecord(statusOpt.value.bundles)
      const total = Option.isSome(arrayCounts)
        ? arrayCounts.value.reduce((sum, row) => sum + Number(row.count ?? 0), 0)
        : Option.isSome(recordCounts)
          ? Object.values(recordCounts.value).reduce((a, b) => a + b, 0)
          : -1
      expect(total, "bundle-count-survives-evict").toEqual(w.state.admitted.length)
    }
  },
})
