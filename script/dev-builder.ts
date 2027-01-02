#!/usr/bin/env bun
// Fast, incremental macOS `dev`-channel builder & publisher (tied to `main`).
// Subscribes to BraidGateDO `/watch` (`main_advanced`), rebuilds ONLY changed components in an
// isolated repo cache, signs locally with Developer ID (no DMG/notarization wait), uploads only
// changed gzipped blobs to R2 (`downloads.buildwithfriends.dev/mac/dev/blobs/<sha256>.gz`), and
// publishes `mac/dev.json` so `dev`-channel desktop apps download & auto-restart in seconds.
//
// Usage:
//   bun script/dev-builder.ts --once [--repo <path>] [--install-app] [--skip-upload] [--skip-sign]
//   bun script/dev-builder.ts --watch [--url <ws-url>] [--token <token>] [--repo <path>]
//   bun script/dev-builder.ts --install-agent
//
// `--install-agent` takes these from its environment and writes them to the LaunchAgent:
//   BWF_DOWNLOADS_DOMAIN, BWF_DOWNLOADS_BUCKET   where builds are published
//   BWF_SIGNING_OWNER                            whose vault holds the APPLE_SIGN_* secrets
//   TERCES_CONFIG                                sign-in file of an account with a `reveal` grant on them
import { $ } from "bun"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { appendFile, chmod, cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { prepareAppleSigning } from "./apple-signing.ts"
import type { AppleSigningContext } from "./apple-signing.ts"

function openWatchSocket(url: string, headers: Record<string, string>): WebSocket {
  return Object.keys(headers).length > 0 ? new WebSocket(url, { headers }) : new WebSocket(url)
}

const APP_NAME = "bwf dev"
const BUNDLE_NAME = `${APP_NAME}.app`
const BUNDLE_ID = "com.builtbyfriends.desktop.dev"
const INNER_BIN = "bwf-desktop"
const DAEMON_BIN = "bwf-daemon"
const VOICE_BIN = "voice-helper"
const TRANSCRIBE_BIN = "transcribe-helper"
const MIN_MACOS = "15.0"
// The history started over on 2027-01-01, and dev apps from before it are at most build 7760 and only take a higher one.
const BUILD_NUMBER_BASE = 10_000

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

const DEFAULT_WATCH_URL = "wss://braid-gate.buildwithfriends.dev/watch"
const DEFAULT_RELEASE_NOTIFY_URL = "https://braid-gate.buildwithfriends.dev/releases/notify"
const REPO_URL = "git@github.com:builtbyfriends/buildwithfriends.git"
const LAUNCH_AGENT_LABEL = "dev.buildwithfriends.dev-builder"
const AGENT_SETTINGS = ["BWF_DOWNLOADS_DOMAIN", "BWF_DOWNLOADS_BUCKET", "BWF_SIGNING_OWNER", "TERCES_CONFIG"] as const
const SIGNING_SECRETS = ["APPLE_SIGN_IDENTITY", "APPLE_SIGN_CERT_P12_BASE64", "APPLE_SIGN_CERT_PASSWORD"] as const
const INSTALLED_BUILDER = "dev-builder.js"
const INSTALLED_TERCES = "terces.js"

const STATE_ROOT = join(homedir(), ".local", "state", "buildwithfriends", "dev-builder")
const LOCK_DIR = join(STATE_ROOT, "build.lock")
const CACHE_JSON = join(STATE_ROOT, "cache.json")
const METRICS_JSONL = join(STATE_ROOT, "metrics.jsonl")
const BASE_APP_DIR = join(STATE_ROOT, "base", BUNDLE_NAME)
const ISOLATED_REPO = join(STATE_ROOT, "repo")
const LOG_DIR = join(STATE_ROOT, "logs")
const AXIOM_DATASET = process.env.AXIOM_DATASET ?? "bwf-prod-logs"
const AXIOM_API_URL = (process.env.AXIOM_API_URL ?? "https://api.axiom.co").replace(/\/+$/, "")
const AXIOM_TOKEN_PATH = join(homedir(), ".config", "bwf", "axiom-token")
const BWF_CREDS_PATH = join(homedir(), ".config", "bwf", "credentials.json")
const GATEWAY_URL = (process.env.BWF_GATEWAY_URL ?? "https://app.bwf.chat").replace(/\/+$/, "")

const LAUNCHER_SOURCE = `
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
  (void)argc;
  uint32_t size = 0;
  _NSGetExecutablePath(NULL, &size);
  char *raw = malloc(size);
  if (!raw || _NSGetExecutablePath(raw, &size) != 0) return 1;

  char resolved[PATH_MAX];
  if (!realpath(raw, resolved)) {
    free(raw);
    return 1;
  }
  free(raw);

  char *slash = strrchr(resolved, '/');
  if (!slash) return 1;
  *slash = '\\0';

  char bin[PATH_MAX];
  if (snprintf(bin, sizeof(bin), "%s/${INNER_BIN}", resolved) >= (int)sizeof(bin)) return 1;

  slash = strrchr(resolved, '/');
  if (!slash) return 1;
  *slash = '\\0';

  char resources[PATH_MAX];
  if (snprintf(resources, sizeof(resources), "%s/Resources/desktop", resolved) >= (int)sizeof(resources)) return 1;

  if (chdir(resources) != 0) return 1;
  execv(bin, argv);
  perror("execv");
  return 127;
}
`

const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
`

type BuilderCache = {
  components: Record<string, string>
  uploadedBlobs: string[]
  lastPublishedSha?: string
}

type OverlayFileEntry = {
  path: string
  sha256: string
  size: number
  mode: string
  url: string
}

type DevManifest = {
  channel: "dev"
  version: string
  build_number: string
  sha: string
  published_at: string
  files: OverlayFileEntry[]
}

type BuildTelemetryEvent = {
  _time: string
  event: "system.release.build"
  service: "dev-builder"
  channel: "dev"
  trigger: string
  host: string
  sha: string
  build_number: string
  version: string
  outcome: "ok" | "error" | "skipped"
  rebuilt: string[]
  uploaded_blobs: number
  uploaded_bytes: number
  compile_ms: number
  sign_ms: number
  storage_check_ms: number
  upload_ms: number
  total_ms: number
  error?: string
}

function loadAxiomToken(): string {
  const fromEnv = (process.env.AXIOM_API_TOKEN ?? "").trim()
  if (fromEnv) return fromEnv
  if (existsSync(AXIOM_TOKEN_PATH)) return readFileSync(AXIOM_TOKEN_PATH, "utf8").trim()
  return ""
}

async function notifyReleasePush(opts: {
  channel: string
  version: string
  build_number: string
  sha: string
  url: string
}): Promise<void> {
  const token = loadBraidToken()
  if (!token) return
  const notifyUrl = process.env.BWF_RELEASE_NOTIFY_URL ?? DEFAULT_RELEASE_NOTIFY_URL
  try {
    const res = await fetch(notifyUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(opts),
    })
    if (res.ok) {
      const raw: unknown = await res.json().catch(() => ({}))
      const delivered =
        typeof raw === "object" && raw !== null && "delivered" in raw && typeof raw.delivered === "number"
          ? raw.delivered
          : 0
      console.log(`[dev-builder] pushed release.published to ${delivered} connected client(s)`)
    } else {
      console.warn(`[dev-builder] release notify failed (${res.status})`)
    }
  } catch (err: unknown) {
    console.warn("[dev-builder] release notify error:", err instanceof Error ? err.message : String(err))
  }
}

function loadBwfAccessToken(): string {
  const fromEnv = (process.env.BWF_ACCESS_TOKEN ?? "").trim()
  if (fromEnv) return fromEnv
  try {
    if (existsSync(BWF_CREDS_PATH)) {
      const raw: unknown = JSON.parse(readFileSync(BWF_CREDS_PATH, "utf8"))
      if (typeof raw === "object" && raw !== null && "token" in raw && typeof raw.token === "string") {
        return raw.token.trim()
      }
    }
  } catch {
    // Ignore unreadable credentials file.
  }
  return ""
}

async function emitBuildTelemetry(event: BuildTelemetryEvent, annotate: boolean): Promise<void> {
  await mkdir(STATE_ROOT, { recursive: true })
  await appendFile(METRICS_JSONL, `${JSON.stringify(event)}\n`).catch(() => {})

  // Primary path: ship through BWF Edge Gateway POST /api/telemetry -> Axiom bwf-prod-logs
  // (reuses the gateway's bwf-prod-ingest secret without needing a separate Axiom ingest token).
  const bwfToken = loadBwfAccessToken()
  if (bwfToken) {
    try {
      const batch = {
        schema_version: 1,
        session_id: `dev_builder_${hostname()}`,
        build_version: event.version,
        build_commit: event.sha.slice(0, 12),
        platform: "macos-arm64",
        events: [
          {
            name: "system.release.build",
            ts_ms: Date.now(),
            duration_ms: event.total_ms,
            severity: event.outcome === "error" ? "error" : "info",
            outcome: event.outcome === "error" ? "error" : "ok",
            attrs: {
              channel: event.channel,
              trigger: event.trigger,
              host: event.host,
              sha: event.sha.slice(0, 12),
              build_number: event.build_number,
              rebuilt: event.rebuilt.join(",") || "none",
              uploaded_blobs: event.uploaded_blobs,
              uploaded_bytes: event.uploaded_bytes,
              compile_ms: event.compile_ms,
              sign_ms: event.sign_ms,
              storage_check_ms: event.storage_check_ms,
              upload_ms: event.upload_ms,
              total_ms: event.total_ms,
            },
          },
        ],
      }
      const res = await fetch(`${GATEWAY_URL}/api/telemetry`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bwfToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(batch),
      })
      if (res.ok) {
        console.log(`[dev-builder] shipped system.release.build to Axiom via ${GATEWAY_URL}/api/telemetry`)
      } else {
        console.warn(`[dev-builder] gateway telemetry failed (${res.status}): ${(await res.text()).slice(0, 200)}`)
      }
    } catch (err: unknown) {
      console.warn("[dev-builder] gateway telemetry error:", err instanceof Error ? err.message : String(err))
    }
  }

  // Optional direct Axiom release annotation when an Axiom API token with annotations:create is configured.
  const token = loadAxiomToken()
  if (!token || !annotate || event.outcome !== "ok") return
  try {
    const shortSha = event.sha.slice(0, 9)
    const startTime = new Date(Date.now() - event.total_ms).toISOString()
    const endTime = event._time
    const annRes = await fetch(`${AXIOM_API_URL}/v2/annotations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        datasets: [AXIOM_DATASET, "bwf-prod-traces"],
        type: "desktop-release",
        title: `bwf-desktop-dev@${shortSha}`,
        time: startTime,
        endTime,
        url: `https://github.com/builtbyfriends/buildwithfriends/commit/${shortSha}`,
        description: `dev #${event.build_number} (${event.total_ms}ms, rebuilt: ${event.rebuilt.join(",") || "none"}, blobs: ${event.uploaded_blobs})`,
      }),
    })
    if (!annRes.ok && annRes.status !== 403) {
      console.warn(`[dev-builder] axiom annotate failed (${annRes.status})`)
    }
  } catch (err: unknown) {
    console.warn("[dev-builder] axiom annotate error:", err instanceof Error ? err.message : String(err))
  }
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

