#!/usr/bin/env bun
import { existsSync } from "node:fs"
import { rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

const USAGE = `Films the desktop app while it is used, one step on a line:

  cd packages/desktop && ./app --no-window --one-pixel --inspect-socket /tmp/app.sock &
  bun script/film.ts --socket /tmp/app.sock --out /tmp/film.mp4 <<'STEPS'
  click Issues
  click General (2)
  type Buy flowers
  key enter
  see Buy flowers
  STEPS

Steps:
  click <text>      goes to a part by what is written on it, and presses. (2) takes the second one. Or give x,y
  move <text>       only goes there
  double <text>     presses twice, which picks a word
  drag <x,y>        holds the button on the way from where the pointer is
  type <text>       writes letter by letter
  key <name>        enter, escape, tab, up, cmd+k, ...
  scroll <points>   down is positive
  see <text>        films until this stands in the window, for at most 20 seconds of film
  gone <text>       films until this is gone
  wait <seconds>
  shot <file.png>   also keeps a picture
  expect <error>    the film is about this error, by the words that the app's log has for it, such as sign-in refused
  # ...             a note

The film fails if the app had any error since it started, or isn't connected at the end, also in a private chat. What was filmed is then in
<out>.failed.mp4, so it can't be taken for proof.

The clock of the app stands still between pictures, so a film is smooth however long a picture takes. Leave out
--one-pixel for a film at double size, which takes three times as long.`

type Rect = { x: number; y: number; w: number; h: number }
type Node = { kind: string; text: string; rect: Rect }
type Window = { w: number; h: number; scale: number }
type Hello = { log?: string; run?: number }
type LogLine = { level: string; msg: string; fields: { run?: number } }
type Event = { kind: string; x?: number; y?: number; dy?: number; key?: string; text?: string }

const FPS = 30
const MOST_WAIT = 20

const { values } = parseArgs({
  options: { socket: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" } },
})
if (values.help || !values.socket || !values.out) {
  console.log(USAGE)
  process.exit(values.help ? 0 : 1)
}
const out = resolve(values.out)

const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
let asked = 0
let rest = ""
const decoder = new TextDecoder()
const failAll = (reason: string) => {
  for (const one of waiting.values()) one.reject(new Error(reason))
  waiting.clear()
}
const socket = await Bun.connect({
  unix: values.socket,
  socket: {
    data(_, bytes) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) {
        const rawAnswer: unknown = JSON.parse(line)
        if (typeof rawAnswer !== "object" || rawAnswer === null || !("id" in rawAnswer)) continue
        const id = Number(rawAnswer.id)
        const one = waiting.get(id)
        waiting.delete(id)
        const err = "error" in rawAnswer ? rawAnswer.error : undefined
        if (typeof err === "object" && err !== null && "message" in err && typeof err.message === "string") {
          one?.reject(new Error(err.message))
        } else {
          one?.resolve("result" in rawAnswer ? rawAnswer.result : undefined)
        }
      }
    },
    close: () => failAll("The app closed the socket"),
    error: (_, error) => failAll(error.message),
  },
})

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function parseWindowsResult(raw: unknown): Window[] {
  if (typeof raw !== "object" || raw === null || !("windows" in raw) || !isUnknownArray(raw.windows)) return []
  const out: Window[] = []
  for (const item of raw.windows) {
    if (
      typeof item === "object" &&
      item !== null &&
      "w" in item &&
      typeof item.w === "number" &&
      "h" in item &&
      typeof item.h === "number" &&
      "scale" in item &&
      typeof item.scale === "number"
    ) {
      out.push({ w: item.w, h: item.h, scale: item.scale })
    }
  }
  return out
}

function parseNodesResult(raw: unknown): Node[] {
  if (typeof raw !== "object" || raw === null || !("nodes" in raw) || !isUnknownArray(raw.nodes)) return []
  const out: Node[] = []
  for (const item of raw.nodes) {
    if (
      typeof item === "object" &&
      item !== null &&
      "kind" in item &&
      typeof item.kind === "string" &&
      "text" in item &&
      typeof item.text === "string" &&
      "rect" in item &&
      typeof item.rect === "object" &&
      item.rect !== null &&
      "x" in item.rect &&
      typeof item.rect.x === "number" &&
      "y" in item.rect &&
      typeof item.rect.y === "number" &&
      "w" in item.rect &&
      typeof item.rect.w === "number" &&
      "h" in item.rect &&
      typeof item.rect.h === "number"
    ) {
      out.push({
        kind: item.kind,
        text: item.text,
        rect: { x: item.rect.x, y: item.rect.y, w: item.rect.w, h: item.rect.h },
      })
    }
  }
  return out
}

