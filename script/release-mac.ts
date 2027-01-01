#!/usr/bin/env bun
// Builds the Blood desktop app into a signed, notarized macOS .app, .dmg, and .zip,
// uploads the release artifacts to R2 and GitHub Releases, and optionally installs ~/Applications/Build with Friends.app.
import { $ } from "bun"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { prepareAppleNotaryArgs, prepareAppleSigning } from "./apple-signing.ts"
import type { AppleSigningContext } from "./apple-signing.ts"

const APP_NAME = "bwf"
const BUNDLE_NAME = `${APP_NAME}.app`
const BUNDLE_ID = "com.builtbyfriends.desktop"
const INNER_BIN = "bwf-desktop"
// The app looks for its local daemon, call, and transcription programs under these names, next to itself.
const DAEMON_BIN = "bwf-daemon"
const VOICE_BIN = "voice-helper"
const TRANSCRIBE_BIN = "transcribe-helper"
// What Blood builds for. The launcher and Info.plist have to agree with it.
const MIN_MACOS = "15.0"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

const ROOT_DIR = resolve(import.meta.dir, "..")
const DESKTOP_DIR = join(ROOT_DIR, "packages", "desktop")
const DAEMON_DIR = join(ROOT_DIR, "packages", "daemon")
const VOICE_DIR = join(ROOT_DIR, "packages", "voice")
const GLORB_DIR = join(ROOT_DIR, "packages", "glorb")
const SEVEN_DIR = join(ROOT_DIR, "packages", "seven")
const DIST_DIR = join(DESKTOP_DIR, "dist")
const ICON_PNG = join(ROOT_DIR, ".github", "assets", "bwf-icon.png")

// The app finds its files relative to CWD, which is packages/desktop in the repository. Contents/Resources
// has the same folders, and a tiny compiled Mach-O launcher chdirs to Contents/Resources/desktop before
// execv'ing the real binary so Finder/Spotlight launches work cleanly under macOS hardened runtime and notarization.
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

