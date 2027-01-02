/**
 * Records the desktop app for the website: every screen it is told to open, as lists of what the window draws.
 * `services/site/public/replica.js` draws them again in the page.
 *
 *   bun script/record-replica.ts --socket <inspector socket> --images <folder> --out services/site/public/app [--only id,id] [--theme Light]
 *
 * The app is a dev build (`blood build desktop.main --dev`), signed in to a space with sample data, and started with
 * `--no-window --inspect-socket <socket>`. `<folder>/names.json` says what the pictures are called
 * (`services/site/public/app/img/<name>.webp`) by their numbers; the script prints the numbers that are missing. What the screens are and where a press leads is in `replica-screens.ts`.
 */
import { existsSync, mkdirSync } from "node:fs"
import { parseArgs } from "node:util"
import { holds, mendAll, type Op } from "./replica-mend.ts"
import { overlays, screens, words, type Screen } from "./replica-screens.ts"

const { values: args } = parseArgs({
  options: {
    socket: { type: "string" },
    images: { type: "string" },
    out: { type: "string" },
    only: { type: "string" },
    theme: { type: "string" },
  },
})
const { socket, images, out } = args
if (!socket || !images || !out) throw new Error("--socket, --images and --out are needed")
const only = args.only?.split(",")

const WIDTH = 1344
const HEIGHT = 760
const NO_CLIP = 0xffffffff
const SETTLE_MS = 260

type Rect = { x: number; y: number; w: number; h: number }
type Node = {
  id: string
  parent: string
  kind: string
  text: string
  value: string
  states: string[]
  does: string[]
  rect: Rect
}
type Quad = {
  at: number[]
  kind: number
  flags: number
  radii: number[]
  border: number[]
  fill: number[]
  ink: number[]
  shadow: number[]
  clip: number[]
}
type Stroke = { ctrl: number[]; end: number[]; arc: number[]; ink: number[]; meta: number[] }
type Tri = { a: number[]; b: number[]; c: number[]; ink: number[]; meta: number[] }
type Text = {
  at: number[]
  text: string
  size: number
  face: number
  align: number
  ink: number[]
  clip: number[]
  slot: number[]
}
type Image = { at: number[]; clip: number[]; uv: number[]; tint: number[]; image: number; flags: number }
type Paint = {
  w: number
  h: number
  quads: Quad[]
  strokes: Stroke[]
  tris: Tri[]
  texts: Text[]
  images: Image[]
  clips: { rect: number[]; radii: number[] }[]
}
/** One thing that is drawn, as the page reads it. The first entry says what it is. */
type Drawn = { rank: number; box: Rect; clip: number[] | null; op: Op }
type Group = { ops: Op[]; keys: string[] }
type Shot = { groups: Map<string, Group>; nodes: Node[]; areas: Map<string, Area>; homes: Map<string, string> }
type Area = { rect: Rect; clip: number[] | null; top: number; height: number; tail: number }
type Patch = { [group: string]: [number[], [number, Op][]] }

/** What is there for sure, or the end. */
function sure<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Something is missing in what the app says it drew")
  return value
}
const num = (value: unknown): number => {
  if (typeof value !== "number") throw new Error(`Not a number: ${JSON.stringify(value)}`)
  return value
}
const str = (value: unknown): string => {
  if (typeof value !== "string") throw new Error(`Not text: ${JSON.stringify(value)}`)
  return value
}
const listOrNull = (value: Op[number] | undefined): number[] | null => (Array.isArray(value) ? value : null)
const two = (list: number[]): [number, number] => [num(list[0]), num(list[1])]
const three = (list: number[]): [number, number, number] => [num(list[0]), num(list[1]), num(list[2])]
const four = (list: number[]): [number, number, number, number] => [
  num(list[0]),
  num(list[1]),
  num(list[2]),
  num(list[3]),
]

const has = (value: unknown, ...names: string[]) =>
  typeof value === "object" && value !== null && names.every((name) => name in value)
const isAnswer = (value: unknown): value is { id: number; error?: { message: string }; result?: unknown } =>
  has(value, "id")
const isPaint = (value: unknown): value is Paint => has(value, "quads", "strokes", "tris", "texts", "images", "clips")
const isTree = (value: unknown): value is { nodes: Node[] } => has(value, "nodes")

// The inspector speaks JSON-RPC, one message on each line.
const waiting = new Map<number, { ok: (result: unknown) => void; no: (error: Error) => void }>()
let partial = ""
let asked = 0
const decoder = new TextDecoder()
const link = await Bun.connect({
  unix: socket,
  socket: {
    data(_, bytes) {
      const lines = (partial + decoder.decode(bytes, { stream: true })).split("\n")
      partial = lines.pop() ?? ""
      for (const line of lines) {
        const answer: unknown = JSON.parse(line)
        if (!isAnswer(answer)) continue
        if (answer.error) waiting.get(answer.id)?.no(new Error(answer.error.message))
        else waiting.get(answer.id)?.ok(answer.result)
      }
    },
  },
})
const ask = (method: string, params: object = {}) =>
  new Promise<unknown>((ok, no) => {
    asked += 1
    waiting.set(asked, { ok, no })
    link.write(JSON.stringify({ jsonrpc: "2.0", id: asked, method, params }) + "\n")
  })