function parseHelloResult(raw: unknown): Hello {
  if (typeof raw !== "object" || raw === null) return {}
  return {
    log: "log" in raw && typeof raw.log === "string" ? raw.log : undefined,
    run: "run" in raw && typeof raw.run === "number" ? raw.run : undefined,
  }
}

function parseSyncStatusResult(raw: unknown): { link: string; atGate: boolean } {
  if (typeof raw !== "object" || raw === null) return { link: "", atGate: false }
  return {
    link: "link" in raw && typeof raw.link === "string" ? raw.link : "",
    atGate: "at_gate" in raw && raw.at_gate === true,
  }
}

function parseLogLine(line: string): LogLine | undefined {
  const raw: unknown = JSON.parse(line)
  if (typeof raw !== "object" || raw === null) return undefined
  if (!("level" in raw) || typeof raw.level !== "string") return undefined
  if (!("msg" in raw) || typeof raw.msg !== "string") return undefined
  const rawFields = "fields" in raw && typeof raw.fields === "object" && raw.fields !== null ? raw.fields : {}
  const run = "run" in rawFields && typeof rawFields.run === "number" ? rawFields.run : undefined
  return { level: raw.level, msg: raw.msg, fields: { run } }
}

const ask = <T>(method: string, params: object, parse: (value: unknown) => T) =>
  new Promise<T>((resolve, reject) => {
    asked += 1
    waiting.set(asked, { resolve: (value) => resolve(parse(value)), reject })
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: asked, method, params })}\n`)
  })
const askVoid = (method: string, params: object = {}) => ask(method, params, () => undefined)

const appWindow = (await ask("windows", {}, parseWindowsResult))[0]
if (!appWindow) throw new Error("The app has no window")
let virtualClock = true
try {
  // Only a clock that stands still can be moved, so it has to stop first.
  await askVoid("clock", { mode: "virtual" })
  await askVoid("clock", { advance: 1 })
} catch {
  virtualClock = false
}
const [width, height] = [Math.round(appWindow.w * appWindow.scale), Math.round(appWindow.h * appWindow.scale)]
const pointer = drawPointer(appWindow.scale)
const folder = existsSync("/dev/shm") ? "/dev/shm" : tmpdir()
const raws: [string, string] = [`${folder}/film-${process.pid}-0.bgra`, `${folder}/film-${process.pid}-1.bgra`]

const encoder = Bun.spawn(
  // prettier-ignore
  ["ffmpeg", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr0", "-s", `${width}x${height}`, "-r", `${FPS}`, "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", out],
  { stdin: "pipe", stdout: "ignore", stderr: "inherit" },
)

let [x, y] = [appWindow.w * 0.62, appWindow.h * 0.62]
let shown = true
let count = 0
let encodeChain: Promise<void> = Promise.resolve()
const slotReady: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()]

/** Everything for one picture goes out at once, so that the app draws once for it. */
async function frame(...events: Event[]) {
  const slot: 0 | 1 = count % 2 === 0 ? 0 : 1
  const rawPath = raws[slot]
  await slotReady[slot]
  if (virtualClock) {
    await Promise.all([
      ...(events.length > 0 ? [askVoid("input", { events })] : []),
      askVoid("clock", { advance: count % 3 === 0 ? 34 : 33 }),
      askVoid("snap", { path: rawPath }),
    ])
  } else {
    if (events.length > 0) await askVoid("input", { events })
    await Bun.sleep(count % 3 === 0 ? 34 : 33)
    await askVoid("snap", { path: rawPath })
  }
  const drawPtr = shown
  const px = x
  const py = y
  const readDone = Bun.file(rawPath)
    .arrayBuffer()
    .then((buf) => {
      const picture = new Uint8Array(buf)
      if (drawPtr) putPointer(picture, px, py)
      return picture
    })
  slotReady[slot] = readDone.then(
    () => undefined,
    () => undefined,
  )
  encodeChain = encodeChain.then(async () => {
    const picture = await readDone
    await encoder.stdin.write(picture)
  })
  count += 1
}
async function hold(seconds: number) {
  for (let i = 0; i < Math.round(seconds * FPS); i++) await frame()
}
const nodes = async () => (await ask("tree", {}, parseNodesResult)).filter((node) => node.text)

async function place(target: string): Promise<{ x: number; y: number }> {
  const point = target.match(/^(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/)
  if (point) return { x: Number(point[1]), y: Number(point[2]) }
  const [, text = target, nth = "1"] = target.match(/^(.*?)\s+\((\d+)\)$/) ?? []
  for (let i = 0; ; i++) {
    const all = (await nodes()).filter(
      ({ rect }) => rect.w > 0 && rect.y + rect.h / 2 >= 0 && rect.y + rect.h / 2 <= appWindow.h,
    )
    const same = all.filter((node) => node.text === text)
    const like = same.length > 0 ? same : all.filter((node) => node.text.includes(text))
    const used = like.filter((node) => node.kind === "Button" || node.kind === "Field")
    const found = (used.length > 0 ? used : like)[Number(nth) - 1]
    if (found) return { x: found.rect.x + Math.min(found.rect.w / 2, 60), y: found.rect.y + found.rect.h / 2 }
    if (i >= 5 * FPS)
      throw new Error(
        `Not in the window: ${target}. There is: ${[...new Set(all.map((node) => node.text))].join(" | ")}`,
      )
    await frame()
  }
}
const ease = (part: number) => part * part * (3 - 2 * part)
async function go(target: string) {
  const to = await place(target)
  const from = { x, y }
  const far = Math.hypot(to.x - from.x, to.y - from.y)
  const steps = Math.max(1, Math.round(FPS * Math.min(0.9, 0.25 + far / 1500)))
  shown = true
  for (let i = 1; i <= steps; i++) {
    const part = ease(i / steps)
    x = from.x + (to.x - from.x) * part
    y = from.y + (to.y - from.y) * part
    await frame({ kind: "move", x, y })
  }
}

const steps: Record<string, (words: string) => Promise<void>> = {
  move: go,
  async click(words) {
    await go(words)
    await frame({ kind: "down", x, y })
    await frame()
    await frame({ kind: "up", x, y })
    await hold(0.5)
  },
  async double(words) {
    await go(words)
    for (let i = 0; i < 2; i++) {
      await frame({ kind: "down", x, y })
      await frame({ kind: "up", x, y })
    }
    await hold(0.5)
  },
  async drag(words) {
    await frame({ kind: "down", x, y })
    await go(words)
    await frame({ kind: "up", x, y })
    await hold(0.5)
  },
  async type(words) {
    shown = false
    for (const text of words) {
      await frame({ kind: "text", text })
      if (" ,.".includes(text)) await frame()
    }
    await hold(0.3)
  },
  async key(words) {
    await frame({ kind: "key", key: words })
    await hold(0.4)
  },
  async scroll(words) {
    const far = Number(words)
    if (!Number.isFinite(far)) throw new Error(`Not a number of points: ${words}`)
    let done = 0
    for (let i = 1; i <= FPS; i++) {
      const to = far * ease(i / FPS)
      await frame({ kind: "wheel", x, y, dy: to - done })
      done = to
    }
  },
  see: (words) => until(words, true),
  gone: (words) => until(words, false),
  async wait(words) {
    const seconds = Number(words)
    if (!(seconds > 0)) throw new Error(`Not a number of seconds: ${words}`)
    await hold(seconds)
  },
  async expect(words) {
    expected.push(words)
  },
  async shot(words) {
    await askVoid("snap", { path: resolve(words) })
  },
}
/** What went wrong in the app since it started, from its log. How it drew is no error. */
async function errors() {
  const { log, run } = await ask("hello", {}, parseHelloResult)
  if (!log || !run) throw new Error("This app can't say where its log is. Build it again")
  if (!existsSync(log)) throw new Error(`The app has no log, so its errors can't be seen: ${log}`)
  const lines = (await Bun.file(log).text()).split("\n").filter(Boolean)
  return lines
    .map(parseLogLine)
    .filter((line): line is LogLine => line !== undefined)
    .filter((line) => line.fields.run === run && ["warn", "error"].includes(line.level.toLowerCase()))
    .filter((line) => !["slow frame", "motion"].includes(line.msg))
}
/** Fails for every error that no step expected, and for an expected one that didn't come. */
async function verdict() {
  const found = await errors()
  const missing = expected.filter((words) => !found.some((line) => line.msg.includes(words)))
  const wrong = found.filter((line) => !expected.some((words) => line.msg.includes(words)))
  if (wrong.length > 0) throw new Error(`The app had errors:\n${wrong.map((line) => JSON.stringify(line)).join("\n")}`)
  if (missing.length > 0) throw new Error(`These errors didn't come: ${missing.join(", ")}`)
  const sync = await ask("sync.status", {}, parseSyncStatusResult)
  if (expected.length === 0 && !sync.atGate && sync.link !== "Live")
    throw new Error(`The app isn't connected: ${sync.link}. Sign in to a local backend first`)
}
async function until(text: string, there: boolean) {
  for (let i = 0; i < MOST_WAIT * FPS; i++) {
    if (i % 5 === 0 && (await nodes()).some((node) => node.text.includes(text)) === there) return hold(0.6)
    await frame()
  }
  throw new Error(there ? `It didn't come: ${text}` : `It is still there: ${text}`)
}