// The hardened runtime gives no sound from the microphone without this, also when the person allowed it.
const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
`

type NotaryArgs = string[]

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("release:mac can only run on macOS")
  }

  const args = new Set(process.argv.slice(2))
  const shouldInstall = args.has("--install")
  const skipSign = args.has("--no-sign")
  const skipNotarize = skipSign || args.has("--skip-notarize")
  const skipUpload = skipSign || args.has("--skip-upload")

  const rawPkg: unknown = await Bun.file(join(ROOT_DIR, "package.json")).json()
  if (typeof rawPkg !== "object" || rawPkg === null || !("version" in rawPkg) || typeof rawPkg.version !== "string") {
    throw new Error("package.json is missing a string version field")
  }
  const version = skipUpload ? rawPkg.version : await nextVersion(rawPkg.version)
  const buildNumber = (await $`git rev-list --count HEAD`.cwd(ROOT_DIR).nothrow().quiet().text()).trim() || version
  const blood = await resolveBlood()

  const workDir = await mkdtemp(join(tmpdir(), "bwf-release-mac-"))
  await chmod(workDir, 0o700)
  const tempKeychains: string[] = []
  let cleanedUp = false
  const cleanup = async () => {
    if (cleanedUp) return
    cleanedUp = true
    for (const keychain of tempKeychains) {
      await $`security delete-keychain ${keychain}`.quiet().nothrow()
    }
    await rm(workDir, { recursive: true, force: true })
  }
  const onSignal = (signal: NodeJS.Signals) => {
    void cleanup().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143)
    })
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)

  try {
    await rm(DIST_DIR, { recursive: true, force: true })
    await mkdir(DIST_DIR, { recursive: true })

    const appPath = join(DIST_DIR, BUNDLE_NAME)
    const dmgName = `Build-with-Friends-${version}-arm64.dmg`
    const zipName = `Build-with-Friends-${version}-arm64-mac.zip`
    const dsymName = `${INNER_BIN}-${version}-arm64.dSYM.tar.gz`
    const dmgPath = join(DIST_DIR, dmgName)
    const zipPath = join(DIST_DIR, zipName)
    const dsymArchivePath = join(DIST_DIR, dsymName)

    console.log(`Building Blood desktop app (${version} #${buildNumber})…`)
    await buildAppBundle(blood, version, buildNumber, workDir, appPath)

    console.log("Archiving desktop dSYM symbols…")
    await archiveDsym(join(appPath, "Contents", "MacOS", INNER_BIN), workDir, dsymArchivePath)

    const signing = skipSign ? undefined : await prepareAppleSigning(workDir, ENTITLEMENTS)
    if (signing) tempKeychains.push(signing.keychain)

    if (signing) {
      console.log("Signing app bundle…")
      await signAppBundle(appPath, signing)
    }

    // An app that can't keep anything opens no space, so nobody should get it as an update.
    console.log("Checking the app's database…")
    await run(
      "Checking the app's database",
      $`${join(appPath, "Contents", "MacOS", INNER_BIN)} --check-storage`.cwd(
        join(appPath, "Contents", "Resources", "desktop"),
      ),
    )

    console.log("Creating DMG…")
    await createDmg(appPath, dmgPath, workDir)
    if (signing) {
      await signFile(dmgPath, signing, false)
    }

    if (!skipNotarize) {
      console.log("Notarizing (this may take a few minutes)…")
      const notaryArgs = await resolveNotaryArgs(workDir)
      await notarizeAndStaple(dmgPath, appPath, notaryArgs)
    }

    console.log("Creating ZIP archive…")
    await run("Creating zip", $`ditto -c -k --keepParent ${appPath} ${zipPath}`)

    const manifestPath = join(DIST_DIR, "latest.json")
    await writeUpdateManifest(version, buildNumber, zipPath, manifestPath)

    if (!skipUpload) {
      console.log("Uploading release artifacts to R2…")
      const releaseStart = new Date().toISOString()
      await uploadToR2(version, dmgPath, zipPath, dsymArchivePath, manifestPath)
      console.log("Uploading release artifacts to GitHub Releases…")
      await uploadToGitHub(version, dmgPath, zipPath)
      const releaseEnd = new Date().toISOString()
      const shortSha = (await $`git rev-parse --short=9 HEAD`.cwd(ROOT_DIR).nothrow().quiet().text()).trim() || version
      await $`bun script/axiom-annotate.ts --type desktop-release --title ${`bwf-desktop@${shortSha}`} --time ${releaseStart} --end-time ${releaseEnd} --url ${`https://github.com/builtbyfriends/buildwithfriends/commit/${shortSha}`} --description ${`Desktop release v${version}`} --datasets bwf-prod-logs,bwf-prod-traces`
        .cwd(ROOT_DIR)
        .nothrow()
    }

    if (shouldInstall) {
      console.log(`Installing ${BUNDLE_NAME} into ~/Applications…`)
      await installLocally(appPath)
    }

    console.log(`Done: ${appPath}`)
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    await cleanup()
  }
}

/**
 * The version after the published one, because the app only offers an update with a higher number. A higher version in
 * package.json starts a new line.
 */
export async function nextVersion(base: string, feed?: string) {
  const feedUrl = feed ?? `https://${requireEnv("BWF_DOWNLOADS_DOMAIN")}/mac/latest.json`
  const response = await fetch(feedUrl, { headers: { "cache-control": "no-cache" } })
  if (response.status === 404) return base
  if (!response.ok) throw new Error(`Could not read the published version: ${feedUrl} answered ${response.status}`)
  const rawFeed: unknown = await response.json()
  const published =
    typeof rawFeed === "object" && rawFeed !== null && "version" in rawFeed && typeof rawFeed.version === "string"
      ? rawFeed.version
      : undefined
  const [major, minor, patch] = (published ?? "").split(".").map(Number)
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    !Number.isInteger(patch)
  )
    throw new Error(`${feedUrl} has no version to count on from: ${published}`)
  const next = `${major}.${minor}.${patch + 1}`
  return Bun.semver.order(base, next) > 0 ? base : next
}