const input = (event: object) => ask("input", { events: [event] })
const nodesNow = async () => {
  const tree = await ask("tree", { all: true })
  if (!isTree(tree)) throw new Error("The inspector gave no tree")
  return tree.nodes
}

const round = (n: number, to = 100) => Math.round(n * to) / to
const inside = (a: Rect, b: Rect, slack = 1.5) =>
  a.x >= b.x - slack && a.y >= b.y - slack && a.x + a.w <= b.x + b.w + slack && a.y + a.h <= b.y + b.h + slack

// Colors: the app blends in linear light and a page doesn't. A see-through color gets the alpha that comes out the same
// over the surface of the theme.
const encode = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
const decode = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
let surface = [1, 1, 1]
const hex = (n: number) =>
  Math.round(Math.min(1, Math.max(0, n)) * 255)
    .toString(16)
    .padStart(2, "0")
/** `ink` is linear and already multiplied by its alpha. */
function color(ink: number[]): string | null {
  const alpha = sure(ink[3])
  if (alpha < 0.004) return null
  const own = [0, 1, 2].map((i) => encode(Math.min(1, sure(ink[i]) / alpha)))
  const text = own.map(hex).join("")
  if (alpha > 0.997) return `#${text}`
  let over = 0
  let under = 0
  for (const i of [0, 1, 2]) {
    const below = encode(sure(surface[i]))
    const mixed = encode(sure(surface[i]) * (1 - alpha) + sure(ink[i]))
    over += Math.abs(mixed - below)
    under += Math.abs(sure(own[i]) - below)
  }
  return `#${text}${hex(under > 0.05 ? over / under : alpha)}`
}
const textColor = (rgba: number[]) => {
  const alpha = sure(rgba[3]) / 255
  return color([...[0, 1, 2].map((i) => decode(sure(rgba[i]) / 255) * alpha), alpha])
}

const bandOf = (flags: number) => (flags >>> 8) & 255
/** Draw order: the layer of dialogs last, then the band, then the sort of thing. */
const rankOf = (over: boolean, band: number, sort: number) => (over ? 1e6 : 0) + band * 10 + sort

