import { $ } from "bun"
import { chmod, rm } from "node:fs/promises"
import { join } from "node:path"

export interface AppleSigningContext {
  readonly identity: string
  readonly entitlements: string
  readonly keychain: string
  readonly cleanup: () => Promise<void>
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

async function runChecked(label: string, command: ReturnType<typeof $>): Promise<void> {
  const result = await command.nothrow()
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    const stdout = result.stdout.toString().trim()
    const details = stderr || stdout || `exit code ${result.exitCode}`
    throw new Error(`${label} failed: ${details}`)
  }
}

function decodeBase64(name: string): Uint8Array {
  const raw = requireEnv(name).replace(/\s+/gu, "")
  const binary = atob(raw)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/**
 * Blessed macOS code-signing setup: decodes `APPLE_SIGN_CERT_P12_BASE64` into an ephemeral
 * `workDir/signing.keychain-db` unlocked with a random per-run password, deletes the `.p12`
 * immediately after import, and never reads or modifies the user's login keychain.
 */
export async function prepareAppleSigning(workDir: string, entitlementsContent: string): Promise<AppleSigningContext> {
  const identity = requireEnv("APPLE_SIGN_IDENTITY")
  const p12Bytes = decodeBase64("APPLE_SIGN_CERT_P12_BASE64")
  const p12Password = requireEnv("APPLE_SIGN_CERT_PASSWORD")

  const entitlements = join(workDir, "entitlements.plist")
  await Bun.write(entitlements, entitlementsContent)

  const p12Path = join(workDir, "cert.p12")
  const keychain = join(workDir, "signing.keychain-db")
  const keychainPassword = randomHex(24)

  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await $`security delete-keychain ${keychain}`.quiet().nothrow()
    await rm(p12Path, { force: true })
  }

  try {
    await Bun.write(p12Path, p12Bytes)
    await chmod(p12Path, 0o600)

    await runChecked(
      "Creating ephemeral keychain",
      $`security create-keychain -p ${keychainPassword} ${keychain}`.quiet(),
    )
    await runChecked(
      "Unlocking ephemeral keychain",
      $`security unlock-keychain -p ${keychainPassword} ${keychain}`.quiet(),
    )
    await runChecked(
      "Setting ephemeral keychain timeout",
      $`security set-keychain-settings -t 3600 -u ${keychain}`.quiet(),
    )
    await runChecked(
      "Importing signing certificate",
      $`security import ${p12Path} -k ${keychain} -P ${p12Password} -T /usr/bin/codesign -T /usr/bin/security`.quiet(),
    )
    await runChecked(
      "Restricting ephemeral keychain partition list",
      $`security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${keychainPassword} ${keychain}`.quiet(),
    )
  } catch (error) {
    await cleanup()
    throw error
  } finally {
    await rm(p12Path, { force: true })
  }

  return { identity, entitlements, keychain, cleanup }
}

/**
 * Blessed macOS notarization setup: writes `APPLE_API_KEY_P8_BASE64` to a `0600` temp file in
 * `workDir` and returns direct `notarytool` flags without touching Keychain.
 */
export async function prepareAppleNotaryArgs(workDir: string): Promise<string[]> {
  const p8Bytes = decodeBase64("APPLE_API_KEY_P8_BASE64")
  const keyId = requireEnv("APPLE_API_KEY_ID")
  const issuer = requireEnv("APPLE_API_ISSUER")

  const p8Path = join(workDir, "AuthKey.p8")
  await Bun.write(p8Path, p8Bytes)
  await chmod(p8Path, 0o600)

  return ["--key", p8Path, "--key-id", keyId, "--issuer", issuer]
}