async function resolveBlood() {
  const fromPath = Bun.which("blood")
  if (fromPath) return fromPath
  const fallback = join(homedir(), ".blood", "bin", "blood")
  if (await Bun.file(fallback).exists()) return fallback
  throw new Error("blood CLI not found on PATH or at ~/.blood/bin/blood")
}

async function resolveCargo() {
  const fromPath = Bun.which("cargo")
  if (fromPath) return fromPath
  const fallback = join(homedir(), ".cargo", "bin", "cargo")
  if (await Bun.file(fallback).exists()) return fallback
  throw new Error("cargo CLI not found on PATH or at ~/.cargo/bin/cargo")
}

async function buildAppBundle(blood: string, version: string, buildNumber: string, workDir: string, appPath: string) {
  const contents = join(appPath, "Contents")
  const macos = join(contents, "MacOS")
  const resources = join(contents, "Resources")
  await mkdir(macos, { recursive: true })
  await mkdir(resources, { recursive: true })

  const innerBinPath = join(macos, INNER_BIN)
  await run(
    "Building Blood desktop binary",
    $`${blood} build desktop.main --release --symbols -o ${innerBinPath}`.cwd(DESKTOP_DIR),
  )
  await run(
    "Building Blood daemon binary",
    $`${blood} build daemon.main --release -o ${join(macos, DAEMON_BIN)}`.cwd(DAEMON_DIR),
  )

  const launcherC = join(workDir, "launcher.c")
  const launcherPath = join(macos, APP_NAME)
  await Bun.write(launcherC, LAUNCHER_SOURCE)
  await run(
    "Compiling app launcher",
    $`/usr/bin/clang -O2 -arch arm64 -mmacosx-version-min=${MIN_MACOS} -o ${launcherPath} ${launcherC}`,
  )

  await run("Building voice libraries", $`${join(VOICE_DIR, "client", "tools", "build-libs.sh")}`)
  await run(
    "Building voice program",
    $`${blood} build voice.call.main --release -o ${join(macos, VOICE_BIN)}`.cwd(join(VOICE_DIR, "call")),
  )

  const transcribeDir = join(VOICE_DIR, "transcribe")
  const cargo = await resolveCargo()
  await run("Fetching transcription libraries", $`${join(transcribeDir, "tools", "build-libs.sh")}`)
  await run(
    "Building transcription helper",
    $`${cargo} build --release`.cwd(transcribeDir).env({ ...process.env, MACOSX_DEPLOYMENT_TARGET: MIN_MACOS }),
  )
  await cp(join(transcribeDir, "target", "release", TRANSCRIBE_BIN), join(macos, TRANSCRIBE_BIN))

  await cp(join(DESKTOP_DIR, "assets"), join(resources, "desktop", "assets"), { recursive: true })
  await cp(join(GLORB_DIR, "data"), join(resources, "glorb", "data"), { recursive: true })
  await cp(join(SEVEN_DIR, "fonts"), join(resources, "seven", "fonts"), { recursive: true })
  await cp(join(SEVEN_DIR, "shaders"), join(resources, "seven", "shaders"), { recursive: true })
  await buildIcns(workDir, join(resources, "icon.icns"))
  await Bun.write(join(contents, "Info.plist"), buildInfoPlist(version, buildNumber))
}

async function buildIcns(workDir: string, outPath: string) {
  if (!(await Bun.file(ICON_PNG).exists())) return
  const iconset = join(workDir, "icon.iconset")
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
      run(
        `Resizing icon ${name}`,
        $`/usr/bin/sips -z ${size} ${size} ${ICON_PNG} --out ${join(iconset, name)}`.quiet(),
      ),
    ),
  )
  await run("Generating icon.icns", $`/usr/bin/iconutil -c icns ${iconset} -o ${outPath}`.quiet())
}