/** Everything in the paint, in the order that it is drawn. */
function drawn(paint: Paint): Drawn[] {
  const list: Drawn[] = []
  const clipAt = (slot: number) => {
    if (slot === NO_CLIP) return null
    const clip = paint.clips[slot]
    if (!clip || (!clip.rect[2] && !clip.rect[3])) return null
    return [
      ...clip.rect.map((n) => round(n)),
      ...(clip.radii.some((r) => r > 0) ? clip.radii.map((n) => round(n)) : []),
    ]
  }
  const plain = (clip: number[]) => (clip.some((n) => n !== 0) ? clip.map((n) => round(n)) : null)

  for (const q of paint.quads) {
    // The mark of the text field: the page's own field has one.
    if (q.flags & 64) continue
    const [x, y, w, h] = four(q.at.map((n) => round(n)))
    const fill = color(q.fill)
    const border = sure(q.border[0]) > 0.01 ? color(q.ink) : null
    const shade = q.kind === 0 && sure(q.shadow[0]) > 0.01 && sure(q.shadow[3]) > 0.001
    if (!fill && !border && !shade && q.kind !== 5) continue
    const radii = q.radii.every((r) => r === q.radii[0]) ? round(sure(q.radii[0])) : q.radii.map((r) => round(r))
    const clip = q.flags & 32 ? clipAt(q.flags >>> 16) : plain(q.clip)
    const op: Op =
      q.kind === 5
        ? ["g", x, y, w, h, radii, fill ?? faded(q.ink), color(q.ink) ?? faded(q.fill), sure(q.shadow[0]) > 0.5 ? 1 : 0]
        : [
            "q",
            x,
            y,
            w,
            h,
            radii,
            fill,
            border,
            border ? round(sure(q.border[0])) : 0,
            shade ? round(sure(q.shadow[0])) : 0,
            shade ? round(sure(q.shadow[1])) : 0,
            shade ? color([0, 0, 0, sure(q.shadow[3])]) : null,
          ]
    list.push({ rank: rankOf((q.flags & 4) > 0, bandOf(q.flags), 0), box: { x, y, w, h }, clip, op })
  }
  for (const t of paint.tris) {
    const ink = color(t.ink)
    if (!ink) continue
    const points = [...t.a, ...t.b, ...t.c]
    const xs = [sure(points[0]), sure(points[2]), sure(points[4])]
    const ys = [sure(points[1]), sure(points[3]), sure(points[5])]
    const box = { x: Math.min(...xs), y: Math.min(...ys), w: 0, h: 0 }
    box.w = Math.max(...xs) - box.x
    box.h = Math.max(...ys) - box.y
    const path = `M${xs.map((x, i) => `${round(x - box.x)} ${round(sure(ys[i]) - box.y)}`).join("L")}Z`
    list.push({
      rank: rankOf((sure(t.meta[1]) & 4) > 0, bandOf(sure(t.meta[1])), 1),
      box,
      clip: clipAt(sure(t.meta[0])),
      op: ["p", round(box.x), round(box.y), path, null, 0, 0, ink],
    })
  }
  for (const m of paint.images) {
    const [x, y, w, h] = four(m.at.map((n) => round(n)))
    seen.set(m.image, [x, y, w, h])
    const clip = m.flags & 32 ? clipAt(m.flags >>> 16) : plain(m.clip)
    const name = names[`${m.image} ${Math.round(w)}x${Math.round(h)}`] ?? names[m.image] ?? m.image
    list.push({
      rank: rankOf((m.flags & 4) > 0, bandOf(m.flags), 2),
      box: { x, y, w, h },
      clip,
      op: [
        "i",
        x,
        y,
        w,
        h,
        name,
        m.uv.map((n) => round(n, 1e4)),
        // The glow's own file is already as see-through as it has to be.
        String(name).startsWith("glow") ? 1 : round(sure(m.tint[3])),
      ],
    })
  }
  // The spinner is a square of short lines that change all the time. The player moves it by itself.
  let spinner = { x: -99, y: -99 }
  for (const s of paint.strokes) {
    const ink = color(s.ink)
    const [x0, y0] = two(s.ctrl)
    if (
      ink &&
      (sure(s.meta[3]) & 3) === 0 &&
      s.end[2] === 0.75 &&
      Math.abs(sure(s.end[0]) - x0 - 1) < 0.01 &&
      Math.abs(sure(s.end[1]) - y0) < 0.01
    ) {
      if (x0 - spinner.x >= 0 && x0 - spinner.x < 16 && y0 - spinner.y >= 0 && y0 - spinner.y < 16) continue
      spinner = { x: round(x0 - 4.25), y: round(y0 - 0.75) }
      list.push({
        rank: rankOf((sure(s.meta[2]) & 4) > 0, bandOf(sure(s.meta[2])), 3),
        box: { ...spinner, w: 16, h: 16 },
        clip: clipAt(sure(s.meta[0])),
        op: ["b", spinner.x, spinner.y, faded(s.ink).slice(0, 7)],
      })
      continue
    }
    const from = sure(s.arc[0])
    const to = Math.min(1, sure(s.arc[1]))
    if (!ink || to - from < 0.001) continue
    const { path, box } = outline(s, from, to)
    list.push({
      rank: rankOf((sure(s.meta[2]) & 4) > 0, bandOf(sure(s.meta[2])), 3),
      box,
      clip: clipAt(sure(s.meta[0])),
      op: ["p", 0, 0, path, ink, round(sure(s.end[2]) * 2), sure(s.meta[2]) & 1, null],
    })
  }
  for (const t of paint.texts) {
    const ink = textColor(t.ink)
    if (!ink || !t.text.trim()) continue
    const [x, y, w, h] = four(t.at.map((n) => round(n)))
    const indexed = (t.align & 72) === 72
    const style = indexed ? sure(t.slot[1]) >>> 0 : 0
    const pitch = ((style >>> 19) & 0xfff) / 16
    const wraps = (t.align & 4) === 0 && h > t.size * 2.2
    list.push({
      rank: rankOf((t.align & 128) > 0, indexed ? style & 255 : 0, 5),
      box: { x, y, w, h },
      clip: t.align & 64 ? clipAt(sure(t.slot[0]) >>> 0) : plain(t.clip),
      op: [
        "t",
        x,
        y,
        w,
        h,
        words(t.text),
        t.face,
        round(t.size),
        ink,
        t.align & 3,
        t.align & 4 ? -1 : style >>> 31 ? pitch : 0,
        wraps ? pitch || round(t.size * 1.21) : 0,
      ],
    })
  }
  return list
    .map((item, i) => ({ item, i }))
    .toSorted((a, b) => a.item.rank - b.item.rank || a.i - b.i)
    .map(({ item }) => item)
}
const faded = (ink: number[]) =>
  `${sure(color([sure(ink[0]) / (ink[3] || 1), sure(ink[1]) / (ink[3] || 1), sure(ink[2]) / (ink[3] || 1), 1])).slice(0, 7)}00`
const seen = new Map<number, number[]>()
/** What the pictures are called on the website, by the number that the app gave them in this run. */
const isNames = (value: unknown): value is Record<string, string> => has(value)
const named: unknown = existsSync(`${images}/names.json`) ? await Bun.file(`${images}/names.json`).json() : {}
if (!isNames(named)) throw new Error("names.json is not a list of names")
const names = named

