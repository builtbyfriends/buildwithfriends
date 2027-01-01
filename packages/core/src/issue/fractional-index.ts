export * as FractionalIndex from "./fractional-index.js"

/**
 * Lexicographical base62 fractional indexing (Rocicorp `fractional-indexing` algorithm).
 * Produces ASCII-ordered strings (`0-9A-Za-z`) that support O(1) single-row reorders
 * without IEEE-754 float bisection exhaustion.
 */
export const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const ZERO = DIGITS[0]
const SMALLEST_INT = "A00000000000000000000000000"
const INT_ZERO = "a0"

function integerLength(head: string): number {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - "a".charCodeAt(0) + 2
  if (head >= "A" && head <= "Z") return "Z".charCodeAt(0) - head.charCodeAt(0) + 2
  throw new Error(`Invalid order key head: ${head}`)
}

function getIntegerPart(key: string): string {
  const len = integerLength(key[0])
  if (len > key.length) throw new Error(`Invalid order key: ${key}`)
  return key.slice(0, len)
}

function validateOrderKey(key: string): void {
  if (key === SMALLEST_INT) throw new Error(`Invalid order key: ${key}`)
  const intPart = getIntegerPart(key)
  const fracPart = key.slice(intPart.length)
  if (fracPart.length > 0 && fracPart.at(-1) === ZERO) {
    throw new Error(`Invalid order key (trailing zero): ${key}`)
  }
}

const LAST_DIGIT = DIGITS.at(-1) ?? "z"

function incrementInteger(x: string): string | null {
  const [head, ...digs] = x.split("")
  let carry = true
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) + 1
    if (d === DIGITS.length) {
      digs[i] = ZERO
      continue
    }
    digs[i] = DIGITS.charAt(d)
    carry = false
  }
  if (!carry) return head + digs.join("")
  if (head === "Z") return INT_ZERO
  if (head === "z") return null
  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1)
  if (nextHead > "a") {
    digs.push(ZERO)
  } else {
    digs.pop()
  }
  return nextHead + digs.join("")
}

function decrementInteger(x: string): string | null {
  const [head, ...digs] = x.split("")
  let borrow = true
  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) - 1
    if (d === -1) {
      digs[i] = LAST_DIGIT
      continue
    }
    digs[i] = DIGITS.charAt(d)
    borrow = false
  }
  if (!borrow) return head + digs.join("")
  if (head === "a") return "Z" + LAST_DIGIT
  if (head === "A") return null
  const prevHead = String.fromCharCode(head.charCodeAt(0) - 1)
  if (prevHead < "Z") {
    digs.push(LAST_DIGIT)
  } else {
    digs.pop()
  }
  return prevHead + digs.join("")
}

function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new Error(`${a} >= ${b}`)
  if ((a.length > 0 && a.at(-1) === ZERO) || (b !== null && b.length > 0 && b.at(-1) === ZERO)) {
    throw new Error("Trailing zero in fractional part")
  }
  if (b !== null) {
    let n = 0
    while ((a[n] ?? ZERO) === b[n]) n++
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
  }
  const digitA = a.length > 0 ? DIGITS.indexOf(a[0]) : 0
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length
  if (digitB - digitA > 1) {
    const midDigit = Math.round(0.5 * (digitA + digitB))
    return DIGITS[midDigit]
  }
  if (b !== null && b.length > 1) return b.slice(0, 1)
  return DIGITS[digitA] + midpoint(a.slice(1), null)
}

/**
 * Generates a single lexicographical key strictly between `a` and `b`.
 * Pass `null` for `a` to prepend, `null` for `b` to append, or both `null` for the initial key (`"a0"`).
 */
export function generateKeyBetween(a: string | null, b: string | null): string {
  if (a !== null) validateOrderKey(a)
  if (b !== null) validateOrderKey(b)
  if (a !== null && b !== null && a >= b) throw new Error(`${a} >= ${b}`)
  if (a === null) {
    if (b === null) return INT_ZERO
    const ib = getIntegerPart(b)
    const fb = b.slice(ib.length)
    if (ib === SMALLEST_INT) return ib + midpoint("", fb)
    if (ib < b) return ib
    const res = decrementInteger(ib)
    if (res === null) throw new Error("Cannot decrement any more")
    return res
  }
  if (b === null) {
    const ia = getIntegerPart(a)
    const fa = a.slice(ia.length)
    const i = incrementInteger(ia)
    return i === null ? ia + midpoint(fa, null) : i
  }
  const ia = getIntegerPart(a)
  const fa = a.slice(ia.length)
  const ib = getIntegerPart(b)
  const fb = b.slice(ib.length)
  if (ia === ib) return ia + midpoint(fa, fb)
  const i = incrementInteger(ia)
  if (i === null) throw new Error("Cannot increment any more")
  if (i < b) return i
  return ia + midpoint(fa, null)
}

/**
 * Generates `n` evenly spaced, strictly increasing keys between `a` and `b`
 * (used for multi-card drag-and-drop batches).
 */
export function generateNKeysBetween(a: string | null, b: string | null, n: number): ReadonlyArray<string> {
  if (n <= 0) return []
  if (n === 1) return [generateKeyBetween(a, b)]
  if (b === null) {
    let c = generateKeyBetween(a, b)
    const result = [c]
    for (let i = 0; i < n - 1; i++) {
      c = generateKeyBetween(c, b)
      result.push(c)
    }
    return result
  }
  if (a === null) {
    let c = generateKeyBetween(a, b)
    const result = [c]
    for (let i = 0; i < n - 1; i++) {
      c = generateKeyBetween(a, c)
      result.push(c)
    }
    result.reverse()
    return result
  }
  const mid = Math.floor(n / 2)
  const c = generateKeyBetween(a, b)
  return [...generateNKeysBetween(a, c, mid), c, ...generateNKeysBetween(c, b, n - mid - 1)]
}
