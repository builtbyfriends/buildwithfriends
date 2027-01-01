/**
 * Deterministic xoshiro128** PRNG + adversarial payload generators for chaos QA.
 * Every random decision (actions, payloads, fault schedules) derives from a single seed
 * so any discovered bug replays identically from `--seed <n>`.
 */
export class SeededRng {
  private s0: number
  private s1: number
  private s2: number
  private s3: number

  constructor(seed: number) {
    let x = seed >>> 0
    const nextSplitMix = () => {
      x = (x + 0x9e3779b9) >>> 0
      let z = x
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
      return (z ^ (z >>> 16)) >>> 0
    }
    this.s0 = nextSplitMix() || 1
    this.s1 = nextSplitMix()
    this.s2 = nextSplitMix()
    this.s3 = nextSplitMix()
  }

  /** Returns a uniform float in [0, 1). */
  next(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0
    const t = (this.s1 << 9) >>> 0
    this.s2 ^= this.s0
    this.s3 ^= this.s1
    this.s1 ^= this.s2
    this.s0 ^= this.s3
    this.s2 ^= t
    this.s3 = rotl(this.s3, 11)
    return result / 0x100000000
  }

  /** Returns an integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) return min
    return min + Math.floor(this.next() * (max - min + 1))
  }

  chance(probability: number): boolean {
    if (probability <= 0) return false
    if (probability >= 1) return true
    return this.next() < probability
  }

  pick<T>(items: ReadonlyArray<T>): T {
    if (items.length === 0) throw new Error("SeededRng.pick called on empty array")
    const target = Math.floor(this.next() * items.length)
    let index = 0
    for (const item of items) {
      if (index === target) return item
      index += 1
    }
    throw new Error("SeededRng.pick called on empty array")
  }

  weighted<T>(entries: ReadonlyArray<readonly [number, T]>): T {
    if (entries.length === 0) throw new Error("SeededRng.weighted called on empty array")
    const total = entries.reduce((sum, entry) => sum + entry[0], 0)
    let cursor = this.next() * total
    let index = 0
    const lastIndex = entries.length - 1
    for (const entry of entries) {
      cursor -= entry[0]
      if (cursor <= 0 || index === lastIndex) return entry[1]
      index += 1
    }
    throw new Error("SeededRng.weighted called on empty array")
  }

  fork(salt: number): SeededRng {
    return new SeededRng((this.int(0, 0x7fffffff) ^ Math.imul(salt, 0x45d9f3b)) >>> 0)
  }
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0
}

const ADVERSARIAL_STRINGS: ReadonlyArray<string> = [
  "",
  " ",
  "\t\r\n\u0000\u0007\u001b[31mRED\u001b[0m",
  "Hello \u202eTXET_LTR_REVERSAL\u202c world",
  "👨‍👩‍👧‍👦".repeat(48),
  "Z\u0300\u0301\u0302\u0303\u0304\u0305\u0306\u0307\u0308a\u030a\u030b\u030cl\u030d\u030eg\u030fo",
  "'; DROP TABLE messages; --",
  "<script>alert(1)</script><img src=x onerror=alert(2)>",
  "../../../etc/passwd",
  "${process.env.SECRET} {{7*7}} %s%s%s%s%n",
  '{"__proto__":{"admin":true},"constructor":{"prototype":{"polluted":true}}}',
  "null",
  "undefined",
  "NaN",
  "-0",
  "9007199254740993",
  "a".repeat(2048),
  "🚀🔥💥⚡🧪".repeat(120),
  "line1\n".repeat(120),
  "@everyone @here @bot_0 @nonexistent_user #general",
]

const EMOJIS: ReadonlyArray<string> = ["🔥", "👀", "🚀", "💀", "🎉", "❤️", "👨‍👩‍👧‍👦", "🫠", "⚡", "invalid-emoji-key"]

const CHANNEL_SLUGS: ReadonlyArray<string> = [
  "chaos-room",
  "a",
  "room-with-dashes-123",
  "UPPER_CASE_INVALID",
  "../escape",
  "x".repeat(90),
  "general",
]

export function adversarialMessage(rng: SeededRng, tag: string): string {
  const kind = rng.weighted([
    [45, "normal"],
    [25, "corpus"],
    [15, "long"],
    [15, "unicode-mix"],
  ])
  if (kind === "normal") {
    return `[${tag}] msg-${rng.int(1, 99999)} ${rng.pick(["hello", "ship it", "check sync", "ping", "race test"])}`
  }
  if (kind === "corpus") {
    return `[${tag}] ${rng.pick(ADVERSARIAL_STRINGS)}`
  }
  if (kind === "long") {
    return `[${tag}] ${"chaos ".repeat(rng.int(80, 600))}`
  }
  const chunkA = rng.pick(ADVERSARIAL_STRINGS).slice(0, 64)
  const chunkB = rng.pick(EMOJIS)
  return `[${tag}] ${chunkA} ${chunkB} \u200b\u200d\ufeff ${rng.int(-2147483648, 2147483647)}`
}

export function adversarialEmoji(rng: SeededRng): string {
  return rng.pick(EMOJIS)
}

export function adversarialChannelName(rng: SeededRng): string {
  return `${rng.pick(CHANNEL_SLUGS)}-${rng.int(1, 999)}`
}

const FTS5_ADVERSARIAL_QUERIES: ReadonlyArray<string> = [
  "",
  " ",
  "*",
  "AND OR NOT",
  '"""unclosed quote',
  "(((nested)))",
  "NEAR/5 foo",
  "body:hello",
  "col_nonexistent:test",
  "'; DROP TABLE messages_fts; --",
  "a".repeat(512),
  "🚀🔥💥",
  "\u0000\u202ereverse",
  "-foo +bar ^baz",
  "chaos",
  "msg-1",
]

export function adversarialSearchQuery(rng: SeededRng): string {
  return rng.pick(FTS5_ADVERSARIAL_QUERIES)
}

export function adversarialMemoryPath(rng: SeededRng): string {
  return rng.pick([
    "notes/chaos.md",
    "architecture/sync.md",
    "../escape.md",
    "/etc/passwd",
    "",
    "a/".repeat(40) + "deep.md",
    "unicode-🔥-notes.md",
  ])
}

export function malformedWsFrame(rng: SeededRng): string {
  return rng.pick([
    "{not json",
    "",
    "null",
    "[]",
    "12345",
    JSON.stringify({ type: "chat.send" }),
    JSON.stringify({ type: "chat.send", channelID: "ch_nonexistent", body: 12345 }),
    JSON.stringify({ type: "chat.delete", channelID: "ch_fake", messageID: "msg_fake" }),
    JSON.stringify({ type: "unknown.op", payload: { nested: [1, 2, 3] } }),
    JSON.stringify({ type: "voice.join", channelID: "../../bad" }),
    JSON.stringify({ type: "channel.read", channelID: "ch_x", seq: -9999999999 }),
    JSON.stringify({ type: "typing.set", channelID: "ch_x", typing: "yes" }),
  ])
}