async function fileSha256(filePath: string): Promise<string> {
  const bytes = new Uint8Array(await Bun.file(filePath).arrayBuffer())
  return sha256Hex(bytes)
}

async function loadCache(): Promise<BuilderCache> {
  try {
    if (existsSync(CACHE_JSON)) {
      const raw: unknown = await Bun.file(CACHE_JSON).json()
      if (typeof raw === "object" && raw !== null) {
        const components: Record<string, string> = {}
        if ("components" in raw && typeof raw.components === "object" && raw.components !== null) {
          for (const [k, v] of Object.entries(raw.components)) {
            if (typeof v === "string") components[k] = v
          }
        }
        const uploadedBlobs: string[] = []
        if ("uploadedBlobs" in raw && Array.isArray(raw.uploadedBlobs)) {
          for (const item of raw.uploadedBlobs) {
            if (typeof item === "string") uploadedBlobs.push(item)
          }
        }
        const lastPublishedSha =
          "lastPublishedSha" in raw && typeof raw.lastPublishedSha === "string" ? raw.lastPublishedSha : undefined
        return { components, uploadedBlobs, lastPublishedSha }
      }
    }
  } catch {
    // Ignore corrupt cache and rebuild cleanly.
  }
  return { components: {}, uploadedBlobs: [] }
}

