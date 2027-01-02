export type Op = (string | number | number[] | null)[]
export type Patch = [gone: number[], come: [at: number, op: Op][]]
type Box = { x: number; y: number; w: number; h: number }

const num = (value: unknown) => (typeof value === "number" ? value : 0)
export const holds = (box: Box, op: Op, room = 0) => {
  const [x, y] = [num(op[1]), num(op[2])]
  return x >= box.x - room && x <= box.x + box.w + room && y >= box.y - room && y <= box.y + box.h + room
}
const boxOf = (op: Op): Box => ({ x: num(op[1]), y: num(op[2]), w: num(op[3]), h: num(op[4]) })
const isSurface = (op: Op) => op[0] === "q" || op[0] === "g"

/** The app shows a bar without buttons at some messages in projects. */
const isEmptyBar = (op: Op) => op[0] === "q" && op[3] === 10 && op[4] === 38

/**
 * What changes under the pointer, without what only looked like a change: the lists are compared from two shots, and a
 * shot can cut icons off at the edge of a list, join the lines of an icon differently, or order the same things anew.
 */
export function mend(ops: Op[], spot: Box, [oldGone, oldCome]: Patch): Patch {
  const keys = new Set(ops.flatMap((op, i) => (oldGone.includes(i) ? [] : [JSON.stringify(op.slice(0, -1))])))
  const come = oldCome.filter(
    ([, op]) => op[0] !== "s" && !isEmptyBar(op) && !keys.has(JSON.stringify(op.slice(0, -1))),
  )
  const replaced = (old: Op) =>
    come.some(([, op]) => {
      const room = old[0] === "p" ? 14 : 4
      return op[0] === old[0] && Math.abs(num(op[1]) - num(old[1])) < room && Math.abs(num(op[2]) - num(old[2])) < room
    })
  const gone = oldGone.filter((i) => {
    const op = ops[i]
    if (!op || op[0] === "s") return false
    return replaced(op) || ((op[0] === "t" || isSurface(op)) && holds(spot, op, 2))
  })
  const stays = ops.flatMap((op, i) => (gone.includes(i) ? [] : [{ op, i }]))
  const placed = come.map(([at, op]): [number, Op] => {
    if (!isSurface(op) || num(op[4]) > 60) return [at, op]
    // A surface lies over the surfaces around it and under what it holds.
    const box = boxOf(op)
    const content = stays.find(({ op: o }) => !isSurface(o) && o[0] !== "s" && holds(box, o))
    const around = stays.findLast(({ op: o }) => {
      const b = boxOf(o)
      return (
        isSurface(o) &&
        b.x <= box.x + 1 &&
        b.y <= box.y + 1 &&
        b.x + b.w >= box.x + box.w - 1 &&
        b.y + b.h >= box.y + box.h - 1
      )
    })
    return [Math.max(around ? around.i + 1 : 0, Math.min(at, content ? content.i : at)), op]
  })
  const surfaces = placed.filter(([, op]) => isSurface(op))
  const all = placed.map(([at, op]): [number, Op] => {
    if (isSurface(op)) return [at, op]
    return [Math.max(at, ...surfaces.filter(([, s]) => holds(boxOf(s), op)).map(([a]) => a)), op]
  })
  return [gone, all.toSorted((a, b) => a[0] - b[0] || Number(isSurface(b[1])) - Number(isSurface(a[1])))]
}

type Area = { r: number[]; top: number; ops: Op[] }
type Recorded = { ops: Op[]; areas: Area[]; hots: { r: number[]; g: number; over?: Record<string, Patch> }[] }
/** Every change under the pointer in a recorded screen. */
export function mendAll(data: Recorded) {
  for (const hot of data.hots) {
    if (!hot.over) continue
    const offset = (g: number) => {
      const area = data.areas[g]
      return area ? [num(area.r[0]), num(area.r[1]) - area.top] : [0, 0]
    }
    const [x = 0, y = 0] = offset(hot.g)
    for (const [where, patch] of Object.entries(hot.over)) {
      const g = where === "c" ? -1 : Number(where)
      const ops = where === "c" ? data.ops : data.areas[g]?.ops
      if (!ops) continue
      const [dx = 0, dy = 0] = offset(g)
      const spot = { x: num(hot.r[0]) + x - dx, y: num(hot.r[1]) + y - dy, w: num(hot.r[2]), h: num(hot.r[3]) }
      const next = mend(ops, spot, patch)
      if (next[0].length || next[1].length) hot.over[where] = next
      else delete hot.over[where]
    }
    if (!Object.keys(hot.over).length) delete hot.over
  }
}