function buildInfoPlist(version: string, buildNumber: string) {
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

async function signAppBundle(appPath: string, signing: AppleSigningContext) {
  await signFile(join(appPath, "Contents", "MacOS", DAEMON_BIN), signing, true)
  await signFile(join(appPath, "Contents", "MacOS", VOICE_BIN), signing, true)
  await signFile(join(appPath, "Contents", "MacOS", TRANSCRIBE_BIN), signing, true)
  // macOS refuses notifications from a program that isn't signed under the id of its app.
  await signFile(join(appPath, "Contents", "MacOS", INNER_BIN), signing, true, BUNDLE_ID)
  await signFile(join(appPath, "Contents", "MacOS", APP_NAME), signing, true)
  await signFile(appPath, signing, true)
  await run("Verifying code signature", $`/usr/bin/codesign --verify --deep --strict --verbose=2 ${appPath}`.quiet())
}

async function signFile(target: string, signing: AppleSigningContext, hardenedRuntime: boolean, identifier?: string) {
  const args = ["--force", "--timestamp", "--sign", signing.identity]
  if (hardenedRuntime) args.push("--options", "runtime", "--entitlements", signing.entitlements)
  args.push("--keychain", signing.keychain)
  if (identifier) args.push("--identifier", identifier)
  args.push(target)
  await run(`Signing ${target}`, $`/usr/bin/codesign ${args}`.quiet())
}

async function createDmg(appPath: string, dmgPath: string, workDir: string) {
  const staging = join(workDir, "dmg-root")
  await mkdir(staging, { recursive: true })
  await run("Staging app for DMG", $`ditto ${appPath} ${join(staging, BUNDLE_NAME)}`.quiet())
  await symlink("/Applications", join(staging, "Applications"))
  await run(
    "Creating DMG",
    $`/usr/bin/hdiutil create -volname ${APP_NAME} -srcfolder ${staging} -ov -format UDZO ${dmgPath}`.quiet(),
  )
}

async function resolveNotaryArgs(workDir: string): Promise<NotaryArgs> {
  return prepareAppleNotaryArgs(workDir)
}

async function notarizeAndStaple(dmgPath: string, appPath: string, notaryArgs: NotaryArgs) {
  await run("Submitting DMG for notarization", $`xcrun notarytool submit ${dmgPath} ${notaryArgs} --wait`)
  await run("Stapling notarization ticket to app", $`xcrun stapler staple ${appPath}`.quiet())
  await run("Stapling notarization ticket to DMG", $`xcrun stapler staple ${dmgPath}`.quiet())
}

async function archiveDsym(binaryPath: string, workDir: string, archivePath: string) {
  const dsymDir = join(workDir, `${INNER_BIN}.dSYM`)
  await run("Extracting dSYM debug symbols", $`/usr/bin/dsymutil ${binaryPath} -o ${dsymDir}`.quiet())
  await run("Archiving dSYM symbols", $`/usr/bin/tar -czf ${archivePath} -C ${workDir} ${`${INNER_BIN}.dSYM`}`.quiet())
}

async function writeUpdateManifest(version: string, buildNumber: string, zipPath: string, manifestPath: string) {
  const bytes = await Bun.file(zipPath).arrayBuffer()
  const sha256 = createHash("sha256").update(new Uint8Array(bytes)).digest("hex")
  const downloadsDomain = requireEnv("BWF_DOWNLOADS_DOMAIN")
  const manifest = {
    version,
    build_number: buildNumber,
    published_at: new Date().toISOString(),
    targets: {
      "darwin-aarch64": {
        url: `https://${downloadsDomain}/mac/Build-with-Friends-${version}-arm64-mac.zip`,
        dmg_url: `https://${downloadsDomain}/mac/Build-with-Friends-${version}-arm64.dmg`,
        sha256,
      },
    },
  }
  await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

async function uploadToR2(
  version: string,
  dmgPath: string,
  zipPath: string,
  dsymArchivePath: string,
  manifestPath: string,
) {
  const cf = await resolveCf()
  const env = cfOAuthEnv()
  // Each version keeps its own files; the unversioned .dmg and latest.json are the stable "latest" links.
  const uploads = [
    { file: dmgPath, key: `mac/Build-with-Friends-${version}-arm64.dmg`, contentType: "application/x-apple-diskimage" },
    { file: zipPath, key: `mac/Build-with-Friends-${version}-arm64-mac.zip`, contentType: "application/zip" },
    { file: dmgPath, key: "mac/Build-with-Friends-arm64.dmg", contentType: "application/x-apple-diskimage" },
    {
      file: dsymArchivePath,
      key: `symbols/mac/${INNER_BIN}-${version}-arm64.dSYM.tar.gz`,
      contentType: "application/gzip",
    },
    { file: manifestPath, key: "mac/latest.json", contentType: "application/json" },
  ]
  for (const upload of uploads) {
    await run(
      `Uploading ${upload.key}`,
      $`${cf} r2 objects put ${upload.key} --bucket-name ${requireEnv("BWF_DOWNLOADS_BUCKET")} --file ${upload.file} --content-type ${upload.contentType} --quiet`
        .env(env)
        .quiet(),
    )
    console.log(`https://${requireEnv("BWF_DOWNLOADS_DOMAIN")}/${upload.key}`)
  }
}

async function uploadToGitHub(version: string, dmgPath: string, zipPath: string) {
  const gh = await resolveGh()
  const tag = `v${version}`
  const existing = await $`${gh} release view ${tag}`.cwd(ROOT_DIR).quiet().nothrow()
  if (existing.exitCode === 0) {
    throw new Error(`GitHub release ${tag} already exists; refusing to overwrite a concurrent release.`)
  }
  const commit = (await $`git rev-parse HEAD`.cwd(ROOT_DIR).text()).trim()
  await run(
    `Creating GitHub release ${tag}`,
    $`${gh} release create ${tag} ${dmgPath} ${zipPath} --target ${commit} --title ${tag} --notes ${`macOS (arm64) release ${tag}`}`
      .cwd(ROOT_DIR)
      .quiet(),
  )
  console.log((await $`${gh} release view ${tag} --json url -q .url`.cwd(ROOT_DIR).text()).trim())
}

async function installLocally(appPath: string) {
  const applicationsDir = join(homedir(), "Applications")
  await mkdir(applicationsDir, { recursive: true })
  const dest = join(applicationsDir, BUNDLE_NAME)
  const staged = join(applicationsDir, `.${BUNDLE_NAME}.new.${process.pid}`)
  const backup = join(applicationsDir, `.${BUNDLE_NAME}.old.${process.pid}`)

  await rm(staged, { recursive: true, force: true })
  await run("Copying app bundle to ~/Applications", $`ditto ${appPath} ${staged}`.quiet())

  const hadExisting = existsSync(dest)
  if (hadExisting) {
    await rm(backup, { recursive: true, force: true })
    await rename(dest, backup)
  }
  await rename(staged, dest)
  if (hadExisting) {
    await rm(backup, { recursive: true, force: true })
  }
  console.log(`Installed ${dest}`)
  const systemApp = join("/Applications", BUNDLE_NAME)
  if (existsSync(systemApp)) {
    console.warn(`Warning: ${systemApp} also exists and may shadow ${dest} in Spotlight or LaunchServices.`)
  }
}

async function resolveGh() {
  const fromPath = Bun.which("gh")
  if (fromPath) return fromPath
  throw new Error("gh CLI not found on PATH")
}

async function resolveCf() {
  const fromPath = Bun.which("cf")
  if (fromPath) return fromPath
  const fallback = join(homedir(), ".bun", "bin", "cf")
  if (await Bun.file(fallback).exists()) return fallback
  throw new Error("cf CLI not found on PATH or at ~/.bun/bin/cf")
}

// cf uses its own sign-in; a CLOUDFLARE_API_TOKEN in the environment would override it.
function cfOAuthEnv() {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.CLOUDFLARE_API_TOKEN
  return env
}

async function run(label: string, command: ReturnType<typeof $>) {
  const result = await command.nothrow()
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    const stdout = result.stdout.toString().trim()
    const details = stderr || stdout || `exit code ${result.exitCode}`
    throw new Error(`${label} failed: ${details}`)
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`release:mac: ${message}`)
    process.exitCode = 1
  })
}