async function saveCache(cache: BuilderCache): Promise<void> {
  await mkdir(STATE_ROOT, { recursive: true })
  // Keep uploadedBlobs bounded so cache.json stays tiny.
  const trimmed: BuilderCache = {
    components: cache.components,
    uploadedBlobs: cache.uploadedBlobs.slice(-4000),
    lastPublishedSha: cache.lastPublishedSha,
  }
  await Bun.write(CACHE_JSON, `${JSON.stringify(trimmed, null, 2)}\n`)
}

async function resolveBin(name: string, fallbacks: string[]): Promise<string> {
  const fromPath = Bun.which(name)
  if (fromPath) return fromPath
  for (const fb of fallbacks) {
    if (existsSync(fb)) return fb
  }
  throw new Error(`${name} not found on PATH or fallbacks (${fallbacks.join(", ")})`)
}

function cfOAuthEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.CLOUDFLARE_API_TOKEN
  return env
}

async function run(label: string, command: ReturnType<typeof $>): Promise<void> {
  const result = await command.nothrow()
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    const stdout = result.stdout.toString().trim()
    throw new Error(`${label} failed: ${stderr || stdout || `exit ${result.exitCode}`}`)
  }
}

async function gitTreeHash(repoDir: string, paths: string[]): Promise<string> {
  const parts: string[] = []
  for (const p of paths) {
    const res = await $`git rev-parse HEAD:${p}`.cwd(repoDir).quiet().nothrow()
    parts.push(`${p}=${res.exitCode === 0 ? res.stdout.toString().trim() : "missing"}`)
  }
  // Also include dirty diff hash when building from an explicit local repo (--once --repo)
  const diffRes = await $`git diff HEAD -- ${paths}`.cwd(repoDir).quiet().nothrow()
  if (diffRes.exitCode === 0 && diffRes.stdout.length > 0) {
    parts.push(`dirty=${sha256Hex(diffRes.stdout)}`)
  }
  return sha256Hex(parts.join("\n"))
}

function buildInfoPlist(version: string, buildNumber: string, sha: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>${APP_NAME}</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${buildNumber}</string>
  <key>BWFUpdateChannel</key><string>dev</string>
  <key>BWFCommitSha</key><string>${sha}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>${MIN_MACOS}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Build with Friends uses the microphone when you dictate prompts or join voice sessions.</string>
</dict>
</plist>
`
}

async function buildIcns(iconPng: string, outPath: string, workDir: string): Promise<void> {
  if (!existsSync(iconPng)) return
  const iconset = join(workDir, "icon.iconset")
  await rm(iconset, { recursive: true, force: true })
  await mkdir(iconset, { recursive: true })
  const sizes: [string, number][] = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
  ]
  await Promise.all(
    sizes.map(([name, size]) =>
      run(`Resize ${name}`, $`/usr/bin/sips -z ${size} ${size} ${iconPng} --out ${join(iconset, name)}`.quiet()),
    ),
  )
  await run("Generate icon.icns", $`/usr/bin/iconutil -c icns ${iconset} -o ${outPath}`.quiet())
}

async function walkFiles(rootDir: string, current = rootDir): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(rootDir, full)))
    } else if (entry.isFile()) {
      out.push(relative(rootDir, full))
    }
  }
  return out.sort()
}

async function signAppFast(appPath: string, signing: AppleSigningContext, rebuilt: Set<string>): Promise<void> {
  const macos = join(appPath, "Contents", "MacOS")
  const signOne = (target: string, identifier?: string) => {
    const args = [
      "--force",
      "--timestamp",
      "--options",
      "runtime",
      "--entitlements",
      signing.entitlements,
      "--keychain",
      signing.keychain,
      "--sign",
      signing.identity,
    ]
    if (identifier) args.push("--identifier", identifier)
    args.push(target)
    return run(`Sign ${target}`, $`/usr/bin/codesign ${args}`.quiet())
  }
  // Only re-sign helper/inner binaries that were rebuilt (or all if rebuilt is empty), sequentially
  // before signing the outer bundle so codesign never sees a sibling *.cstemp file.
  if (rebuilt.has(DAEMON_BIN)) await signOne(join(macos, DAEMON_BIN))
  if (rebuilt.has(VOICE_BIN)) await signOne(join(macos, VOICE_BIN))
  if (rebuilt.has(TRANSCRIBE_BIN)) await signOne(join(macos, TRANSCRIBE_BIN))
  if (rebuilt.has(INNER_BIN)) await signOne(join(macos, INNER_BIN), BUNDLE_ID)
  if (rebuilt.has("launcher")) await signOne(join(macos, APP_NAME))
  await signOne(appPath)
  await run("Verify codesign", $`/usr/bin/codesign --verify --deep --strict ${appPath}`.quiet())
}

async function signWithEnv(appPath: string, rebuilt: Set<string>): Promise<void> {
  const workDir = join(STATE_ROOT, "work")
  await mkdir(workDir, { recursive: true })
  const signing = await prepareAppleSigning(workDir, ENTITLEMENTS)
  try {
    await signAppFast(appPath, signing, rebuilt)
  } finally {
    await signing.cleanup()
  }
}

function revealArgs(tercesCli: string, owner: string): string[] {
  return [
    process.execPath,
    tercesCli,
    "run",
    "--owner",
    owner,
    ...SIGNING_SECRETS.flatMap((n) => ["--reveal", n]),
    "--",
  ]
}

/**
 * Signs in a child process that `terces run --reveal` starts, so the certificate never reaches the watcher or the
 * compilers it runs. With the APPLE_SIGN_* values already in the environment, signs right here.
 */
async function signApp(appPath: string, rebuilt: string[]): Promise<void> {
  if (SIGNING_SECRETS.every((name) => process.env[name]?.trim())) return signWithEnv(appPath, new Set(rebuilt))
  const installed = join(import.meta.dir, INSTALLED_TERCES)
  const tercesCli = existsSync(installed) ? installed : resolve(import.meta.dir, "../packages/terces/src/cli.ts")
  const child = [process.execPath, import.meta.path, "--sign-app", appPath, "--rebuilt", rebuilt.join(",")]
  await run("Sign with the vault", $`${[...revealArgs(tercesCli, requireEnv("BWF_SIGNING_OWNER")), ...child]}`.quiet())
}

async function fetchPublishedSha(): Promise<string | undefined> {
  try {
    const res = await fetch(`https://${requireEnv("BWF_DOWNLOADS_DOMAIN")}/mac/dev.json`, {
      headers: { "cache-control": "no-cache" },
    })
    if (!res.ok) return undefined
    const raw: unknown = await res.json()
    if (typeof raw === "object" && raw !== null && "sha" in raw && typeof raw.sha === "string") {
      return raw.sha
    }
  } catch {
    return undefined
  }
  return undefined
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++
      if (idx >= items.length) break
      const item = items[idx]
      if (item === undefined) break
      results[idx] = await fn(item)
    }
  })
  await Promise.all(workers)
  return results
}

