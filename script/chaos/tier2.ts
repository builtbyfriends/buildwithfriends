import { existsSync } from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { connectInspectSocket, hashTree } from "./inspect.ts"
import type { InspectClient, InspectNode } from "./inspect.ts"
import { SeededRng, adversarialMessage } from "./prng.ts"
import type { ChaosFinding, ReplayEvent, Tier2Stats } from "./types.ts"

const REPO_ROOT = path.resolve(import.meta.dir, "../..")
const DESKTOP_CWD = path.join(REPO_ROOT, "packages/desktop")

export interface DesktopSessionHandle {
  readonly label: string
  readonly pid: number
  readonly client: InspectClient
  readonly socketPath: string
  readonly isAlive: () => boolean
  readonly exitCode: () => number | null
  readonly stderrTail: () => string
  readonly rssMb: () => Promise<number>
  readonly withLock: <T>(fn: () => Promise<T>) => Promise<T>
  readonly stop: () => Promise<void>
}

export interface DesktopLaunchOptions {
  readonly label: string
  readonly gatewayUrl: string
  readonly authUrl?: string
  readonly caCertPath?: string
  readonly desktopBin?: string
  readonly stateDir: string
  readonly socketPath: string
}

export interface DesktopSignInOptions {
  readonly email: string
  readonly name?: string
  readonly getCode: () => Promise<string>
  readonly expectedSpaceName?: string
  readonly timeoutMs?: number
}

export interface Tier2Options {
  readonly sessions: ReadonlyArray<DesktopSessionHandle>
  readonly signedIn: boolean
  readonly desktopConnected: boolean
  readonly canaryRendered: boolean
  readonly canaryText?: string
  readonly seed: number
  readonly durationSec: number
  readonly outDir: string
  readonly film: boolean
  readonly onFinding: (finding: ChaosFinding) => void
  readonly onEvent: (event: Omit<ReplayEvent, "seq" | "ts">) => void
  readonly signal?: AbortSignal
}

const RESIZE_PRESETS: ReadonlyArray<readonly [number, number]> = [
  [1280, 800],
  [960, 640],
  [1440, 900],
  [780, 560],
  [480, 360],
  [360, 840],
  [1680, 1020],
]

const SHORTCUT_KEYS: ReadonlyArray<string> = [
  "escape",
  "tab",
  "shift+tab",
  "enter",
  "up",
  "down",
  "cmd+k",
  "cmd+b",
  "cmd+,",
  "cmd+1",
  "cmd+2",
  "cmd+3",
  "backspace",
]

export function resolveDesktopBinary(explicitBin?: string): string | null {
  const candidates = [
    explicitBin ? path.resolve(explicitBin) : null,
    process.env.BWF_DESKTOP_BIN ? path.resolve(process.env.BWF_DESKTOP_BIN) : null,
    path.join(DESKTOP_CWD, "app"),
  ].filter((p): p is string => Boolean(p))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function readPidRssMb(pid: number): Promise<number> {
  try {
    const proc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
    const out = (await new Response(proc.stdout).text()).trim()
    await proc.exited
    const kb = Number(out)
    return Number.isFinite(kb) && kb > 0 ? Math.round((kb / 1024) * 100) / 100 : 0
  } catch {
    return 0
  }
}

/**
 * Launches a real native Blood desktop app offscreen (`--no-window --one-pixel --inspect-socket`)
 * pointed at our chaos proxy and auth server, with isolated HOME/XDG_STATE_HOME.
 */
export async function launchDesktopSession(options: DesktopLaunchOptions): Promise<DesktopSessionHandle> {
  const binPath = resolveDesktopBinary(options.desktopBin)
  if (!binPath) {
    throw new Error("Desktop binary not found. Build packages/desktop/app or pass --desktop-bin.")
  }

  const homeDir = path.join(options.stateDir, "home")
  const xdgStateHome = path.join(options.stateDir, "xdg-state")
  await mkdir(homeDir, { recursive: true })
  await mkdir(xdgStateHome, { recursive: true })
  await rm(options.socketPath, { force: true })

  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    HOME: homeDir,
    XDG_STATE_HOME: xdgStateHome,
    BWF_DEV: "1",
    BWF_TELEMETRY_DISABLED: "1",
    BWF_GATEWAY_URL: options.gatewayUrl,
    ...(options.authUrl ? { BWF_AUTH_URL: options.authUrl } : null),
    ...(options.caCertPath ? { SSL_CERT_FILE: options.caCertPath, CURL_CA_BUNDLE: options.caCertPath } : null),
    BWF_INSPECT_SOCKET: options.socketPath,
  }

  const cwd = existsSync(path.join(path.dirname(binPath), "../seven/fonts")) ? path.dirname(binPath) : DESKTOP_CWD
  const proc = Bun.spawn([binPath, "--no-window", "--one-pixel", "--inspect-socket", options.socketPath], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })

  let exitedCode: number | null = null
  const stderrChunks: Array<string> = []

  void (async () => {
    const text = await new Response(proc.stderr).text()
    stderrChunks.push(text)
  })()

  void proc.exited.then((code) => {
    exitedCode = code
  })

  let client: InspectClient
  try {
    client = await connectInspectSocket(options.socketPath, 15_000)
  } catch (error) {
    if (exitedCode === null) proc.kill()
    const tail = stderrChunks.join("").trim().slice(-400)
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(
      `${msg}${exitedCode !== null ? ` (desktop exited with code ${exitedCode})` : ""}${tail ? `\nstderr: ${tail}` : ""}`,
      { cause: error },
    )
  }

  try {
    await client.setWindow({ theme: "dark", w: 1280, h: 800 })
  } catch {
    // Window may already be initialized
  }

  let lockChain: Promise<unknown> = Promise.resolve()
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lockChain.then(fn, fn)
    lockChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  return {
    label: options.label,
    pid: proc.pid,
    client,
    socketPath: options.socketPath,
    isAlive: () => exitedCode === null,
    exitCode: () => exitedCode,
    stderrTail: () => stderrChunks.join("").slice(-600),
    rssMb: () => readPidRssMb(proc.pid),
    withLock,
    async stop() {
      await client.quit()
      await Promise.race([proc.exited, Bun.sleep(1_500)])
      if (exitedCode === null) proc.kill()
      await rm(options.socketPath, { force: true })
    },
  }
}

