import { existsSync } from "node:fs"
import path from "node:path"

// Zero external npm imports, as in the daemon.

const BROWSERS = ["chromium-browser", "chromium", "google-chrome"]
const READY_MS = 20 * 1000
/** A viewer that asks for nothing for this long has closed the panel. */
const FORGET_MS = 60 * 1000
/** How long a request waits for something new to show. */
const WAIT_MS = 8 * 1000
/** How many files of the app are asked for when looking for one that doesn't work. */
const MOST_FILES = 40

export interface Health {
  readonly state: "off" | "open" | "broken"
  /** What the app says is wrong. */
  readonly error?: string
}

export interface View {
  readonly width: number
  readonly height: number
  readonly phone: boolean
  readonly dark: boolean
}

export type Act =
  | { readonly type: "click"; readonly x: number; readonly y: number }
  | { readonly type: "scroll"; readonly x: number; readonly y: number; readonly dx: number; readonly dy: number }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "key"; readonly key: string }
  | { readonly type: "go"; readonly path: string }
  | { readonly type: "reload" }

interface Page {
  readonly target: string
  readonly session: string
  view: View
  /** Goes up each time something changed on it. */
  seq: number
  used: number
  error?: string
  path: string
  readonly waiting: Set<() => void>
}

type CdpResult = {
  targetId?: string
  sessionId?: string
  data?: string
}

type CdpEventParams = {
  sessionId?: number
  url?: string
  frame?: { parentId?: string; url?: string }
  exceptionDetails?: { text?: string; exception?: { description?: string } }
}

type Send = (method: string, params?: object, session?: string) => Promise<CdpResult>

/** Asks the app's server for its page and the files behind it, as a browser would, without starting one. */
export async function appHealth(port: number): Promise<Health> {
  const origin = `http://127.0.0.1:${port}`
  const ask = (url: string) =>
    fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: url === origin ? "text/html" : "*/*" } }).catch(
      () => undefined,
    )
  const page = await ask(origin)
  if (!page) return { state: "off" }
  const html = await page.text()
  if (page.status >= 500) return { state: "broken", error: errorIn(html) }
  const seen = new Set<string>()
  let next = [...html.matchAll(/<script[^>]+src="(\/[^"]+)"/gu)].map((match) => match[1])
  while (next.length > 0 && seen.size < MOST_FILES) {
    const batch = next.filter((file) => !seen.has(file)).slice(0, MOST_FILES - seen.size)
    batch.forEach((file) => seen.add(file))
    const found = await Promise.all(
      batch.map(async (file) => {
        const response = await ask(`${origin}${file}`)
        const body = (await response?.text()) ?? ""
        return { broken: response !== undefined && response.status >= 500, body }
      }),
    )
    const broken = found.find((file) => file.broken)
    if (broken) return { state: "broken", error: errorIn(broken.body) }
    next = found.flatMap((file) =>
      [...file.body.matchAll(/(?:from|import)\s*\(?"(\/(?!node_modules|@)[^"]+)"/gu)].map((match) => match[1]),
    )
  }
  return { state: "open" }
}

/** The sentence in an error page: Vite puts it in a script, others in the text. */
function errorIn(body: string): string {
  const quoted = /"message":("(?:[^"\\]|\\.)*")/u.exec(body)?.[1]
  const parsed: unknown = quoted ? JSON.parse(quoted) : undefined
  const text =
    typeof parsed === "string"
      ? parsed
      : body.replaceAll(/<(?:style|script)[^>]*>[\s\S]*?<\/(?:style|script)>/gu, "").replaceAll(/<[^>]+>/gu, " ")
  return plain(text)
}

const ANSI_COLOR_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "gu")

function plain(text: string): string {
  // Terminal colors, which build tools put in their messages.
  return text.replaceAll(ANSI_COLOR_RE, "").trim().slice(0, 600)
}

/**
 * Shows the channel's app as a picture that can be clicked and typed in, from a browser beside it in the sandbox. Each
 * member has a page of their own in it. It starts when someone first looks, and ends when nobody does.
 */