async function installLocally(appPath: string, destPath?: string): Promise<string> {
  const applicationsDir = join(homedir(), "Applications")
  await mkdir(applicationsDir, { recursive: true })
  const dest = destPath ?? join(applicationsDir, BUNDLE_NAME)
  const staged = `${dest}.new.${process.pid}`
  const backup = `${dest}.old.${process.pid}`

  await rm(staged, { recursive: true, force: true })
  const cpRes = await $`/bin/cp -cR ${appPath} ${staged}`.quiet().nothrow()
  if (cpRes.exitCode !== 0) {
    await run("Copy bundle to ~/Applications", $`/usr/bin/ditto ${appPath} ${staged}`.quiet())
  }

  const hadExisting = existsSync(dest)
  if (hadExisting) {
    await rm(backup, { recursive: true, force: true })
    await rename(dest, backup)
  }
  await rename(staged, dest)
  if (hadExisting) {
    await rm(backup, { recursive: true, force: true })
  }
  return dest
}

async function withBuildLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(STATE_ROOT, { recursive: true })
  const pidFile = join(LOCK_DIR, "pid")
  for (let i = 0; i < 600; i++) {
    try {
      await mkdir(LOCK_DIR)
      await Bun.write(pidFile, `${process.pid}\n`)
      break
    } catch {
      if (existsSync(pidFile)) {
        const holder = Number(readFileSync(pidFile, "utf8").trim())
        if (Number.isInteger(holder) && holder > 0) {
          try {
            process.kill(holder, 0)
          } catch {
            await rm(LOCK_DIR, { recursive: true, force: true })
            continue
          }
        }
      }
      await Bun.sleep(200)
    }
  }
  try {
    return await fn()
  } finally {
    await rm(LOCK_DIR, { recursive: true, force: true })
  }
}

async function buildAndPublish(opts: {
  repoDir: string
  skipUpload: boolean
  skipSign: boolean
  installApp: boolean
  force: boolean
  trigger?: string
  appDest?: string
}): Promise<{ sha: string; buildNumber: string; elapsedMs: number; rebuilt: string[]; uploadedCount: number }> {
  return withBuildLock(() => buildAndPublishLocked(opts))
}