/** A stroke as an SVG path, and the box around it. */
function outline(s: Stroke, from: number, to: number) {
  const [x0, y0, cx, cy] = four(s.ctrl)
  const [x1, y1, half] = three(s.end)
  const at = (n: number) => round(n)
  const kind = sure(s.meta[3]) & 3
  let path: string
  let points: number[][]
  if (kind === 2) {
    const a0 = cx + (cy - cx) * from
    const a1 = cx + (cy - cx) * to
    const dot = (a: number) => [x0 + Math.cos(a) * x1, y0 + Math.sin(a) * x1]
    const steps = Math.max(1, Math.ceil(Math.abs(a1 - a0) / 3))
    points = Array.from({ length: 9 }, (_, i) => dot(a0 + ((a1 - a0) * i) / 8))
    path = `M${dot(a0).map(at).join(" ")}`
    for (let i = 1; i <= steps; i++) {
      path += `A${at(x1)} ${at(x1)} 0 0 ${a1 > a0 ? 1 : 0} ${dot(a0 + ((a1 - a0) * i) / steps)
        .map(at)
        .join(" ")}`
    }
  } else if (kind === 1) {
    points = [
      [x0, y0],
      [cx, cy],
      [x1, y1],
    ]
    path = `M${at(x0)} ${at(y0)}Q${at(cx)} ${at(cy)} ${at(x1)} ${at(y1)}`
  } else {
    const dot = (t: number) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]
    points = [dot(from), dot(to)]
    path = `M${sure(points[0]).map(at).join(" ")}L${sure(points[1]).map(at).join(" ")}`
  }
  const xs = points.map((p) => sure(p[0]))
  const ys = points.map((p) => sure(p[1]))
  const x = Math.min(...xs) - half
  const y = Math.min(...ys) - half
  return { path, box: { x, y, w: Math.max(...xs) + half - x, h: Math.max(...ys) + half - y } }
}

/** Moves a path by `dx`, `dy`. Every second number of a path is a height, but an arc also has its radii and flags. */
function shifted(path: string, dx: number, dy: number) {
  return path.replace(/([MLQA])([^MLQAZ]*)/g, (_, letter: string, rest: string) => {
    const n = rest.trim().split(/\s+/).map(Number)
    if (letter === "A") return `A${[...n.slice(0, 5), round(sure(n[5]) + dx), round(sure(n[6]) + dy)].join(" ")}`
    return letter + n.map((v, i) => round(v + (i % 2 ? dy : dx))).join(" ")
  })
}

