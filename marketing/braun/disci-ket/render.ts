import { spawn } from "bun"
import { join } from "path"

const DIR = import.meta.dir
const HTML_URL = `file://${join(DIR, "render.html")}`
const OUT_MP4 = join(DIR, "disci-ket-twitter.mp4")
const PORT = 9237
const FPS = 30
const DURATION = 15.0
const TOTAL_FRAMES = Math.round(FPS * DURATION)

const chromeBin = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

const chrome = spawn(
  [
    chromeBin,
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--window-size=1280,720",
    `--remote-debugging-port=${PORT}`,
    HTML_URL,
  ],
  { stdout: "ignore", stderr: "ignore" },
)

async function getWsUrl(): Promise<string> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`)
      const targets = (await res.json()) as Array<{
        type: string
        webSocketDebuggerUrl: string
      }>
      const page = targets.find((t) => t.type === "page")
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    } catch {
      // Chrome DevTools still starting
    }
    await Bun.sleep(100)
  }
  throw new Error("Chrome DevTools did not start")
}

try {
  const wsUrl = await getWsUrl()
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res()
    ws.onerror = (e) => rej(e)
  })

  let nextId = 1
  const pending = new Map<number, (v: unknown) => void>()
  ws.onmessage = (ev) => {
    const raw: unknown = JSON.parse(String(ev.data))
    if (typeof raw !== "object" || raw === null || !("id" in raw)) return
    const id = raw.id
    if (typeof id === "number" && pending.has(id)) {
      pending.get(id)!("result" in raw ? raw.result : undefined)
      pending.delete(id)
    }
  }
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++
      pending.set(id, (v) => resolve((v ?? {}) as Record<string, unknown>))
      ws.send(JSON.stringify({ id, method, params }))
    })

  for (let i = 0; i < 30; i++) {
    const r = await send("Runtime.evaluate", {
      expression: "typeof window.renderFrame",
      returnByValue: true,
    })
    const val = (r.result as { value?: string } | undefined)?.value
    if (val === "function") break
    await Bun.sleep(50)
  }

  const ffmpeg = spawn(
    [
      "ffmpeg",
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-r",
      String(FPS),
      "-i",
      "-",
      "-vf",
      "scale=1280:720:flags=lanczos",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "high",
      "-crf",
      "16",
      "-movflags",
      "+faststart",
      OUT_MP4,
    ],
    { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
  )

  for (let f = 0; f < TOTAL_FRAMES; f++) {
    const t = f / FPS
    const res = await send("Runtime.evaluate", {
      expression: `window.renderFrame(${t.toFixed(4)})`,
      returnByValue: true,
    })
    const dataUrl = (res.result as { value?: string } | undefined)?.value ?? ""
    const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1)
    ffmpeg.stdin.write(Buffer.from(b64, "base64"))
  }
  ffmpeg.stdin.end()
  const code = await ffmpeg.exited
  ws.close()
  if (code !== 0) {
    const err = await new Response(ffmpeg.stderr).text()
    throw new Error(`ffmpeg failed (${code}): ${err}`)
  }
  console.log(`Rendered ${TOTAL_FRAMES} frames -> ${OUT_MP4}`)
} finally {
  chrome.kill()
}