async function buildAndPublishLocked(opts: {
  repoDir: string
  skipUpload: boolean
  skipSign: boolean
  installApp: boolean
  force: boolean
  trigger?: string
  appDest?: string
}): Promise<{ sha: string; buildNumber: string; elapsedMs: number; rebuilt: string[]; uploadedCount: number }> {
  const t0 = performance.now()
  const trigger = opts.trigger ?? "manual"
  const cache = await loadCache()
  const blood = await resolveBin("blood", [
    join(homedir(), ".local", "bin", "blood"),
    join(homedir(), ".blood", "bin", "blood"),
  ])
  const cargo = await resolveBin("cargo", [join(homedir(), ".cargo", "bin", "cargo")])
  const cf = opts.skipUpload ? "" : await resolveBin("cf", [join(homedir(), ".bun", "bin", "cf")])

  const sha = (await $`git rev-parse HEAD`.cwd(opts.repoDir).text()).trim()
  const shortSha = sha.slice(0, 9)
  const commits = Number((await $`git rev-list --count HEAD`.cwd(opts.repoDir).text()).trim())
  const buildNumber = String(BUILD_NUMBER_BASE + commits)
  const rawPkg: unknown = await Bun.file(join(opts.repoDir, "package.json")).json()
  const pkgVer =
    typeof rawPkg === "object" && rawPkg !== null && "version" in rawPkg && typeof rawPkg.version === "string"
      ? rawPkg.version
      : "0.0.0"
  const version = `${pkgVer}-dev.${shortSha}`

  const isDirty =
    (await $`git status --porcelain`.cwd(opts.repoDir).quiet().nothrow()).stdout.toString().trim().length > 0
  if (!opts.skipUpload && !opts.force && !isDirty) {
    const published = await fetchPublishedSha()
    if (published === sha) {
      console.log(`[dev-builder] ${shortSha} (#${buildNumber}) already published on R2; skipping`)
      return { sha, buildNumber, elapsedMs: Math.round(performance.now() - t0), rebuilt: [], uploadedCount: 0 }
    }
  }

  console.log(`[dev-builder] building ${version} (#${buildNumber})…`)

  const contents = join(BASE_APP_DIR, "Contents")
  const macos = join(contents, "MacOS")
  const resources = join(contents, "Resources")
  await mkdir(macos, { recursive: true })
  await mkdir(resources, { recursive: true })

  const desktopDir = join(opts.repoDir, "packages", "desktop")
  const daemonDir = join(opts.repoDir, "packages", "daemon")
  const voiceDir = join(opts.repoDir, "packages", "voice")
  const sevenDir = join(opts.repoDir, "packages", "seven")
  const workDir = join(STATE_ROOT, "work")
  await mkdir(workDir, { recursive: true })

  const [desktopHash, daemonHash, voiceHash, transcribeHash, assetsHash] = await Promise.all([
    gitTreeHash(opts.repoDir, [
      "packages/desktop",
      "packages/seven",
      "packages/i18n/blood",
      "workspace.blood",
      "package.lock",
    ]),
    gitTreeHash(opts.repoDir, ["packages/daemon", "workspace.blood", "package.lock"]),
    gitTreeHash(opts.repoDir, [
      "packages/voice/src",
      "packages/voice/client",
      "packages/voice/call",
      "packages/voice/package.blood",
      "workspace.blood",
      "package.lock",
    ]),
    gitTreeHash(opts.repoDir, ["packages/voice/transcribe"]),
    gitTreeHash(opts.repoDir, [
      "packages/desktop/assets",
      "packages/seven/fonts",
      "packages/seven/shaders",
      ".github/assets/bwf-icon-dev.png",
      ".github/assets/bwf-icon.png",
    ]),
  ])
  const launcherHash = sha256Hex(LAUNCHER_SOURCE)

  const needsDesktop = opts.force || cache.components.desktop !== desktopHash || !existsSync(join(macos, INNER_BIN))
  const needsDaemon = opts.force || cache.components.daemon !== daemonHash || !existsSync(join(macos, DAEMON_BIN))
  const needsVoice = opts.force || cache.components.voice !== voiceHash || !existsSync(join(macos, VOICE_BIN))
  const needsTranscribe =
    opts.force || cache.components.transcribe !== transcribeHash || !existsSync(join(macos, TRANSCRIBE_BIN))
  const needsAssets = opts.force || cache.components.assets !== assetsHash || !existsSync(join(resources, "icon.icns"))
  const needsLauncher = opts.force || cache.components.launcher !== launcherHash || !existsSync(join(macos, APP_NAME))

  const rebuilt: string[] = []
  const buildTasks: Promise<void>[] = []

  if (needsDesktop) {
    rebuilt.push("bwf-desktop")
    buildTasks.push(
      run(
        "Build bwf-desktop",
        $`${blood} build desktop.main --release -o ${join(macos, INNER_BIN)}`.cwd(desktopDir),
      ).then(() => {
        cache.components.desktop = desktopHash
      }),
    )
  }
  if (needsDaemon) {
    rebuilt.push("bwf-daemon")
    buildTasks.push(
      run(
        "Build bwf-daemon",
        $`${blood} build daemon.main --release -o ${join(macos, DAEMON_BIN)}`.cwd(daemonDir),
      ).then(() => {
        cache.components.daemon = daemonHash
      }),
    )
  }
  if (needsVoice) {
    rebuilt.push("voice-helper")
    buildTasks.push(
      (async () => {
        await run(
          "Build voice libs",
          $`bash ${join(voiceDir, "client", "tools", "build-libs.sh")}`.cwd(join(voiceDir, "client")),
        )
        await run(
          "Build voice-helper",
          $`${blood} build voice.call.main --release -o ${join(macos, VOICE_BIN)}`.cwd(join(voiceDir, "call")),
        )
        cache.components.voice = voiceHash
      })(),
    )
  }
  if (needsTranscribe) {
    rebuilt.push("transcribe-helper")
    buildTasks.push(
      (async () => {
        const transcribeDir = join(voiceDir, "transcribe")
        await run("Fetch transcribe libs", $`bash ${join(transcribeDir, "tools", "build-libs.sh")}`.cwd(transcribeDir))
        await run(
          "Build transcribe-helper",
          $`${cargo} build --release`.cwd(transcribeDir).env({ ...process.env, MACOSX_DEPLOYMENT_TARGET: MIN_MACOS }),
        )
        await cp(join(transcribeDir, "target", "release", TRANSCRIBE_BIN), join(macos, TRANSCRIBE_BIN))
        cache.components.transcribe = transcribeHash
      })(),
    )
  }
  if (needsLauncher) {
    rebuilt.push("launcher")
    buildTasks.push(
      (async () => {
        const launcherC = join(workDir, "launcher.c")
        await Bun.write(launcherC, LAUNCHER_SOURCE)
        await run(
          "Compile launcher",
          $`/usr/bin/clang -O2 -arch arm64 -mmacosx-version-min=${MIN_MACOS} -o ${join(macos, APP_NAME)} ${launcherC}`,
        )
        cache.components.launcher = launcherHash
      })(),
    )
  }
  if (needsAssets) {
    rebuilt.push("assets")
    buildTasks.push(
      (async () => {
        await rm(join(resources, "desktop"), { recursive: true, force: true })
        await rm(join(resources, "seven"), { recursive: true, force: true })
        await cp(join(desktopDir, "assets"), join(resources, "desktop", "assets"), { recursive: true })
        await cp(join(sevenDir, "fonts"), join(resources, "seven", "fonts"), { recursive: true })
        await cp(join(sevenDir, "shaders"), join(resources, "seven", "shaders"), { recursive: true })
        const devIcon = join(opts.repoDir, ".github", "assets", "bwf-icon-dev.png")
        const iconPath = existsSync(devIcon) ? devIcon : join(opts.repoDir, ".github", "assets", "bwf-icon.png")
        await buildIcns(iconPath, join(resources, "icon.icns"), workDir)
        cache.components.assets = assetsHash
      })(),
    )
  }

  await Promise.all(buildTasks)
  await Bun.write(join(contents, "Info.plist"), buildInfoPlist(version, buildNumber, sha))

  const compileMs = Math.round(performance.now() - t0)
  console.log(`[dev-builder] compiled [${rebuilt.join(", ") || "none (cached)"}] in ${compileMs}ms`)

  const tSign0 = performance.now()
  if (!opts.skipSign) {
    await signApp(BASE_APP_DIR, rebuilt)
  }
  const signMs = Math.round(performance.now() - tSign0)

  const tCheck0 = performance.now()
  await run(
    "Check desktop storage",
    $`${join(macos, INNER_BIN)} --check-storage`.cwd(join(resources, "desktop")).quiet(),
  )
  const storageCheckMs = Math.round(performance.now() - tCheck0)

  const relPaths = await walkFiles(BASE_APP_DIR)
  const fileEntries = await mapWithConcurrency(relPaths, 12, async (relPath): Promise<OverlayFileEntry> => {
    const abs = join(BASE_APP_DIR, relPath)
    const [hash, st] = await Promise.all([fileSha256(abs), stat(abs)])
    const executable = (st.mode & 0o111) !== 0
    return {
      path: relPath,
      sha256: hash,
      size: st.size,
      mode: executable ? "755" : "644",
      url: `https://${requireEnv("BWF_DOWNLOADS_DOMAIN")}/mac/dev/blobs/${hash}.gz`,
    }
  })

  const manifest: DevManifest = {
    channel: "dev",
    version,
    build_number: buildNumber,
    sha,
    published_at: new Date().toISOString(),
    files: fileEntries,
  }
  const manifestPath = join(workDir, "dev.json")
  await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  let uploadedCount = 0
  let uploadedBytes = 0
  const tUp0 = performance.now()
  if (!opts.skipUpload) {
    const env = cfOAuthEnv()
    const known = new Set(cache.uploadedBlobs)
    const uniqueBlobs = new Map<string, OverlayFileEntry>()
    for (const entry of fileEntries) {
      if (!known.has(entry.sha256) && !uniqueBlobs.has(entry.sha256)) {
        uniqueBlobs.set(entry.sha256, entry)
      }
    }

    const toUpload = Array.from(uniqueBlobs.values())
    const gzDir = join(workDir, "gz")
    await mkdir(gzDir, { recursive: true })

    await mapWithConcurrency(toUpload, 6, async (entry) => {
      const src = join(BASE_APP_DIR, entry.path)
      const gzPath = join(gzDir, `${entry.sha256}.gz`)
      await run(`gzip ${entry.path}`, $`/bin/sh -c '/usr/bin/gzip -c -6 "$1" > "$2"' _ ${src} ${gzPath}`.quiet())
      const gzStat = await stat(gzPath)
      const key = `mac/dev/blobs/${entry.sha256}.gz`
      await run(
        `Upload ${key}`,
        $`${cf} r2 objects put ${key} --bucket-name ${requireEnv("BWF_DOWNLOADS_BUCKET")} --file ${gzPath} --content-type application/gzip --quiet`
          .env(env)
          .quiet(),
      )
      await rm(gzPath, { force: true })
      cache.uploadedBlobs.push(entry.sha256)
      uploadedCount += 1
      uploadedBytes += gzStat.size
    })

    await run(
      "Upload mac/dev.json",
      $`${cf} r2 objects put mac/dev.json --bucket-name ${requireEnv("BWF_DOWNLOADS_BUCKET")} --file ${manifestPath} --content-type application/json --quiet`
        .env(env)
        .quiet(),
    )
    cache.lastPublishedSha = sha
    await notifyReleasePush({
      channel: "dev",
      version,
      build_number: buildNumber,
      sha,
      url: `https://${requireEnv("BWF_DOWNLOADS_DOMAIN")}/mac/dev.json`,
    })
  }
  const uploadMs = Math.round(performance.now() - tUp0)

  await saveCache(cache)

  if (opts.installApp) {
    const installed = await installLocally(BASE_APP_DIR, opts.appDest)
    console.log(`[dev-builder] installed ${installed}`)
  }

  const elapsedMs = Math.round(performance.now() - t0)
  console.log(
    `[dev-builder] ${opts.skipUpload ? "built" : "published"} ${version} (#${buildNumber}) in ${(elapsedMs / 1000).toFixed(2)}s (compile=${compileMs}ms sign=${signMs}ms check=${storageCheckMs}ms upload=${uploadMs}ms rebuilt=[${rebuilt.join(",") || "none"}] blobs=${uploadedCount} bytes=${uploadedBytes})`,
  )
  await emitBuildTelemetry(
    {
      _time: new Date().toISOString(),
      event: "system.release.build",
      service: "dev-builder",
      channel: "dev",
      trigger,
      host: hostname(),
      sha,
      build_number: buildNumber,
      version,
      outcome: "ok",
      rebuilt,
      uploaded_blobs: uploadedCount,
      uploaded_bytes: uploadedBytes,
      compile_ms: compileMs,
      sign_ms: signMs,
      storage_check_ms: storageCheckMs,
      upload_ms: uploadMs,
      total_ms: elapsedMs,
    },
    !opts.skipUpload,
  )
  return { sha, buildNumber, elapsedMs, rebuilt, uploadedCount }
}