/** What is on the screen now, with what scrolls apart from what stays. */
async function shoot(): Promise<Shot> {
  const answer = await ask("paint")
  const paint: unknown = typeof answer === "string" ? JSON.parse(answer) : answer
  if (!isPaint(paint)) throw new Error("The inspector gave no paint")
  const nodes = await nodesNow()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const homes = new Map<string, string>()
  const areaOf = (n: Node): string => {
    const known = homes.get(n.id)
    if (known !== undefined) return known
    const up = byId.get(n.parent)
    const home = !up ? "" : up.kind === "Scroll area" ? up.id : areaOf(up)
    homes.set(n.id, home)
    return home
  }
  for (const n of nodes) areaOf(n)
  const areas = new Map<string, Area>()
  for (const n of nodes) {
    if (n.kind !== "Scroll area") continue
    const kids = nodes.filter((k) => k.parent === n.id && k.rect.h > 0)
    if (!kids.length || homes.get(n.id)) continue
    const top = Math.min(...kids.map((k) => k.rect.y))
    const column = kids.findLast((k) => k.kind !== "Box") ?? sure(kids.at(-1))
    areas.set(n.id, {
      rect: n.rect,
      clip: null,
      top: round(n.rect.y - top),
      height: round(Math.max(...kids.map((k) => k.rect.y + k.rect.h)) - top),
      tail: round(column.rect.y + column.rect.h - top),
    })
  }
  const boxes = nodes.filter((n) => n.rect.w > 0 && n.rect.h > 0 && n.kind !== "Scroll area")
  const fields = nodes.filter((n) => n.kind === "Field")
  const groups = new Map<string, Group>([["", { ops: [], keys: [] }]])
  const firsts = new Set<string>()
  let last: { item: Drawn; home: string; op: Op } | null = null
  for (const item of drawn(paint)) {
    // It belongs to what the smallest part around it belongs to.
    let best: Node | null = null
    for (const n of boxes) {
      if (inside(item.box, n.rect) && (!best || n.rect.w * n.rect.h <= best.rect.w * best.rect.h)) best = n
    }
    // The caret blinks, and the page's own field has one.
    if (item.op[0] === "q" && item.box.w <= 2 && item.box.h > 12 && fields.some((f) => inside(item.box, f.rect, 4)))
      continue
    let home = best ? (homes.get(best.id) ?? "") : ""
    let root = home
    while (root && homes.get(root)) root = sure(homes.get(root))
    home = areas.has(root) ? root : ""
    const area = areas.get(home)
    if (area) {
      const c = item.clip
      if (!c || sure(c[0]) > area.rect.x + area.rect.w || sure(c[0]) + sure(c[2]) < area.rect.x) home = ""
      else if (!area.clip && Math.abs(sure(c[2]) - area.rect.w) < 3 && Math.abs(sure(c[3]) - area.rect.h) < 3)
        area.clip = c
    }
    const moved = home && area ? [-area.rect.x, area.top - area.rect.y] : [0, 0]
    const op = [...item.op] as Op
    if (op[0] === "p") {
      if (op[7] !== null) {
        op[1] = round(num(op[1]) + sure(moved[0]))
        op[2] = round(num(op[2]) + sure(moved[1]))
      } else {
        op[1] = Math.floor(item.box.x)
        op[2] = Math.floor(item.box.y)
      }
    } else {
      op[1] = round(num(op[1]) + sure(moved[0]))
      op[2] = round(num(op[2]) + sure(moved[1]))
    }
    // A clip that is only the area's own comes from the area.
    const own = home && area?.clip && item.clip && near(item.clip, area.clip)
    const clip = own || !item.clip ? null : item.clip.map((n, i) => round(i < 2 ? n + sure(moved[i]) : n))
    op.push(clip)
    if (op[0] === "p" && op[7] === null) {
      // Lines that touch are one icon: they are drawn in one go.
      if (
        last &&
        last.op[0] === "p" &&
        last.op[7] === null &&
        last.home === home &&
        last.item.rank === item.rank &&
        last.op[4] === op[4] &&
        last.op[5] === op[5] &&
        last.op[6] === op[6] &&
        JSON.stringify(last.op[8]) === JSON.stringify(clip) &&
        Math.abs(last.item.box.x - item.box.x) < 26 &&
        Math.abs(last.item.box.y - item.box.y) < 26
      ) {
        last.op[3] += shifted(str(op[3]), -num(last.op[1]) + 0, -num(last.op[2]) + 0)
        continue
      }
      op[3] = shifted(str(op[3]), -num(op[1]), -num(op[2]))
    }
    if (home && !firsts.has(home)) {
      firsts.add(home)
      sure(groups.get("")).ops.push(["s", home])
      groups.set(home, { ops: [], keys: [] })
    }
    sure(groups.get(home)).ops.push(op)
    last = { item, home, op }
  }
  // Icons at the edge of a list are only half there. They come whole from another shot of it.
  for (const [home, group] of groups) {
    const area = areas.get(home)
    if (!area) continue
    const most = area.height - area.rect.h
    group.ops = group.ops.filter((op) => {
      if (op[0] !== "p" || op[7] !== null) return true
      const y = num(op[2]) - area.rect.y
      return !(area.top > 1 && y < 18) && !(area.top < most - 1 && y > area.rect.h - 22)
    })
  }
  // Icons were placed where they stand on the screen, because their lines had to be joined first.
  for (const [home, group] of groups) {
    const area = areas.get(home)
    for (const op of group.ops) {
      if (area && op[0] === "p" && op[7] === null) {
        op[1] = round(num(op[1]) - area.rect.x)
        op[2] = round(num(op[2]) + area.top - area.rect.y)
      }
    }
    group.keys = group.ops.map(keyOf)
  }
  return { groups, nodes, areas, homes }
}
const near = (a: number[], b: number[]) => a.length === b.length && a.every((n, i) => Math.abs(n - sure(b[i])) < 1.1)
/** Two ops are the same thing when they only differ in how much of them is cut off. */
const keyOf = (op: Op) => JSON.stringify(op.slice(0, -1))

/** What has to go and what has to come to get from one list to the other. */
function difference(before: Group, after: Group): { gone: string[]; come: { behind: string | null; op: Op }[] } | null {
  const a = before.keys
  const b = after.keys
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let foot = 0
  while (foot < a.length - head && foot < b.length - head && a[a.length - 1 - foot] === b[b.length - 1 - foot]) foot++
  const n = a.length - head - foot
  const m = b.length - head - foot
  if (!n && !m) return null
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      sure(table[i])[j] =
        a[head + i] === b[head + j]
          ? sure(sure(table[i + 1])[j + 1]) + 1
          : Math.max(sure(sure(table[i + 1])[j]), sure(sure(table[i])[j + 1]))
    }
  }
  const gone: string[] = []
  const come: { behind: string | null; op: Op }[] = []
  let behind = head ? sure(a[head - 1]) : null
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      behind = sure(a[head + i])
      i++
      j++
    } else if (j < m && (i >= n || sure(sure(table[i])[j + 1]) >= sure(sure(table[i + 1])[j]))) {
      come.push({ behind, op: sure(after.ops[head + j]) })
      j++
    } else {
      gone.push(sure(a[head + i]))
      i++
    }
  }
  return { gone, come }
}