const started = performance.now()
const expected: string[] = []
let failed: string | undefined
try {
  const lines = (await Bun.stdin.text()).split("\n").map((line) => line.trim())
  await hold(0.4)
  for (const line of lines.filter((line) => line && !line.startsWith("#"))) {
    const [name = "", words = ""] = line.split(/\s+(.*)/s)
    const step = steps[name]
    if (!step) throw new Error(`There is no step "${name}". There is: ${Object.keys(steps).join(", ")}`)
    await step(words).catch((error: unknown) => {
      throw new Error(`${line}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    })
  }
  await hold(0.8)
  await verdict()
} catch (error) {
  failed = error instanceof Error ? error.message : String(error)
}
await askVoid("clock", { mode: "wall" }).catch(() => undefined)
socket.end()
await encodeChain.catch((error: unknown) => {
  if (!failed) failed = error instanceof Error ? error.message : String(error)
})
await encoder.stdin.end()
const code = await encoder.exited
// It ends at the step that failed, which shows why.
const kept = failed ? out.replace(/(\.\w+)?$/, ".failed$1") : out
if (failed) {
  // One from before would still look like proof.
  await rename(out, kept)
}
await Promise.all(raws.map((file) => rm(file, { force: true })))
console.log(`${kept}: ${(count / FPS).toFixed(1)} s of film in ${((performance.now() - started) / 1000).toFixed(1)} s`)
if (failed) console.error(failed)
process.exit(failed || code !== 0 ? 1 : 0)

/** A Mac pointer with a white edge. Each pixel is made from 8 by 8 points. */
function drawPointer(scale: number) {
  // prettier-ignore
  const shape = [[0, 0], [0, 17.2], [4.1, 13.6], [6.7, 19.6], [9.4, 18.4], [6.9, 12.6], [12.2, 12.2]] as const
  const edge = 1.1
  const pad = 2
  const size = Math.ceil((20 + 2 * pad) * scale)
  const ink = new Float32Array(size * size)
  const alpha = new Float32Array(size * size)
  for (let i = 0; i < size * size * 64; i++) {
    const at = Math.floor(i / 64)
    const px = ((at % size) + ((i % 8) + 0.5) / 8) / scale - pad
    const py = (Math.floor(at / size) + ((Math.floor(i / 8) % 8) + 0.5) / 8) / scale - pad
    let inside = false
    let near = Infinity
    shape.forEach(([ax, ay], n) => {
      const nextPt = shape[(n + 1) % shape.length] ?? shape[0]
      const [bx, by] = nextPt
      if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside
      const along = Math.max(
        0,
        Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)),
      )
      near = Math.min(near, Math.hypot(px - ax - along * (bx - ax), py - ay - along * (by - ay)))
    })
    if (inside) ink[at] = (ink[at] ?? 0) + 1 / 64
    if (inside || near <= edge) alpha[at] = (alpha[at] ?? 0) + 1 / 64
  }
  return { size, pad: pad * scale, ink, alpha }
}

function putPointer(picture: Uint8Array, pxAt: number, pyAt: number) {
  if (!appWindow) return
  const left = Math.round(pxAt * appWindow.scale - pointer.pad)
  const top = Math.round(pyAt * appWindow.scale - pointer.pad)
  for (let i = 0; i < pointer.size * pointer.size; i++) {
    const px = left + (i % pointer.size)
    const py = top + Math.floor(i / pointer.size)
    const alpha = pointer.alpha[i] ?? 0
    if (alpha === 0 || px < 0 || py < 0 || px >= width || py >= height) continue
    const at = (py * width + px) * 4
    const white = 255 * (alpha - (pointer.ink[i] ?? 0))
    for (let c = at; c < at + 3; c++) picture[c] = (picture[c] ?? 0) * (1 - alpha) + white
  }
}
