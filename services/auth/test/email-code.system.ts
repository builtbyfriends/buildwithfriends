import { cloudflare } from "@anomaly/tear-cloudflare"
import type { WorkerAction } from "@anomaly/tear-cloudflare"
import { assert, choice, env, expect, test } from "@anomaly/tear/mbt"
import type { TestAction } from "@anomaly/tear/mbt"
import { Schema } from "effect"
import { EmailCode } from "../src/email-code.js"

const decodeReply = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.Number,
    body: Schema.Struct({ result: Schema.Unknown }),
  }),
)
const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    body: Schema.optional(
      Schema.Struct({
        type: Schema.String,
        id: Schema.optional(Schema.String),
        code: Schema.optional(Schema.String),
      }),
    ),
  }),
)
const decodeIssued = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, code: Schema.String }))
const decodeVerdict = Schema.decodeUnknownSync(Schema.Literals(["ok", "wrong", "expired"]))

const DO_NAME = "email:user@example.com"
const DO_NODE = `do:EmailCodeDO/${DO_NAME}`
const PATH = `/?name=${encodeURIComponent(DO_NAME)}`
const SEND_LIMIT = 2

const edge = cloudflare({
  main: new URL("./email-code-worker.ts", import.meta.url),
  bindings: [{ name: "EMAIL_CODE", className: "EmailCodeDO" }],
})

interface TrackedCode {
  readonly id: string
  readonly code: string
  readonly createdAtMs: number
  wrongGuesses: number
  used: boolean
  voided: boolean
}

interface State {
  sends: number[]
  codes: TrackedCode[]
  lastTouchMs: number | null
}

type SystemAction = { readonly worker: WorkerAction } | TestAction

function nowMs(nowNs: bigint): number {
  return Number(nowNs / 1_000_000n)
}

function wrongCodeFor(code: string): string {
  return code === "000000" ? "111111" : "000000"
}

function pruneExpiredSends(state: State, now: number) {
  state.sends = state.sends.filter((at) => at > now - EmailCode.SEND_WINDOW)
}

function isAlarmWiped(state: State, now: number): boolean {
  return state.lastTouchMs !== null && now >= state.lastTouchMs + EmailCode.SEND_WINDOW
}

export default test<SystemAction, State, { worker: typeof edge }>({
  id: "email-code-do",
  hosts: { worker: edge },
  links: { worker: ["do:EmailCodeDO/*"] },
  maxSteps: 18,
  state: () => ({ sends: [], codes: [], lastTouchMs: null }),

  choices(w) {
    const out = [
      choice<SystemAction>({ worker: { method: "POST", path: PATH, body: { type: "take", limit: SEND_LIMIT } } }),
      choice<SystemAction>({ worker: { method: "POST", path: PATH, body: { type: "create" } } }),
      choice<SystemAction>(env.advance(EmailCode.CODE_TTL + 1)),
      choice<SystemAction>(env.advance(EmailCode.SEND_WINDOW + 1)),
    ]
    if (w.state.lastTouchMs !== null) {
      out.push(choice<SystemAction>(env.evict(DO_NODE)))
    }
    for (let i = 0; i < w.state.codes.length && i < 2; i++) {
      const target = w.state.codes[i]
      out.push(
        choice<SystemAction>({
          worker: { method: "POST", path: PATH, body: { type: "check", id: target.id, code: target.code } },
        }),
        choice<SystemAction>({
          worker: {
            method: "POST",
            path: PATH,
            body: { type: "check", id: target.id, code: wrongCodeFor(target.code) },
          },
        }),
      )
    }
    return out
  },

  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply)
    expect(reply.status, "http-ok").toEqual(200)
    const now = nowMs(w.nowNs)
    if (isAlarmWiped(w.state, now)) {
      w.state.sends = []
      for (const c of w.state.codes) c.voided = true
    }
    w.state.lastTouchMs = now

    const req = decodeRequest(sent.action)
    const cmd = req.body
    if (!cmd) return

    if (cmd.type === "take") {
      pruneExpiredSends(w.state, now)
      const allowed = w.state.sends.length < SEND_LIMIT
      expect(reply.body.result, "rate-limit-enforced").toEqual(allowed)
      if (allowed) w.state.sends.push(now)
      return
    }

    if (cmd.type === "create") {
      const issued = decodeIssued(reply.body.result)
      assert(typeof issued.id === "string" && issued.id.length > 0, "issued-has-id")
      assert(/^\d{6}$/.test(issued.code), "issued-has-6-digit-code")
      w.state.codes.push({
        id: issued.id,
        code: issued.code,
        createdAtMs: now,
        wrongGuesses: 0,
        used: false,
        voided: false,
      })
      return
    }

    if (cmd.type === "check") {
      const verdict = decodeVerdict(reply.body.result)
      const tracked = w.state.codes.find((c) => c.id === cmd.id)
      assert(tracked !== undefined, "known-code-id")
      const expired = tracked.used || tracked.voided || now >= tracked.createdAtMs + EmailCode.CODE_TTL
      if (expired) {
        expect(verdict, "expired-or-reused-code-rejected").toEqual("expired")
        return
      }
      if (cmd.code === tracked.code) {
        expect(verdict, "valid-code-accepted-once").toEqual("ok")
        tracked.used = true
      } else {
        tracked.wrongGuesses += 1
        if (tracked.wrongGuesses >= 5) {
          expect(verdict, "fifth-wrong-guess-voids-code").toEqual("expired")
          tracked.voided = true
        } else {
          expect(verdict, "wrong-guess-counted").toEqual("wrong")
        }
      }
    }
  },

  check(w) {
    const now = nowMs(w.nowNs)
    const activeSends = w.state.sends.filter((at) => at > now - EmailCode.SEND_WINDOW)
    assert(activeSends.length <= SEND_LIMIT, "send-count-never-exceeds-limit")
  },
})