/** What came, and what was there already but has to be drawn again because a new button surface covers it. */
function added(before: Group, after: Group): Op[] {
  const fresh = new Set(difference(before, after)?.come.map(({ op }) => op))
  const covers: number[][] = []
  return after.ops.filter((op) => {
    if (op[0] === "s") return fresh.has(op)
    const [x, y] = [num(op[1]), num(op[2])]
    // The running app draws on, and its picture is then a new one in the same place.
    if (op[0] === "i" && before.ops.some((was) => was[0] === "i" && was[1] === op[1] && was[2] === op[2])) return false
    if (fresh.has(op)) {
      if (op[0] === "q" && num(op[4]) < 40) covers.push([x, y, num(op[3]), num(op[4])])
      return true
    }
    return covers.some((c) => {
      const [left, top, w, h] = four(c)
      return x >= left && x <= left + w && y >= top && y <= top + h
    })
  })
}

const settle = (ms = SETTLE_MS) => Bun.sleep(ms)
async function find(label: string): Promise<Node> {
  const [, text, nth] = sure(label.match(/^(.*?)(?: \((\d+)\))?$/))
  for (let i = 0; i < 50; i++) {
    const usable = (await nodesNow()).filter((n) => n.does.includes("click") && n.rect.w > 0)
    const same = usable.filter((n) => n.text === text)
    const found = (same.length ? same : usable.filter((n) => n.text.startsWith(sure(text))))[nth ? Number(nth) - 1 : 0]
    if (found) return found
    await Bun.sleep(120)
  }
  throw new Error(`Nothing to press is called ${label}`)
}
async function press(x: number, y: number) {
  await input({ kind: "move", x, y })
  await Bun.sleep(50)
  await input({ kind: "down", x, y })
  await Bun.sleep(40)
  await input({ kind: "up", x, y })
}
async function run(steps: readonly string[]) {
  for (const step of steps) {
    const [, verb, rest = ""] = sure(step.match(/^(\S+)\s*(.*)$/))
    if (verb === "click" || verb === "row") {
      const { rect } = await find(rest)
      await press(rect.x + (verb === "row" ? rect.w / 2 : Math.min(rect.w / 2, 60)), rect.y + rect.h / 2)
      await settle(400)
    } else if (verb === "if") {
      if ((await nodesNow()).some((n) => n.text === rest && n.does.includes("click"))) await run([`click ${rest}`])
    } else if (verb === "key") {
      await input({ kind: "key", key: rest })
      await settle(400)
    } else if (verb === "sidebar") {
      await input({ kind: "wheel", x: 120, y: 400, dy: Number(rest) })
      await settle(400)
    } else if (verb === "wait") await Bun.sleep(Number(rest) * 1000)
    else throw new Error(`Unknown step: ${step}`)
  }
}
/** Away from everything that changes under the pointer. */
const park = async () => {
  await input({ kind: "move", x: 700, y: 1 })
  await settle(700)
}

/** What a part did under the pointer the last time. Most parts are on many screens. */
const before = new Map<string, { id: string; gone: string[]; come: { behind: string | null; op: Op }[] }[]>()

type Hot = { l: string; r: number[]; g: number; to?: string; over?: Patch; field?: 1 }