async function tickDesktop(client: InspectClient): Promise<void> {
  try {
    await client.clock(50)
  } catch {
    // Wall clock mode
  }
}

/**
 * Drives the real native desktop sign-in gate over `--inspect-socket`, waits until the user
 * enters the live space (`Chaos Arena`), and clicks into `#general`.
 */
export async function signInDesktop(session: DesktopSessionHandle, options: DesktopSignInOptions): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 20_000
  const deadline = Date.now() + timeoutMs

  const findNode = async (predicate: (n: InspectNode) => boolean, waitMs = 6_000): Promise<InspectNode | null> => {
    const end = Math.min(deadline, Date.now() + waitMs)
    while (Date.now() < end && session.isAlive()) {
      const doc = await session.client.tree()
      const hit = doc.nodes.find(predicate)
      if (hit) return hit
      await tickDesktop(session.client)
      await Bun.sleep(80)
    }
    return null
  }

  // Click "Sign in" to switch to returning-user email-only form
  const signInBtn = await findNode((n) => n.kind === "Button" && n.text === "Sign in", 5_000)
  if (signInBtn) {
    await session.client.action(signInBtn.id, "click")
    await tickDesktop(session.client)
    await Bun.sleep(120)
  }

  const emailField = await findNode((n) => n.kind === "Field" && n.text.toLowerCase().includes("email"), 5_000)
  if (!emailField) return false

  await session.client.action(emailField.id, "focus")
  await session.client.input([
    { kind: "text", text: options.email },
    { kind: "key", key: "enter" },
  ])
  await tickDesktop(session.client)
  await Bun.sleep(150)

  // If Continue button is still visible on Start page, click it explicitly
  const contBtn = await findNode((n) => n.kind === "Button" && n.text === "Continue", 1_200)
  if (contBtn) {
    await session.client.action(contBtn.id, "click")
    await tickDesktop(session.client)
  }

  // Wait for 6-digit code input page ("code" / "6-digit" / Field)
  const codeReady = await findNode(
    (n) =>
      (n.kind === "Text" &&
        n.text.toLowerCase().includes("code") &&
        !n.text.toLowerCase().includes("instead of a password")) ||
      (n.kind === "Field" && !n.text.toLowerCase().includes("email") && !n.text.toLowerCase().includes("name")),
    8_000,
  )
  if (!codeReady) return false

  const codeField = await findNode((n) => n.kind === "Field", 2_000)
  if (codeField) {
    await session.client.action(codeField.id, "focus")
  }
  const code = await options.getCode()
  await session.client.input([{ kind: "text", text: code }])
  await tickDesktop(session.client)

  // Wait until gate text is gone and real workspace / channel appears
  while (Date.now() < deadline && session.isAlive()) {
    const doc = await session.client.tree()
    const texts = doc.nodes.map((n) => n.text)
    const onGate = texts.some((t) => t === "Build with your friends" || t === "Have an account?")
    const hasChannel = texts.some(
      (t) => t.toLowerCase() === "general" || t.toLowerCase() === "#general" || t.toLowerCase() === "chaos-lab",
    )
    const hasSpace = options.expectedSpaceName
      ? texts.some((t) => t.includes(options.expectedSpaceName ?? ""))
      : hasChannel
    if (!onGate && (hasChannel || hasSpace)) {
      const generalNode = doc.nodes.find(
        (n) => (n.text.toLowerCase() === "general" || n.text.toLowerCase() === "#general") && n.does.includes("click"),
      )
      if (generalNode) {
        await session.client.action(generalNode.id, "click")
        await tickDesktop(session.client)
        await Bun.sleep(150)
      }
      return true
    }
    await tickDesktop(session.client)
    await Bun.sleep(120)
  }
  return false
}