async function ensureIsolatedRepo(seedRepo?: string): Promise<string> {
  if (!existsSync(join(ISOLATED_REPO, ".git"))) {
    await mkdir(dirname(ISOLATED_REPO), { recursive: true })
    const source = seedRepo && existsSync(join(seedRepo, ".git")) ? seedRepo : REPO_URL
    console.log(`[dev-builder] cloning isolated builder repo from ${source}…`)
    await run("Clone builder repo", $`git clone --branch main --single-branch ${source} ${ISOLATED_REPO}`)
    if (source !== REPO_URL) {
      await run("Set origin URL", $`git remote set-url origin ${REPO_URL}`.cwd(ISOLATED_REPO))
    }
  }
  await run("Fetch origin/main", $`git fetch origin main`.cwd(ISOLATED_REPO).quiet())
  await run("Reset to origin/main", $`git reset --hard origin/main`.cwd(ISOLATED_REPO).quiet())
  return ISOLATED_REPO
}

function loadBraidToken(explicit?: string): string {
  const fromArg = explicit?.trim()
  if (fromArg) return fromArg
  const fromEnv = (process.env.BRAID_AUTH_TOKEN ?? process.env.BRAID_AUTH ?? "").trim()
  if (fromEnv) return fromEnv
  const tokenPath = resolve(homedir(), ".config/bwf/braid-token")
  if (existsSync(tokenPath)) return readFileSync(tokenPath, "utf8").trim()
  return ""
}

