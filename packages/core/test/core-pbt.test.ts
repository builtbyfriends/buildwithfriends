import { expect } from "bun:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { AttentionRank } from "@bwf/core/attention/rank"
import { Rbac } from "@bwf/core/policy/rbac"
import type { Tenant } from "@bwf/schema/tenant"

const ACTIONS: ReadonlyArray<Rbac.Action> = [
  "tenant.read",
  "tenant.manage",
  "member.manage",
  "invite.link",
  "channel.read",
  "channel.write",
  "channel.manage",
  "voice.join",
  "agent.read",
  "agent.prompt",
  "agent.approve_permission",
  "preview.view",
]

const ROLE_ORDER: ReadonlyArray<Tenant.Role> = ["viewer", "member", "admin", "owner"]

propTest(
  "Rbac.allows is monotonic along viewer <= member <= admin <= owner",
  { profile: "pr" },
  property(
    gen.int(0, ACTIONS.length - 1),
    gen.int(0, ROLE_ORDER.length - 1),
    gen.int(0, ROLE_ORDER.length - 1),
    (ai, r1, r2) => {
      const action = ACTIONS[ai]
      const lo = Math.min(r1, r2)
      const hi = Math.max(r1, r2)
      if (Rbac.allows(ROLE_ORDER[lo], action)) {
        expect(Rbac.allows(ROLE_ORDER[hi], action)).toBe(true)
      }
      expect(Rbac.allows("owner", action)).toBe(true)
    },
  ),
)

const urgencyGen = gen.oneOf(
  gen.constant(AttentionRank.URGENCY.low),
  gen.constant(AttentionRank.URGENCY.medium),
  gen.constant(AttentionRank.URGENCY.high),
  gen.constant(AttentionRank.URGENCY.urgent),
)

const rankableGen = gen.record({
  id: gen.string({ minLength: 1, maxLength: 8 }),
  urgency: urgencyGen,
  placed_score: gen.option(gen.int(-500, 5000)),
  updated_at: gen.int(0, 10_000),
})

propTest(
  "AttentionRank.compareItems is antisymmetric and always places urgent items before non-urgent",
  { profile: "pr" },
  property(rankableGen, rankableGen, (a, b) => {
    const ab = AttentionRank.compareItems(a, b)
    const ba = AttentionRank.compareItems(b, a)
    expect(Math.sign(ab)).toBe(-Math.sign(ba))
    if (AttentionRank.isUrgent(a.urgency) && !AttentionRank.isUrgent(b.urgency)) {
      expect(ab).toBeLessThan(0)
    }
  }),
)

propTest(
  "AttentionRank.resolveUrgency never lets agent writes override a human override",
  { profile: "pr" },
  property(urgencyGen, urgencyGen, gen.bool(), (currentUrgency, incoming, boost) => {
    const res = AttentionRank.resolveUrgency(
      { urgency: currentUrgency, human_urgency_override: true },
      incoming,
      "agent",
      boost,
    )
    expect(res.urgency).toBe(currentUrgency)
    expect(res.human_urgency_override).toBe(true)

    const human = AttentionRank.resolveUrgency(
      { urgency: currentUrgency, human_urgency_override: false },
      incoming,
      "human",
      boost,
    )
    expect(human.urgency).toBe(incoming)
    expect(human.human_urgency_override).toBe(true)

    // Teammate boost never auto-promotes non-urgent to urgent.
    const boosted = AttentionRank.resolveUrgency(undefined, incoming, "agent", true)
    if (!AttentionRank.isUrgent(incoming)) {
      expect(AttentionRank.isUrgent(boosted.urgency)).toBe(false)
    }
  }),
)
