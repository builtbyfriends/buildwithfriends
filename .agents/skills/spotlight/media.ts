#!/usr/bin/env bun
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

const USAGE = `Cuts a film of the app into the media of a spotlight step: <name>.film for the app, and a loop and a still to look at.

  bun .agents/skills/spotlight/media.ts <film.mp4> <name> --from 13 --for 7 --crop 1290,308,1040 [--side | --large]

  --from, --for   seconds; a loop is 2 to 10 seconds long
  --crop x,y,w    left, top and width in pixels of the film; the height follows from the shape
  --large         for the changelog (1280x800)
  --side          words to the side (800x640) instead of below (720x450)
  --still         second of the loop to keep as the still, the middle when left out
  --out           folder, tmp/spotlight when left out
  --app           also puts the .film in packages/desktop/assets/spotlight; the name ends in -dark or -light`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: "string" },
    for: { type: "string" },
    crop: { type: "string" },
    side: { type: "boolean", default: false },
    large: { type: "boolean", default: false },
    still: { type: "string" },
    out: { type: "string", default: "tmp/spotlight" },
    app: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
})
const stop = (why: string): never => {
  console.error(why)
  process.exit(1)
}
const [film, name] = positionals
if (values.help) {
  console.log(USAGE)
  process.exit(0)
}
if (!film || !name || !values.from || !values.for || !values.crop) stop(USAGE)

const run = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" })
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) stop(`${command[0]} failed: ${error.trim()}`)
  return out.trim()
}

if (values.app && !/-(dark|light)$/u.test(String(name))) stop(`The name ends in -dark or -light, not ${name}`)

const from = Number(values.from)
const length = Number(values.for)
const still = values.still === undefined ? length / 2 : Number(values.still)
const crop = String(values.crop).split(",").map(Number)
const [x = NaN, y = NaN, w = NaN] = crop
if (crop.length !== 3 || ![from, length, still, ...crop].every((n) => Number.isFinite(n) && n >= 0)) stop(USAGE)
if (length < 2 || length > 10) stop(`A loop is 2 to 10 seconds long, not ${length}`)
if (still >= length) stop(`--still ${still} is after the end of the loop`)

const [width, height] = values.large ? [1280, 800] : values.side ? [800, 640] : [720, 450]
const h = Math.round((w * height) / width)
const source = resolve(String(film))
const [filmWidth = 0, filmHeight = 0, filmLength = 0] = (
  await run([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height:format=duration",
    "-of",
    "csv=p=0",
    source,
  ])
)
  .split(/[,\n]/u)
  .map(Number)
if (x + w > filmWidth || y + h > filmHeight) {
  stop(`The crop ${w}x${h} at ${x},${y} goes past the film, which is ${filmWidth}x${filmHeight}`)
}
if (from + length > filmLength) stop(`The film ends at ${filmLength}s`)
if (w < width)
  console.warn(`Blurry: ${w} pixels are stretched to ${width}. Take a wider crop or a film at double size.`)

const folder = resolve(String(values.out))
await mkdir(folder, { recursive: true })
const cut = `crop=${w}:${h}:${x}:${y},scale=${width}:${height}:flags=lanczos`
const loop = join(folder, `${name}.mp4`)
const picture = join(folder, `${name}.png`)
await Promise.all([
  run([
    "ffmpeg",
    "-v",
    "error",
    "-y",
    "-ss",
    `${from}`,
    "-t",
    `${length}`,
    "-i",
    source,
    "-an",
    "-vf",
    `${cut},fps=30`,
    "-c:v",
    "libx264",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    loop,
  ]),
  run(["ffmpeg", "-v", "error", "-y", "-ss", `${from + still}`, "-i", source, "-frames:v", "1", "-vf", cut, picture]),
])

// The app has no video player. Its film is a file of JPEGs, and one that looks like the one before only makes that stay longer.
const FPS = 30
const pictures = await mkdtemp(join(tmpdir(), "spotlight-"))
await run([
  "ffmpeg",
  "-v",
  "error",
  "-ss",
  `${from}`,
  "-t",
  `${length}`,
  "-i",
  source,
  "-an",
  "-vf",
  `${cut},fps=${FPS},settb=1/${FPS},mpdecimate=max=${FPS}:hi=320:lo=160:frac=0.0001`,
  "-fps_mode",
  "passthrough",
  "-enc_time_base",
  `1/${FPS}`,
  "-frame_pts",
  "1",
  "-q:v",
  "7",
  join(pictures, "%05d.jpg"),
])
const names = (await readdir(pictures)).toSorted()
const starts = names.map((file) => Number.parseInt(file, 10))
const jpegs = await Promise.all(names.map((file) => Bun.file(join(pictures, file)).bytes()))
await rm(pictures, { recursive: true })
const head = new DataView(new ArrayBuffer(12 + jpegs.length * 8))
new Uint8Array(head.buffer).set(new TextEncoder().encode("BWFFILM1"))
head.setUint32(8, jpegs.length, true)
jpegs.forEach((jpeg, i) => {
  const end = starts[i + 1] ?? Math.round(length * FPS)
  head.setUint32(12 + i * 8, Math.round(((end - (starts[i] ?? 0)) * 1000) / FPS), true)
  head.setUint32(16 + i * 8, jpeg.length, true)
})
const reel = join(folder, `${name}.film`)
// The app reads no more than this (`FILM_MOST` in packages/desktop/src/film.blood).
const size = head.byteLength + jpegs.reduce((sum, jpeg) => sum + jpeg.length, 0)
if (size > 16_000_000) stop(`The film has ${Math.ceil(size / 1_000_000)} MB, and the app reads 16. Take a shorter part`)
const files = [loop, picture, reel]
await Bun.write(reel, new Blob([head.buffer, ...jpegs]))
if (values.app) {
  const place = resolve(import.meta.dir, "../../../packages/desktop/assets/spotlight", `${name}.film`)
  await Bun.write(place, Bun.file(reel))
  files.push(place)
}
for (const file of files) console.log(`${file}  ${width}x${height}  ${Math.ceil(Bun.file(file).size / 1024)} KB`)