async function runWatchLoop(opts: {
  wsUrl: string
  token: string
  seedRepo?: string
  skipUpload: boolean
  skipSign: boolean
}): Promise<void> {
  let pendingSha: string | undefined
  let building = false
  let lastBuiltSha = ""

  const triggerBuild = async (reason: string, hintedSha?: string) => {
    if (hintedSha && hintedSha === lastBuiltSha) return
    pendingSha = hintedSha ?? "HEAD"
    if (building) {
      console.log(`[dev-builder] coalescing ${reason} (${pendingSha.slice(0, 9)}) behind active build`)
      return
    }
    building = true
    try {
      while (pendingSha !== undefined) {
        const target = pendingSha
        pendingSha = undefined
        console.log(`[dev-builder] triggered by ${reason} (${target.slice(0, 9)})`)
        const repoDir = await ensureIsolatedRepo(opts.seedRepo)
        const headSha = (await $`git rev-parse HEAD`.cwd(repoDir).text()).trim()
        if (headSha === lastBuiltSha) continue
        const res = await buildAndPublish({
          repoDir,
          skipUpload: opts.skipUpload,
          skipSign: opts.skipSign,
          installApp: false,
          force: false,
          trigger: reason,
        })
        lastBuiltSha = res.sha
      }
    } catch (err: unknown) {
      console.error("[dev-builder] build error:", err)
    } finally {
      building = false
    }
  }

  // Initial sync on startup.
  void triggerBuild("startup")

  // Fallback git ls-remote poll every 30s in case WS drops or no BRAID_AUTH_TOKEN is configured.
  setInterval(() => {
    void (async () => {
      const res = await $`git ls-remote ${REPO_URL} refs/heads/main`.quiet().nothrow()
      if (res.exitCode !== 0) return
      const remoteSha = res.stdout.toString().trim().split(/\s+/)[0]
      if (remoteSha && remoteSha !== lastBuiltSha) {
        void triggerBuild("ls-remote", remoteSha)
      }
    })()
  }, 30_000)

  const connect = (attempt: number) => {
    const headers: Record<string, string> = opts.token ? { Authorization: `Bearer ${opts.token}` } : {}
    console.log(`[dev-builder] connecting to ${opts.wsUrl}`)
    const ws = openWatchSocket(opts.wsUrl, headers)
    let pingTimer: ReturnType<typeof setInterval> | undefined

    ws.addEventListener("open", () => {
      console.log("[dev-builder] connected to BraidGateDO /watch")
      attempt = 0
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send("ping")
      }, 30_000)
    })

    ws.addEventListener("message", (evt) => {
      const raw = typeof evt.data === "string" ? evt.data : ""
      if (!raw || raw === "pong") return
      try {
        const parsed: unknown = JSON.parse(raw)
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "type" in parsed &&
          parsed.type === "main_advanced" &&
          "sha" in parsed &&
          typeof parsed.sha === "string"
        ) {
          void triggerBuild("main_advanced", parsed.sha)
        }
      } catch {
        // Ignore non-JSON frames.
      }
    })

    ws.addEventListener("close", (evt) => {
      if (pingTimer) clearInterval(pingTimer)
      const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))
      console.log(`[dev-builder] WS closed (${evt.code}); reconnecting in ${delayMs}ms`)
      setTimeout(() => connect(attempt + 1), delayMs)
    })

    ws.addEventListener("error", (err) => {
      console.error("[dev-builder] WS error:", err)
    })
  }

  connect(0)
}