/**
 * Verifies the desktop's live WebSocket connection is active (no "Reconnecting..." / "Not connected" banner).
 */
export async function waitForDesktopConnected(session: DesktopSessionHandle, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && session.isAlive()) {
    try {
      const doc = await session.client.tree()
      const disconnected = doc.nodes.some((n) => n.text.includes("Reconnecting") || n.text.includes("Not connected"))
      if (!disconnected) return true
    } catch {
      return false
    }
    await tickDesktop(session.client)
    await Bun.sleep(150)
  }
  return false
}

/**
 * Polls the live desktop inspect tree until the exact canary message sent by Tier 1 appears,
 * proving live multiplayer WebSocket sync from backend -> native Blood renderer.
 */
export async function waitForCanaryInDesktop(
  session: DesktopSessionHandle,
  canaryText: string,
  timeoutMs = 12_000,
): Promise<boolean> {
  // Dismiss any open modal/palette and restore standard viewport so #General is reachable
  try {
    await session.client.input([
      { kind: "key", key: "escape" },
      { kind: "key", key: "escape" },
    ])
    await session.client.setWindow({ w: 1280, h: 800, theme: "dark" })
  } catch {
    // Ignore
  }

  const deadline = Date.now() + timeoutMs
  let clickedGeneral = false
  while (Date.now() < deadline && session.isAlive()) {
    try {
      const doc = await session.client.tree()
      const found = doc.nodes.some((n) => n.text.includes(canaryText) || n.value.includes(canaryText))
      if (found) return true

      if (!clickedGeneral) {
        const generalBtn = doc.nodes.find(
          (n) =>
            (n.text.toLowerCase() === "general" || n.text.toLowerCase() === "#general") && n.does.includes("click"),
        )
        if (generalBtn) {
          await session.client.action(generalBtn.id, "click")
          clickedGeneral = true
        }
      }
      // Scroll to bottom of message list in case Tier 2 scrolled up
      await session.client.input([{ kind: "wheel", x: 640, y: 400, dy: 1200 }])
    } catch {
      return false
    }
    await tickDesktop(session.client)
    await Bun.sleep(150)
  }
  return false
}

/**
 * Exhaustive Tier 2: Multi-Instance Offscreen Desktop Chaos Driver.
 * Drives structured clicks, adversarial typing, drags, extreme resizes, theme flips, and shortcut storms
 * with VET tarpit escape, native UI layout audits, frame-stall detection, native RSS tracking, and MP4 capture.
 */
