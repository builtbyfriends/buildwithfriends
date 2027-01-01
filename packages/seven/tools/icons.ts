import { readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"

// Generates base/icon.blood and base/icon_paths_*.blood from icons.json.
// Run it in this folder: bun icons.ts
function parseIcons(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null) throw new Error("icons.json must be an object")
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new Error(`icons.json entry "${key}" must be a string`)
    out[key] = value
  }
  return out
}

const ICONS = parseIcons(await Bun.file(`${import.meta.dir}/icons.json`).json())

const LENGTHS: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7, Z: 0 }
const TURN = 2 * Math.PI

const num = (values: readonly number[], index: number): number => {
  const value = values[index]
  if (value === undefined) throw new Error(`Missing numeric value at index ${index}`)
  return value
}

const lastPair = (values: readonly number[]): [number, number] => [
  num(values, values.length - 2),
  num(values, values.length - 1),
]

const str = (value: string | undefined, label: string): string => {
  if (value === undefined) throw new Error(`Missing ${label}`)
  return value
}

const figure = (value: number) => {
  const text = String(Math.round(value * 1000) / 1000)
  return text.includes(".") ? text : `${text}.0`
}
const call = (name: string, values: number[]) => `p.${name}(mut c, ${values.map(figure).join(", ")})`

/** One line of Blood for each part of a path. Curves and arcs stay what they are. */
function strokes(path: string): string[] {
  const tokens = path.match(/[a-z]|-?(?:\d+\.?\d*|\.\d+)/gi) ?? []
  const out: string[] = []
  let [x, y, firstX, firstY, controlX, controlY, at, command] = [0, 0, 0, 0, 0, 0, 0, ""]
  const line = (toX: number, toY: number) => {
    if (Math.hypot(toX - x, toY - y) > 0.001) out.push(call("line", [x, y, toX, toY]))
    ;[x, y] = [toX, toY]
  }
  while (at < tokens.length) {
    const token = str(tokens[at], "path token")
    if (/[a-z]/i.test(token)) {
      command = token
      at++
    }
    const kind = command.toUpperCase()
    const length = LENGTHS[kind]
    if (length === undefined) throw new Error(`Unknown SVG path command: ${kind}`)
    const values = tokens.slice(at, (at += length)).map(Number)
    const [dx, dy] = command === kind ? [0, 0] : [x, y]
    const points = values.map((value, index) => value + (index % 2 ? dy : dx))
    let bend: [number, number] | undefined
    if (kind === "M") {
      const px = num(points, 0)
      const py = num(points, 1)
      ;[x, y, firstX, firstY] = [px, py, px, py]
      command = command === "M" ? "L" : "l"
    } else if (kind === "L") line(num(points, 0), num(points, 1))
    else if (kind === "H") line(num(values, 0) + dx, y)
    else if (kind === "V") line(x, num(values, 0) + dy)
    else if (kind === "Z") line(firstX, firstY)
    else if (kind === "Q") {
      out.push(call("quad", [x, y, ...points]))
      ;[x, y] = lastPair(points)
    } else if (kind === "A") {
      const [toX, toY] = [num(values, 5) + dx, num(values, 6) + dy]
      const [halfX, halfY] = [(toX - x) / 2, (toY - y) / 2]
      const half = Math.hypot(halfX, halfY)
      const radius = Math.max(num(values, 0), half)
      const toCenter = (Math.sqrt(radius ** 2 - half ** 2) / half) * (values[3] === values[4] ? -1 : 1)
      const [cx, cy] = [x + halfX - halfY * toCenter, y + halfY + halfX * toCenter]
      const begin = Math.atan2(y - cy, x - cx)
      let turn = Math.atan2(toY - cy, toX - cx) - begin
      if (values[4] === 1 && turn < 0) turn += TURN
      if (values[4] === 0 && turn > 0) turn -= TURN
      out.push(call("arc", turn > 0 ? [cx, cy, radius, begin, begin + turn] : [cx, cy, radius, begin + turn, begin]))
      ;[x, y] = [toX, toY]
    } else {
      const own = kind === "S" ? [2 * x - controlX, 2 * y - controlY, ...points] : points
      out.push(call("cubic", [x, y, ...own]))
      bend = [num(own, 2), num(own, 3)]
      ;[x, y] = lastPair(own)
    }
    ;[controlX, controlY] = bend ?? [x, y]
  }
  return out
}