/** Bundles `entry` and everything it imports into one file, so the job doesn't depend on a checkout. */
async function bundle(entry: string, outFile: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    outdir: dirname(outFile),
    naming: basename(outFile),
  })
  if (!built.success) throw new Error(`Bundling ${entry} failed: ${built.logs.join("\n")}`)
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/** Prepares and checks everything beside the running job, and replaces it only when the new one can start and sign. */
async function installAgent(): Promise<void> {
  const settings = AGENT_SETTINGS.map((name) => {
    const value = requireEnv(name)
    // launchd starts the job in "/", so a relative path would point somewhere else.
    return [name, name === "TERCES_CONFIG" ? resolve(value) : value] as const
  })
  const signInFile = resolve(requireEnv("TERCES_CONFIG"))
  if (!existsSync(signInFile)) throw new Error(`TERCES_CONFIG: there is no vault sign-in file at ${signInFile}`)
  await mkdir(STATE_ROOT, { recursive: true })
  const staged = join(STATE_ROOT, `install.${process.pid}`)
  try {
    await bundle(resolve(import.meta.dir, "dev-builder.ts"), join(staged, INSTALLED_BUILDER))
    await bundle(resolve(import.meta.dir, "../packages/terces/src/cli.ts"), join(staged, INSTALLED_TERCES))
    await run("Start the installed builder", $`${process.execPath} ${join(staged, INSTALLED_BUILDER)} --help`.quiet())
    const reveal = revealArgs(join(staged, INSTALLED_TERCES), requireEnv("BWF_SIGNING_OWNER"))
    await run("Read the signing secrets from the vault", $`${[...reveal, "/usr/bin/true"]}`.quiet())
    for (const name of [INSTALLED_TERCES, INSTALLED_BUILDER]) {
      await rename(join(staged, name), join(STATE_ROOT, name))
    }
  } finally {
    await rm(staged, { recursive: true, force: true })
  }
  await installLaunchAgent(join(STATE_ROOT, INSTALLED_BUILDER), settings)
}

async function installLaunchAgent(scriptPath: string, settings: readonly (readonly [string, string])[]): Promise<void> {
  await mkdir(LOG_DIR, { recursive: true })
  const token = (process.env.AXIOM_API_TOKEN ?? "").trim()
  if (token && !existsSync(AXIOM_TOKEN_PATH)) {
    await mkdir(dirname(AXIOM_TOKEN_PATH), { recursive: true })
    await Bun.write(AXIOM_TOKEN_PATH, `${token}\n`)
    await chmod(AXIOM_TOKEN_PATH, 0o600)
    console.log(`[dev-builder] saved Axiom ingest token to ${AXIOM_TOKEN_PATH} (0600)`)
  }
  const bunBin = await resolveBin("bun", [join(homedir(), ".bun", "bin", "bun")])
  const nodeBin = Bun.which("node")
  const plistDir = join(homedir(), "Library", "LaunchAgents")
  await mkdir(plistDir, { recursive: true })
  const plistPath = join(plistDir, `${LAUNCH_AGENT_LABEL}.plist`)
  const pathParts = [
    ...(nodeBin ? [dirname(nodeBin)] : []),
    join(homedir(), ".bun", "bin"),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".blood", "bin"),
    join(homedir(), ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]
  const pathEnv = pathParts.join(":")

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bunBin}</string>
    <string>${scriptPath}</string>
    <string>--watch</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${pathEnv}</string>
    <key>HOME</key><string>${homedir()}</string>
${settings.map(([name, value]) => `    <key>${name}</key><string>${escapeXml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(LOG_DIR, "stdout.log")}</string>
  <key>StandardErrorPath</key><string>${join(LOG_DIR, "stderr.log")}</string>
</dict>
</plist>
`
  await Bun.write(plistPath, plist)
  const uid = process.getuid?.() ?? 501
  await $`launchctl bootout gui/${uid}/${LAUNCH_AGENT_LABEL}`.quiet().nothrow()
  await Bun.sleep(400)
  await run("Load dev-builder LaunchAgent", $`launchctl bootstrap gui/${uid} ${plistPath}`)
  console.log(`[dev-builder] installed & started ${LAUNCH_AGENT_LABEL} (${plistPath})`)
  console.log(`[dev-builder] logs: ${join(LOG_DIR, "stdout.log")}`)
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("edge-builder currently supports macOS (arm64)")
  }
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      once: { type: "boolean", default: false },
      watch: { type: "boolean", default: false },
      "install-agent": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      "sign-app": { type: "string" },
      rebuilt: { type: "string", default: "" },
      "install-app": { type: "boolean", default: false },
      "app-dest": { type: "string" },
      "skip-upload": { type: "boolean", default: false },
      "skip-sign": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      repo: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
    },
  })

  if (parsed.values.help) {
    console.log(
      "Usage: dev-builder --once | --watch | --install-agent (options are listed at the top of script/dev-builder.ts)",
    )
    return
  }

  if (parsed.values["install-agent"]) {
    await installAgent()
    return
  }

  if (parsed.values["sign-app"]) {
    await signWithEnv(resolve(parsed.values["sign-app"]), new Set(parsed.values.rebuilt.split(",").filter(Boolean)))
    return
  }

  if (parsed.values.once) {
    const repoDir = parsed.values.repo ? resolve(parsed.values.repo) : resolve(import.meta.dir, "..")
    await buildAndPublish({
      repoDir,
      skipUpload: parsed.values["skip-upload"],
      skipSign: parsed.values["skip-sign"],
      installApp: parsed.values["install-app"],
      appDest: parsed.values["app-dest"],
      force: parsed.values.force,
    })
    return
  }

  const wsUrl = parsed.values.url ?? process.env.BRAID_WATCH_URL ?? DEFAULT_WATCH_URL
  const token = loadBraidToken(parsed.values.token)
  await runWatchLoop({
    wsUrl,
    token,
    seedRepo: parsed.values.repo ? resolve(parsed.values.repo) : resolve(import.meta.dir, ".."),
    skipUpload: parsed.values["skip-upload"],
    skipSign: parsed.values["skip-sign"],
  })
}

if (import.meta.main) {
  await main().catch((err: unknown) => {
    console.error("[dev-builder] fatal:", err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