/** A screen: what stays, what scrolls, what can be pressed, and what changes under the pointer. */
async function record(screen: Screen, base?: Shot) {
  await park()
  const first = await shoot()
  const merged = new Map([...first.groups].map(([id, g]) => [id, { ops: [...g.ops], keys: [...g.keys] }]))
  const ids = [...first.areas.keys()].filter((id) => merged.has(id))
  const hots: { node: Node; home: string; hot: Hot }[] = []
  const known = new Set<string>()
  const old = new Set(
    base?.nodes.filter((n) => n.does.includes("click")).map((n) => `${n.text}|${Object.values(n.rect)}`),
  )

  const merge = (from: Shot) => {
    for (const [id, group] of from.groups) {
      const into = merged.get(id)
      if (!into || id === "") continue
      let at = -1
      const have = new Map(into.keys.map((k, i) => [k, i]))
      for (const [i, key] of group.keys.entries()) {
        const index = have.get(key)
        if (index !== undefined) {
          at = Math.max(at, index)
          // Keep the one that is cut off the least.
          const was = listOrNull(sure(into.ops[index]).at(-1))
          const now = listOrNull(sure(group.ops[i]).at(-1))
          if (was && (!now || sure(now[2]) * sure(now[3]) > sure(was[2]) * sure(was[3])))
            into.ops[index] = sure(group.ops[i])
          continue
        }
        at++
        into.ops.splice(at, 0, sure(group.ops[i]))
        into.keys.splice(at, 0, key)
        for (const [k, v] of have) if (v >= at) have.set(k, v + 1)
        have.set(key, at)
      }
    }
  }
  const look = async (now: Shot, show?: () => Promise<void>) => {
    let shown = !show
    for (const node of now.nodes) {
      if (!node.does.includes("click") || node.rect.w <= 0 || node.text === "Resize sidebar") continue
      let home = now.homes.get(node.id) ?? ""
      while (home && now.homes.get(home)) home = sure(now.homes.get(home))
      if (!merged.has(home)) home = ""
      const area = now.areas.get(home)
      const view = home && area ? area.rect : { x: 0, y: 0, w: WIDTH, h: HEIGHT }
      const center = { x: node.rect.x + node.rect.w / 2, y: node.rect.y + node.rect.h / 2 }
      if (center.y < view.y + 4 || center.y > view.y + view.h - 4) continue
      const r = [
        round(node.rect.x - (home ? view.x : 0)),
        round(node.rect.y - (home ? view.y - sure(area).top : 0)),
        round(node.rect.w),
        round(node.rect.h),
      ]
      const name = `${home}|${node.text}|${r}`
      if (known.has(name) || old.has(`${node.text}|${Object.values(node.rect)}`)) continue
      known.add(name)
      const hot: Hot = { l: words(node.text), r, g: home ? ids.indexOf(home) : -1 }
      if (node.kind === "Field") hot.field = 1
      hots.push({ node, home, hot })
      if (node.kind === "Field" || screen.quick) continue
      const fits = (changes: { id: string; gone: string[]; come: { behind: string | null }[] }[]) =>
        changes.every(({ id, gone, come }) => {
          const have = merged.get(id)?.keys
          return have && gone.every((k) => have.includes(k)) && come.every((c) => !c.behind || have.includes(c.behind))
        })
      let changes = before.get(name)
      if (!changes || !fits(changes)) {
        if (!shown) await show?.()
        shown = true
        await input({ kind: "move", x: node.rect.x + Math.min(node.rect.w / 2, 24), y: center.y })
        await settle()
        const over = await shoot()
        changes = []
        for (const [id, group] of now.groups) {
          const other = over.groups.get(id)
          const change = other && difference(group, other)
          if (change) changes.push({ id, ...change })
        }
        before.set(name, changes)
      }
      const patch: Patch = {}
      for (const { id, ...change } of changes) {
        const list = sure(merged.get(id))
        const gone = change.gone.map((k) => list.keys.indexOf(k)).filter((i) => i >= 0)
        const come = change.come.map(({ behind, op }): [number, Op] => [behind ? list.keys.indexOf(behind) + 1 : 0, op])
        // A change all over the screen isn't about the pointer, except what is right under it.
        const all = gone.length + come.length < 40
        if (!all && id !== home) continue
        const [x, y, w, h] = four(r)
        const isUnder = (op: Op) => all || holds({ x, y, w, h }, op, 2)
        patch[id ? ids.indexOf(id) : "c"] = [
          gone.filter((i) => isUnder(sure(list.ops[i]))),
          come.filter(([, op]) => isUnder(op)),
        ]
      }
      if (Object.keys(patch).length) hot.over = patch
    }
  }

  // What doesn't fit is scrolled to, piece by piece.
  const stops: { id: string; top: number }[] = []
  for (const id of ids) {
    const area = sure(first.areas.get(id))
    const most = area.height - area.rect.h
    if (most < 2 || base?.areas.has(id)) continue
    for (let top = 0; top === 0 || top < most - 40; top += area.rect.h * 0.6) stops.push({ id, top })
    stops.push({ id, top: most })
  }
  const shots: Shot[] = []
  const go = async (id: string, top: number) => {
    const area = sure(first.areas.get(id))
    // At the edge, because a list can have another one inside it.
    const x = area.rect.x + 2
    const y = area.rect.y + area.rect.h / 2
    await input({ kind: "move", x, y })
    for (let i = 0; i < 8; i++) {
      const kids = (await nodesNow()).filter((n) => n.parent === id && n.rect.h > 0)
      const now = area.rect.y - Math.min(...kids.map((k) => k.rect.y))
      if (Math.abs(now - top) < 1) break
      await input({ kind: "wheel", x, y, dy: top - now })
      await settle(250)
    }
    await input({ kind: "move", x: 700, y: 1 })
    await settle(900)
  }
  for (const { id, top } of stops) {
    await go(id, top)
    const shot = await shoot()
    shots.push(shot)
    merge(shot)
  }
  // Under the pointer, once every list is whole.
  if (!stops.length) await look(first)
  for (const [i, { id, top }] of stops.entries()) {
    await look(sure(shots[i]), () => go(id, top))
  }
  for (const id of ids) await (stops.some((s) => s.id === id) ? go(id, sure(first.areas.get(id)).top) : undefined)

  if (base) {
    // A dialog or menu only keeps what it adds, so the places in the list are others.
    for (const [id, group] of merged) {
      const was = base.groups.get(id)
      if (!was) continue
      const kept = new Set(added(was, group))
      const where = id ? ids.indexOf(id) : "c"
      const at = (i: number) => group.ops.slice(0, i).reduce((n, op) => n + Number(kept.has(op)), 0)
      for (const { hot } of hots) {
        const patch = hot.over?.[where]
        if (!hot.over || !patch) continue
        const gone = patch[0].flatMap((i) => (kept.has(sure(group.ops[i])) ? [at(i)] : []))
        hot.over[where] = [gone, patch[1].map(([i, op]): [number, Op] => [at(i), op])]
      }
    }
  }
  const typed = screen.writes ? await write(first) : null
  const chrome = sure(merged.get(""))
  let ops = chrome.ops.map((op): Op => (op[0] === "s" ? ["s", ids.indexOf(str(op[1]))] : op))
  if (base) {
    // Only what the dialog or menu adds to the screen behind it.
    ops = added(sure(base.groups.get("")), chrome).map((op): Op =>
      op[0] === "s" ? ["s", ids.indexOf(str(op[1]))] : op,
    )
    for (const id of ids) {
      const was = base.groups.get(id)
      if (was) sure(merged.get(id)).ops = added(was, sure(merged.get(id)))
    }
  }
  const counts = new Map<string, number>()
  const data = {
    ...typed,
    ops,
    areas: ids.map((id) => {
      const area = sure(first.areas.get(id))
      const { rect } = area
      return {
        r: [rect.x, rect.y, rect.w, rect.h].map((n) => round(n)),
        clip: area.clip ?? [rect.x, rect.y, rect.w, rect.h].map((n) => round(n)),
        top: area.top,
        height: area.height,
        tail: area.tail,
        ops: sure(merged.get(id)).ops,
      }
    }),
    hots: hots.map(({ hot, home }) => {
      const nth = (counts.get(hot.l) ?? 0) + 1
      counts.set(hot.l, nth)
      // The sidebar leads to the same places on every screen.
      const inSidebar = home && first.areas.get(home)?.rect.x === 0
      const to = inSidebar ? undefined : (screen.on?.[`${hot.l} (${nth})`] ?? screen.on?.[hot.l])
      return to ? { ...hot, to } : hot
    }),
  }
  mendAll(data)
  return { shot: first, data }
}