export function appScreen(env: Record<string, string | undefined>, port: () => number) {
  const pages = new Map<string, Page>()
  let browser: { readonly child: Bun.Subprocess; readonly send: Send } | undefined
  let starting: Promise<{ readonly send: Send }> | undefined

  const start = async () => {
    const binary = env.BWF_BROWSER ?? BROWSERS.map((name) => Bun.which(name)).find(Boolean)
    if (!binary) throw new Error("The sandbox has no browser.")
    const profile = `/tmp/bwf-browser-${crypto.randomUUID()}`
    const child = Bun.spawn(
      [
        binary,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { env, stdout: "ignore", stderr: "ignore" },
    )
    const chosen = path.join(profile, "DevToolsActivePort")
    const deadline = Date.now() + READY_MS
    while (!existsSync(chosen) || !(await Bun.file(chosen).text()).includes("\n")) {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill("SIGKILL")
        throw new Error("The sandbox's browser did not start.")
      }
      await Bun.sleep(50)
    }
    const [number, address] = (await Bun.file(chosen).text()).trim().split("\n")
    const socket = new WebSocket(`ws://127.0.0.1:${number}${address}`)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve())
      socket.addEventListener("error", () => reject(new Error("The sandbox's browser refused the connection.")))
    })
    const asked = new Map<number, (answer: { result?: CdpResult; error?: { message: string } }) => void>()
    let last = 0
    const send: Send = (method, params = {}, session) =>
      new Promise((resolve, reject) => {
        const id = ++last
        asked.set(id, (answer) =>
          answer.error ? reject(new Error(answer.error.message)) : resolve(answer.result ?? {}),
        )
        socket.send(JSON.stringify({ id, method, params, sessionId: session }))
      })
    socket.addEventListener("message", (event) => {
      const said = parseCdpMessage(JSON.parse(String(event.data)))
      if (!said) return
      if (said.id !== undefined) {
        asked.get(said.id)?.({ result: said.result, error: said.error })
        asked.delete(said.id)
        return
      }
      if (!said.method) return
      const page = [...pages.values()].find((item) => item.session === said.sessionId)
      if (page) heard(page, said.method, said.params ?? {}, send)
    })
    socket.addEventListener("close", () => {
      asked.forEach((answer) => answer({ error: { message: "The sandbox's browser has closed." } }))
      pages.forEach(changed)
      pages.clear()
      browser = undefined
    })
    browser = { child, send }
    return browser
  }
  const running = () => {
    if (browser) return Promise.resolve(browser)
    starting ??= start().finally(() => {
      starting = undefined
    })
    return starting
  }

  setInterval(() => {
    const now = Date.now()
    for (const [viewer, page] of pages) {
      if (now - page.used < FORGET_MS) continue
      pages.delete(viewer)
      void browser?.send("Target.closeTarget", { targetId: page.target }).catch(() => {})
    }
    if (pages.size === 0 && browser && !starting) browser.child.kill()
  }, FORGET_MS / 4).unref()

  const arrange = async (page: Page, send: Send, view: View) => {
    page.view = view
    await send(
      "Emulation.setDeviceMetricsOverride",
      { width: view.width, height: view.height, deviceScaleFactor: 2, mobile: view.phone },
      page.session,
    )
    await send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: view.dark ? "dark" : "light" }] },
      page.session,
    )
    changed(page)
  }
  const visit = async (page: Page, send: Send, where: string) => {
    page.error = undefined
    page.path = where
    await send("Page.navigate", { url: `http://127.0.0.1:${port()}${where}` }, page.session)
  }

  const open = async (viewer: string, view: View) => {
    const { send } = await running()
    const known = pages.get(viewer)
    if (known) {
      if (JSON.stringify(known.view) !== JSON.stringify(view)) await arrange(known, send, view)
      return { page: known, send }
    }
    const target = String((await send("Target.createTarget", { url: "about:blank" })).targetId)
    const attached = await send("Target.attachToTarget", { targetId: target, flatten: true })
    const session = String(attached.sessionId)
    const page: Page = { target, session, view, seq: 0, used: Date.now(), path: "/", waiting: new Set() }
    pages.set(viewer, page)
    await Promise.all(["Page.enable", "Runtime.enable"].map((method) => send(method, {}, session)))
    await arrange(page, send, view)
    // Small frames that only say that something moved. The picture itself is taken when someone asks for it.
    await send(
      "Page.startScreencast",
      { format: "jpeg", quality: 1, maxWidth: 64, maxHeight: 64, everyNthFrame: 1 },
      session,
    )
    await visit(page, send, "/")
    return { page, send }
  }

  return {
    /** A picture that is newer than `after`, or nothing when nothing changed for a while. */
    look: async (viewer: string, view: View, after: number) => {
      const { page, send } = await open(viewer, view)
      page.used = Date.now()
      const deadline = Date.now() + WAIT_MS
      let seen = after
      while (page.seq > seen || (await news(page, deadline))) {
        seen = page.seq
        // There is nothing to take a picture of while the page changes to another one, and that is news again.
        const picture = await send("Page.captureScreenshot", { format: "jpeg", quality: 85 }, page.session).catch(
          () => undefined,
        )
        page.used = Date.now()
        if (picture) return { ...said(page), seq: seen, picture: decodeBase64(String(picture.data)) }
      }
      page.used = Date.now()
      return { ...said(page), seq: after, picture: undefined }
    },
    act: async (viewer: string, act: Act) => {
      const page = pages.get(viewer)
      if (!page || !browser) return
      const { send } = browser
      page.used = Date.now()
      const input = (method: string, params: object) => send(method, params, page.session)
      if (act.type === "go") return visit(page, send, act.path.startsWith("/") ? act.path : `/${act.path}`)
      if (act.type === "reload") {
        page.error = undefined
        await input("Page.reload", { ignoreCache: true })
        return
      }
      if (act.type === "click") {
        const at = { x: act.x, y: act.y, button: "left", clickCount: 1 }
        await input("Input.dispatchMouseEvent", { ...at, type: "mouseMoved", button: "none" })
        await input("Input.dispatchMouseEvent", { ...at, type: "mousePressed" })
        await input("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" })
        return
      }
      if (act.type === "scroll") {
        const wheel = { type: "mouseWheel", x: act.x, y: act.y, deltaX: act.dx, deltaY: act.dy }
        await input("Input.dispatchMouseEvent", wheel)
        return
      }
      if (act.type === "text") {
        await input("Input.insertText", { text: act.text })
        return
      }
      const key = KEYS[act.key]
      if (!key) return
      const pressed = { key: act.key, code: act.key, windowsVirtualKeyCode: key.code, text: key.text }
      await input("Input.dispatchKeyEvent", { type: "keyDown", ...pressed })
      await input("Input.dispatchKeyEvent", { type: "keyUp", ...pressed })
    },
    /** What went wrong on a page that someone has open. */
    trouble: () => [...pages.values()].find((page) => page.error)?.error,
    close: () => browser?.child.kill(),
  }
}

