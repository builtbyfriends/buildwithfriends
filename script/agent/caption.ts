import { writeFileSync } from "node:fs"
import { deflateSync } from "node:zlib"

// Minimal 5x7 uppercase/digit/symbol bitmap font (each char = 7 rows of 5 bits)
const FONT: Readonly<Record<string, ReadonlyArray<number>>> = {
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 14],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 18, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 6, 8, 16, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [14, 16, 30, 17, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  "-": [0, 0, 0, 31, 0, 0, 0],
  "|": [4, 4, 4, 4, 4, 4, 4],
  "=": [0, 0, 31, 0, 31, 0, 0],
  ":": [0, 4, 0, 0, 0, 4, 0],
  ".": [0, 0, 0, 0, 0, 0, 4],
  ",": [0, 0, 0, 0, 0, 4, 8],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  " ": [0, 0, 0, 0, 0, 0, 0],
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of buf) {
    c ^= byte
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length, 0)
  header.write(type, 4, 4, "ascii")
  const payload = Buffer.concat([header.subarray(4), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(payload), 0)
  return Buffer.concat([header, data, crc])
}

/** Write a crisp RGBA PNG caption banner (no ffmpeg drawtext required). */
export function writeCaptionPng(outPath: string, text: string, width = 1280, height = 34): void {
  const scale = 2
  const stride = 1 + width * 4
  const raw = Buffer.alloc(stride * height)
  // Fill semi-transparent dark bar
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride
    raw[rowOff] = 0
    for (let x = 0; x < width; x++) {
      const p = rowOff + 1 + x * 4
      raw[p] = 14
      raw[p + 1] = 16
      raw[p + 2] = 20
      raw[p + 3] = 225
    }
  }
  const upper = text.toUpperCase()
  let cursorX = 14
  const topY = Math.floor((height - 7 * scale) / 2)
  for (const ch of upper) {
    const glyph = FONT[ch] ?? FONT[" "]
    if (!glyph) continue
    if (cursorX + 6 * scale >= width - 10) break
    for (let gy = 0; gy < 7; gy++) {
      const bits = glyph[gy] ?? 0
      for (let gx = 0; gx < 5; gx++) {
        if ((bits & (1 << (4 - gx))) === 0) continue
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = cursorX + gx * scale + sx
            const py = topY + gy * scale + sy
            if (px < 0 || px >= width || py < 0 || py >= height) continue
            const p = py * stride + 1 + px * 4
            raw[p] = 242
            raw[p + 1] = 245
            raw[p + 2] = 250
            raw[p + 3] = 255
          }
        }
      }
    }
    cursorX += 6 * scale
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const png = Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
  writeFileSync(outPath, png)
}