export async function runTier2(options: Tier2Options): Promise<Tier2Stats> {
  const rootRng = new SeededRng(options.seed ^ 0x22e20002)
  const shotsDir = path.join(options.outDir, "tier2-frames")
  await mkdir(shotsDir, { recursive: true })

  let actionsExecuted = 0
  let tarpitEscapes = 0
  let auditChecks = 0
  let auditFindingsTotal = 0
  let maxFrameDeltaMs = 0
  let maxDesktopRssMb = 0
  let crashes = 0
  let frameIndex = 0
  const screenshotPaths: Array<string> = []
  const seenAuditSignatures = new Set<string>()

  const driveOne = async (session: DesktopSessionHandle, idx: number) => {
    const rng = rootRng.fork(idx + 101)
    const isPrimary = idx === 0
    let lastTreeHash = ""
    let sameHashStreak = 0
    let localActions = 0

    const captureShot = async (label: string) => {
      if (!isPrimary) return
      const outPath = path.join(shotsDir, `${String(frameIndex).padStart(4, "0")}-${label}.png`)
      frameIndex += 1
      try {
        await session.client.snap(outPath)
        screenshotPaths.push(outPath)
      } catch {
        // Non-fatal capture miss
      }
    }

    const runAudit = async () => {
      try {
        const audit = await session.client.audit(true)
        auditChecks += 1
        auditFindingsTotal += audit.count
        for (const finding of audit.findings) {
          const sig = `${finding.rule}:${finding.detail}`
          if (seenAuditSignatures.has(sig)) continue
          seenAuditSignatures.add(sig)
          options.onFinding({
            id: `audit-${Date.now()}-${seenAuditSignatures.size}`,
            tier: 2,
            severity: "high",
            category: "ui-audit",
            message: `[${session.label}] Desktop UI audit [${finding.rule}]: ${finding.detail}`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: {
              desktop: session.label,
              rule: finding.rule,
              measured: finding.measured,
              limit: finding.limit,
              rect: finding.rect,
            },
          })
        }
      } catch {
        // Handled by main loop crash check
      }
    }

    await captureShot("start")
    await runAudit()

    const deadline = Date.now() + options.durationSec * 1000
    while (Date.now() < deadline && !options.signal?.aborted) {
      if (!session.isAlive()) {
        crashes += 1
        options.onFinding({
          id: `crash-${Date.now()}-${session.label}`,
          tier: 2,
          severity: "critical",
          category: "client-crash",
          message: `${session.label} exited unexpectedly during Tier 2 chaos (code=${session.exitCode()})`,
          timestampMs: Date.now(),
          seed: options.seed,
          detail: { desktop: session.label, exitCode: session.exitCode(), stderr: session.stderrTail() },
        })
        break
      }

      const stepStart = performance.now()
      let treeNodes: ReadonlyArray<InspectNode> = []
      const stepAborted = await session.withLock(async () => {
        try {
          const doc = await session.client.tree()
          treeNodes = doc.nodes
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          crashes += 1
          options.onFinding({
            id: `freeze-${Date.now()}-${session.label}`,
            tier: 2,
            severity: "critical",
            category: "client-freeze",
            message: `${session.label} inspect RPC failed/froze: ${msg}`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { desktop: session.label, error: msg, stderr: session.stderrTail() },
          })
          return true
        }

        const currentHash = hashTree(treeNodes)
        if (currentHash === lastTreeHash) sameHashStreak += 1
        if (currentHash !== lastTreeHash) {
          lastTreeHash = currentHash
          sameHashStreak = 0
        }

        if (sameHashStreak >= 4) {
          tarpitEscapes += 1
          sameHashStreak = 0
          options.onEvent({ tier: 2, actor: session.label, action: "tarpit.escape" })
          try {
            await session.client.input([{ kind: "key", key: "escape" }])
            const clickable = visibleInteractive(treeNodes)
            if (clickable.length > 0) {
              await session.client.action(rng.pick(clickable).id, "click")
            }
          } catch {
            // Caught on next iteration if socket died
          }
          return false
        }

        const interactive = visibleInteractive(treeNodes)
        const op = rng.weighted([
          [32, "click-node"],
          [18, "type-adversarial"],
          [15, "shortcut-key"],
          [12, "scroll-burst"],
          [10, "resize-window"],
          [7, "drag-gesture"],
          [6, "theme-flip"],
        ])

        try {
          if (op === "click-node" && interactive.length > 0) {
            const safeNodes = interactive.filter((n) => !n.text.toLowerCase().includes("log out"))
            const pool = safeNodes.length > 0 ? safeNodes : interactive
            const node = rng.pick(pool)
            await session.client.action(node.id, "click")
            options.onEvent({
              tier: 2,
              actor: session.label,
              action: "ui.click",
              payload: { id: node.id, kind: node.kind, text: node.text.slice(0, 40) },
            })
          }

          if (op === "type-adversarial") {
            const fields = interactive.filter((n) => n.kind === "Field" || n.does.includes("focus"))
            if (fields.length > 0) {
              await session.client.action(rng.pick(fields).id, "focus")
            }
            const text = adversarialMessage(rng, "ui").slice(0, 128)
            await session.client.input([
              { kind: "text", text },
              ...(rng.chance(0.5) ? [{ kind: "key" as const, key: "enter" }] : []),
            ])
            options.onEvent({ tier: 2, actor: session.label, action: "ui.type", payload: { text, len: text.length } })
          }

          if (op === "shortcut-key") {
            const key = rng.pick(SHORTCUT_KEYS)
            await session.client.input([{ kind: "key", key }])
            options.onEvent({ tier: 2, actor: session.label, action: "ui.key", payload: { key } })
          }

          if (op === "scroll-burst") {
            const dy = rng.pick([-900, -420, -180, 180, 420, 900])
            await session.client.input([{ kind: "wheel", x: rng.int(120, 900), y: rng.int(120, 600), dy }])
            options.onEvent({ tier: 2, actor: session.label, action: "ui.scroll", payload: { dy } })
          }

          if (op === "resize-window") {
            const [w, h] = rng.pick(RESIZE_PRESETS)
            await session.client.setWindow({ w, h })
            options.onEvent({ tier: 2, actor: session.label, action: "ui.resize", payload: { w, h } })
          }

          if (op === "drag-gesture") {
            const x1 = rng.int(60, 800)
            const y1 = rng.int(60, 500)
            const x2 = rng.int(60, 900)
            const y2 = rng.int(60, 600)
            await session.client.input([
              { kind: "move", x: x1, y: y1 },
              { kind: "down", x: x1, y: y1 },
              { kind: "move", x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
              { kind: "move", x: x2, y: y2 },
              { kind: "up", x: x2, y: y2 },
            ])
            options.onEvent({ tier: 2, actor: session.label, action: "ui.drag", payload: { x1, y1, x2, y2 } })
          }

          if (op === "theme-flip") {
            await session.client.setWindow({ theme: "light" })
            await session.client.setWindow({ theme: "dark" })
            options.onEvent({ tier: 2, actor: session.label, action: "ui.theme-flip" })
          }

          await tickDesktop(session.client)
          actionsExecuted += 1
          localActions += 1
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          options.onEvent({ tier: 2, actor: session.label, action: "ui.error", outcome: msg })
        }
        return false
      })
      if (stepAborted) break

      const deltaMs = Math.round(performance.now() - stepStart)
      if (deltaMs > maxFrameDeltaMs) maxFrameDeltaMs = deltaMs
      if (deltaMs > 400) {
        options.onFinding({
          id: `stall-${Date.now()}-${actionsExecuted}`,
          tier: 2,
          severity: "high",
          category: "frame-stall",
          message: `${session.label} UI step stalled for ${deltaMs}ms`,
          timestampMs: Date.now(),
          seed: options.seed,
          detail: { desktop: session.label, deltaMs, localActions },
        })
      }

      if (localActions % 5 === 0) {
        await runAudit()
        const rss = await session.rssMb()
        if (rss > maxDesktopRssMb) maxDesktopRssMb = rss
      }
      if (options.film && isPrimary && localActions % 2 === 0 && screenshotPaths.length < 120) {
        await captureShot(`step-${localActions}`)
      }
      await Bun.sleep(rng.int(35, 110))
    }

    try {
      await session.client.setWindow({ theme: "dark", w: 1280, h: 800 })
    } catch {
      // Ignore if exited
    }
    await captureShot("end")
    await runAudit()
  }

  await Promise.all(options.sessions.map((session, idx) => driveOne(session, idx)))

  const filmPath = options.film ? await encodeFilm(shotsDir, path.join(options.outDir, "chaos-tier2.mp4")) : undefined

  return {
    desktopsLaunched: options.sessions.length,
    signedIn: options.signedIn,
    desktopConnected: options.desktopConnected,
    canaryRendered: options.canaryRendered,
    canaryText: options.canaryText,
    postStormCanaryRendered: false,
    actionsExecuted,
    tarpitEscapes,
    auditChecks,
    auditFindingsTotal,
    uniqueAuditFindings: seenAuditSignatures.size,
    maxFrameDeltaMs,
    maxDesktopRssMb,
    crashes,
    filmPath,
    screenshotPaths,
  }
}

function visibleInteractive(nodes: ReadonlyArray<InspectNode>): ReadonlyArray<InspectNode> {
  return nodes.filter(
    (n) =>
      n.rect.w > 4 &&
      n.rect.h > 4 &&
      n.alpha > 0.1 &&
      (n.kind === "Button" || n.kind === "Field" || n.does.includes("click") || n.does.includes("focus")),
  )
}

async function encodeFilm(framesDir: string, outMp4: string): Promise<string | undefined> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-loglevel",
      "error",
      "-y",
      "-framerate",
      "4",
      "-pattern_type",
      "glob",
      "-i",
      path.join(framesDir, "*.png"),
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      "-movflags",
      "+faststart",
      outMp4,
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  const code = await proc.exited
  return code === 0 && existsSync(outMp4) ? outMp4 : undefined
}
