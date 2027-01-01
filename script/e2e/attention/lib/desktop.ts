import { mkdir } from "node:fs/promises"
import path from "node:path"

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..")
const DESKTOP_CWD = path.join(REPO_ROOT, "packages/desktop")
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export type DesktopHeadlessOptions = {
  outPng: string
  frames?: number
  show?: string
  steps?: string[]
  binPath?: string
  gatewayUrl?: string
  daemonUrl?: string
  authUrl?: string
  homeDir?: string
  xdgStateHome?: string
  seedState?: object
  extraEnv?: Record<string, string>
  timeoutMs?: number
}

export type DesktopRunResult = {
  exitCode: number
  stdout: string
  stderr: string
  outPng: string
  pngBytes: number
  pngValid: boolean
  durationMs: number
}

export function resolveDesktopBin(explicitBin?: string): string {
  if (explicitBin) return path.resolve(explicitBin)
  if (process.env.BWF_DESKTOP_BIN) return path.resolve(process.env.BWF_DESKTOP_BIN)
  return path.join(DESKTOP_CWD, "app")
}

export async function seedDesktopState(xdgStateHome: string, state: object): Promise<string> {
  const dir = path.join(xdgStateHome, "buildwithfriends")
  await mkdir(dir, { recursive: true })
  const statePath = path.join(dir, "state.json")
  await Bun.write(statePath, JSON.stringify(state, null, 2))
  return statePath
}

export async function verifyPngFile(pngPath: string): Promise<{ valid: boolean; bytes: number }> {
  const file = Bun.file(pngPath)
  const exists = await file.exists()
  if (!exists) return { valid: false, bytes: 0 }

  const buffer = new Uint8Array(await file.arrayBuffer())
  if (buffer.byteLength <= PNG_SIGNATURE.byteLength) {
    return { valid: false, bytes: buffer.byteLength }
  }

  for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
    if (buffer[i] !== PNG_SIGNATURE[i]) {
      return { valid: false, bytes: buffer.byteLength }
    }
  }
  return { valid: true, bytes: buffer.byteLength }
}

export async function runDesktopHeadless(options: DesktopHeadlessOptions): Promise<DesktopRunResult> {
  const binPath = resolveDesktopBin(options.binPath)
  const binExists = await Bun.file(binPath).exists()
  if (!binExists) {
    throw new Error(`Desktop binary not found at ${binPath}. Build packages/desktop/app first or set BWF_DESKTOP_BIN.`)
  }

  const outPng = path.resolve(options.outPng)
  await mkdir(path.dirname(outPng), { recursive: true })

  const isolatedHome = options.homeDir ?? path.join(path.dirname(outPng), "home")
  const isolatedState = options.xdgStateHome ?? path.join(isolatedHome, ".local/state")
  await mkdir(isolatedHome, { recursive: true })
  await mkdir(isolatedState, { recursive: true })

  if (options.seedState) {
    await seedDesktopState(isolatedState, options.seedState)
  }

  const frames = options.frames ?? 12
  const args: string[] = ["--headless-render", outPng, "--frames", String(frames)]

  if (options.show) {
    args.push("--show", options.show)
  }
  if (options.steps && options.steps.length > 0) {
    args.push("--steps", ...options.steps)
  }

  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    HOME: isolatedHome,
    XDG_STATE_HOME: isolatedState,
    ...(options.gatewayUrl ? { BWF_GATEWAY_URL: options.gatewayUrl } : null),
    ...(options.daemonUrl ? { BWF_DAEMON_URL: options.daemonUrl } : null),
    ...(options.authUrl ? { BWF_AUTH_URL: options.authUrl } : null),
    ...(options.extraEnv ?? {}),
  }

  const startedAt = Date.now()
  const proc = Bun.spawn([binPath, ...args], {
    cwd: DESKTOP_CWD,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })

  const timeoutMs = options.timeoutMs ?? 30_000
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, timeoutMs)

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)

  if (timedOut) {
    throw new Error(`Desktop headless run timed out after ${timeoutMs}ms (args: ${args.join(" ")})`)
  }

  const pngCheck = exitCode === 0 ? await verifyPngFile(outPng) : { valid: false, bytes: 0 }
  return {
    exitCode,
    stdout,
    stderr,
    outPng,
    pngBytes: pngCheck.bytes,
    pngValid: pngCheck.valid,
    durationMs: Date.now() - startedAt,
  }
}
