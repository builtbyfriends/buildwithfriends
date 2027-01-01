import { expect } from "bun:test"
import { collect, gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { FractionalIndex } from "../src/issue/fractional-index.js"

const VALID_CHARS = new Set(FractionalIndex.DIGITS.split(""))

function assertValidKey(key: string) {
  expect(key.length).toBeGreaterThanOrEqual(2)
  for (const ch of key) {
    expect(VALID_CHARS.has(ch)).toBe(true)
  }
}

const opGen = gen.oneOf(
  gen.constant({ kind: "prepend" as const }),
  gen.constant({ kind: "append" as const }),
  gen.int(0, 15).map((index) => ({ kind: "between" as const, index })),
  gen.int(0, 15).map((index) => ({ kind: "delete" as const, index })),
)

propTest(
  "FractionalIndex.generateKeyBetween keeps arbitrary insert chains strictly ordered",
  { profile: "pr" },
  property(gen.array(opGen, { minLength: 1, maxLength: 24 }), (ops) => {
    const keys: string[] = []
    for (const op of ops) {
      if (keys.length === 0) {
        const k = FractionalIndex.generateKeyBetween(null, null)
        assertValidKey(k)
        keys.push(k)
        continue
      }
      if (op.kind === "prepend") {
        collect("prepend")
        const k = FractionalIndex.generateKeyBetween(null, keys[0])
        assertValidKey(k)
        expect(k < keys[0]).toBe(true)
        keys.unshift(k)
      } else if (op.kind === "append") {
        collect("append")
        const last = keys.at(-1)!
        const k = FractionalIndex.generateKeyBetween(last, null)
        assertValidKey(k)
        expect(last < k).toBe(true)
        keys.push(k)
      } else if (op.kind === "delete") {
        collect("delete")
        keys.splice(op.index % keys.length, 1)
      } else {
        collect("between")
        const i = op.index % keys.length
        const a = keys[i]
        const b = i + 1 < keys.length ? keys[i + 1] : null
        const k = FractionalIndex.generateKeyBetween(a, b)
        assertValidKey(k)
        expect(a < k).toBe(true)
        if (b !== null) expect(k < b).toBe(true)
        keys.splice(i + 1, 0, k)
      }
    }
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1] < keys[i]).toBe(true)
    }
  }),
)

propTest(
  "FractionalIndex.generateNKeysBetween produces n strictly ordered keys inside bounds",
  { profile: "pr" },
  property(gen.array(opGen, { minLength: 0, maxLength: 8 }), gen.int(0, 12), gen.int(0, 10), (setupOps, n, slot) => {
    const existing: string[] = []
    for (const op of setupOps) {
      if (existing.length === 0) {
        existing.push(FractionalIndex.generateKeyBetween(null, null))
      } else if (op.kind === "prepend") {
        existing.unshift(FractionalIndex.generateKeyBetween(null, existing[0]))
      } else if (op.kind === "append") {
        existing.push(FractionalIndex.generateKeyBetween(existing.at(-1)!, null))
      } else if (op.kind === "delete") {
        existing.splice(op.index % existing.length, 1)
      } else {
        const i = op.index % existing.length
        const b = i + 1 < existing.length ? existing[i + 1] : null
        existing.splice(i + 1, 0, FractionalIndex.generateKeyBetween(existing[i], b))
      }
    }

    const pos = slot % (existing.length + 1)
    const a = pos === 0 ? null : existing[pos - 1]
    const b = pos === existing.length ? null : existing[pos]
    const batch = FractionalIndex.generateNKeysBetween(a, b, n)

    expect(batch.length).toBe(n)
    for (let i = 0; i < batch.length; i++) {
      const k = batch[i]
      assertValidKey(k)
      if (a !== null) expect(a < k).toBe(true)
      if (b !== null) expect(k < b).toBe(true)
      if (i > 0) expect(batch[i - 1] < k).toBe(true)
    }
  }),
)