const KEYS: Record<string, { readonly code: number; readonly text?: string }> = {
  Enter: { code: 13, text: "\r" },
  Backspace: { code: 8 },
  Tab: { code: 9 },
  Escape: { code: 27 },
  Delete: { code: 46 },
  ArrowLeft: { code: 37 },
  ArrowUp: { code: 38 },
  ArrowRight: { code: 39 },
  ArrowDown: { code: 40 },
}

function said(page: Page) {
  return { path: page.path, error: page.error }
}

/** Waits until something changes on the page, and says whether it did in time. */
function news(page: Page, deadline: number): Promise<boolean> {
  return new Promise((resolve) => {
    const end = (happened: boolean) => {
      clearTimeout(timer)
      page.waiting.delete(done)
      resolve(happened)
    }
    const done = () => end(true)
    const timer = setTimeout(() => end(false), Math.max(0, deadline - Date.now()))
    page.waiting.add(done)
  })
}

function changed(page: Page): void {
  page.seq += 1
  page.waiting.forEach((done) => done())
}

function heard(page: Page, method: string, params: CdpEventParams, send: Send): void {
  if (method === "Page.screencastFrame") {
    void send("Page.screencastFrameAck", { sessionId: params.sessionId }, page.session).catch(() => {})
    changed(page)
    return
  }
  if (method === "Page.navigatedWithinDocument" || (method === "Page.frameNavigated" && !params.frame?.parentId)) {
    const url = URL.parse(params.url ?? params.frame?.url ?? "")
    if (url?.protocol === "http:") page.path = `${url.pathname}${url.search}${url.hash}`
    // The page loaded again, as it does once a mistake in the code is gone.
    if (method === "Page.frameNavigated") page.error = undefined
    changed(page)
    return
  }
  if (method !== "Runtime.exceptionThrown") return
  const thrown = params.exceptionDetails
  if (!thrown) return
  page.error = plain(String(thrown.exception?.description ?? thrown.text).split("\n    at ")[0])
  changed(page)
}

interface CdpMessage {
  readonly id?: number
  readonly sessionId?: string
  readonly method?: string
  readonly result?: CdpResult
  readonly error?: { readonly message: string }
  readonly params?: CdpEventParams
}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function parseCdpResult(value: unknown): CdpResult | undefined {
  if (!isJsonObject(value)) return undefined
  return {
    targetId: typeof value.targetId === "string" ? value.targetId : undefined,
    sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
    data: typeof value.data === "string" ? value.data : undefined,
  }
}

function parseCdpEventParams(value: unknown): CdpEventParams | undefined {
  if (!isJsonObject(value)) return undefined
  const frameRaw = value.frame
  const frame = isJsonObject(frameRaw)
    ? {
        parentId: typeof frameRaw.parentId === "string" ? frameRaw.parentId : undefined,
        url: typeof frameRaw.url === "string" ? frameRaw.url : undefined,
      }
    : undefined
  const excRaw = value.exceptionDetails
  const innerExc = isJsonObject(excRaw) && isJsonObject(excRaw.exception) ? excRaw.exception : undefined
  const exceptionDetails = isJsonObject(excRaw)
    ? {
        text: typeof excRaw.text === "string" ? excRaw.text : undefined,
        exception: innerExc
          ? {
              description: typeof innerExc.description === "string" ? innerExc.description : undefined,
            }
          : undefined,
      }
    : undefined
  return {
    sessionId: typeof value.sessionId === "number" ? value.sessionId : undefined,
    url: typeof value.url === "string" ? value.url : undefined,
    frame,
    exceptionDetails,
  }
}

function parseCdpMessage(value: unknown): CdpMessage | undefined {
  if (!isJsonObject(value)) return undefined
  const errRaw = value.error
  const errMsg = isJsonObject(errRaw) ? errRaw.message : undefined
  return {
    id: typeof value.id === "number" ? value.id : undefined,
    sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
    method: typeof value.method === "string" ? value.method : undefined,
    result: parseCdpResult(value.result),
    error: typeof errMsg === "string" ? { message: errMsg } : undefined,
    params: parseCdpEventParams(value.params),
  }
}