/** What a letter in the message field changes around it. */
async function write(now: Shot) {
  const sendNow = now.nodes.findLast((n) => n.text === "Send")
  const field = now.nodes.findLast((n) => n.kind === "Field")
  if (!sendNow || !field) return null
  await press(field.rect.x + 40, field.rect.y + field.rect.h / 2)
  await input({ kind: "text", text: "x" })
  await park()
  const change = difference(sure(now.groups.get("")), sure((await shoot()).groups.get("")))
  await input({ kind: "key", key: "backspace" })
  await settle()
  const { x, y, w, h } = sendNow.rect
  const keys = sure(now.groups.get("")).keys
  return {
    send: [x, y, w, h],
    typed: [
      (change?.gone ?? [])
        .map((k) => keys.indexOf(k))
        .filter((i) => sure(sure(now.groups.get("")).ops[i])[5] !== field.text),
      (change?.come ?? [])
        .filter(({ op }) => op[5] !== "x")
        .map(({ behind, op }): [number, Op] => [behind ? keys.indexOf(behind) + 1 : 0, op]),
    ],
  }
}

await ask("window.set", { w: WIDTH, h: HEIGHT })
await settle(600)
for (const theme of args.theme ? [args.theme] : ["Light", "Dark"]) {
  await run(["click Settings", "wait 0.6", "click Appearance", `click ${theme}`, "wait 1"])
  surface = theme === "Light" ? [0.947, 0.956, 0.965] : [0.0075, 0.0075, 0.0083]
  const folder = `${out}/${theme.toLowerCase()}`
  mkdirSync(folder, { recursive: true })
  const save = async (id: string, data: object) => {
    const text = JSON.stringify(data)
    await Bun.write(`${folder}/${id}.json`, text)
    console.log(theme, id, `${Math.round(text.length / 1024)} KB`)
  }
  for (const screen of screens) {
    if (only && !only.includes(screen.id)) continue
    await run(screen.steps)
    const { data } = await record(screen)
    await save(screen.id, data)
    await ask("snap", { path: `${images}/real-${theme.toLowerCase()}-${screen.id}.png` })
    if (screen.after) await run(screen.after)
  }
  for (const screen of overlays) {
    if (only && !only.includes(screen.id)) continue
    await run(screen.before)
    await park()
    const base = await shoot()
    await run(screen.steps)
    const { data } = await record(screen, base)
    await save(screen.id, data)
    await ask("snap", { path: `${images}/real-${theme.toLowerCase()}-${screen.id}.png` })
    await run(["key escape"])
  }
}
const missing = [...seen].filter(
  ([id, at]) => !names[id] && !names[`${id} ${Math.round(sure(at[2]))}x${Math.round(sure(at[3]))}`],
)
if (missing.length) console.log("No name for", missing.map(([id, at]) => `${id} at ${at.join(" ")}`).join(", "))
process.exit(0)