function box(x: number, y: number, w: number, h: number, r: number): string[] {
  const [right, bottom] = [x + w, y + h]
  return strokes(
    `M${x + r} ${y}H${right - r}A${r} ${r} 0 0 1 ${right} ${y + r}V${bottom - r}A${r} ${r} 0 0 1 ${right - r} ${bottom}H${x + r}A${r} ${r} 0 0 1 ${x} ${bottom - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}`,
  )
}

function drawing(svg: string): string[] {
  return [...svg.matchAll(/<(path|rect|circle) ([^>]*)\/>/g)].flatMap(([, tag, rest]) => {
    const attrs = str(rest, "SVG attributes")
    const at = Object.fromEntries(
      [...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [
        str(key, "attribute key"),
        str(value, "attribute value"),
      ]),
    )
    const n = (key: string) => Number(at[key])
    const solid = at.fill === "currentColor"
    if (tag === "path") return strokes(str(at.d, "path d attribute"))
    if (tag === "rect")
      return solid
        ? [call("tile", [n("x"), n("y"), n("width"), n("rx")])]
        : box(n("x"), n("y"), n("width"), n("height"), n("rx"))
    if (solid) return [call("dot", [n("cx"), n("cy"), n("r")])]
    if (at["stroke-dasharray"])
      return [call("dashes", [n("cx"), n("cy"), n("r"), ...at["stroke-dasharray"].split(" ").map(Number)])]
    return [call("arc", [n("cx"), n("cy"), n("r"), 0, TURN])]
  })
}

const names = Object.keys(ICONS)
const pascal = (name: string) =>
  name
    .split("-")
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join("")

const MAX_PART_LINES = 650

interface IconChunk {
  index: number
  names: string[]
  arms: string[]
}

const chunks: IconChunk[] = []
let currentNames: string[] = []
let currentArms: string[] = []
let currentLines = 10

for (const name of names) {
  const lines = drawing(str(ICONS[name], `icon "${name}"`))
  const arm = `        .${pascal(name)} => {\n${lines.map((line) => `            ${line}`).join("\n")}\n        }`
  const armLineCount = lines.length + 2
  if (currentArms.length > 0 && currentLines + armLineCount > MAX_PART_LINES) {
    chunks.push({ index: chunks.length + 1, names: currentNames, arms: currentArms })
    currentNames = []
    currentArms = []
    currentLines = 10
  }
  currentNames.push(name)
  currentArms.push(arm)
  currentLines += armLineCount
}
if (currentArms.length > 0) {
  chunks.push({ index: chunks.length + 1, names: currentNames, arms: currentArms })
}

const baseDir = join(import.meta.dir, "..", "base")
for (const file of readdirSync(baseDir)) {
  if (/^icon_paths_\d+\.blood$/.test(file)) {
    unlinkSync(join(baseDir, file))
  }
}

const dispatchArms = chunks.flatMap((chunk) =>
  chunk.names.map((name) => `        .${pascal(name)} => paint_icon_part_${chunk.index}(icon, p, mut c)`),
)

await Bun.write(
  join(baseDir, "icon.blood"),
  `/// The icons, on a grid of 16. Made by tools/icons.ts. Don't edit it by hand.
namespace seven

@derive(Copy, Eq, Show)
pub enum Icon {
${names.map((name) => `    ${pascal(name)}`).join("\n")}
}

/// The icon with a name from tools/icons.json, such as "light-bulb".
pub fn icon_named(name: str) -> Option<Icon> {
    match name {
${names.map((name) => `        "${name}" => .Some(.${pascal(name)})`).join("\n")}
        _ => .None
    }
}

fn paint_icon(icon: Icon, p: Pen, mut c: ui.canvas.Ctx) {
    match icon {
${dispatchArms.join("\n")}
    }
}
`,
)

for (const chunk of chunks) {
  await Bun.write(
    join(baseDir, `icon_paths_${chunk.index}.blood`),
    `/// Icon stroke paths (part ${chunk.index}). Made by tools/icons.ts. Don't edit it by hand.
namespace seven

priv fn paint_icon_part_${chunk.index}(icon: Icon, p: Pen, mut c: ui.canvas.Ctx) {
    match icon {
${chunk.arms.join("\n")}
        _ => {}
    }
}
`,
  )
}
