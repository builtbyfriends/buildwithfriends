#!/usr/bin/env bun

/**
 * `terces` — Standalone agent-first, zero-knowledge secret CLI, local proxy & self-hosted server.
 *
 * Works against a Cloudflare Worker (`cf deploy`), local SQLite server (`terces serve`),
 * Terces `/api/secrets/*`, or offline via `--local` (`~/.terces/secrets.sqlite`).
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { ALL_HELP, CLI_COMMAND_CATALOG, COMMAND_HELP, DOC_TOPICS, MAIN_HELP } from "./cli-docs.js"
import { SecretCrypto } from "./crypto.js"
import { handleBaseUrlReverseProxy } from "./gateway.js"
import { SecretImporter } from "./importer.js"
import {
  buildProviderCreateURL,
  checkAllProviderURLs,
  findProvider,
  formatProviderGuide,
  listProviders,
  validateKeyPrefix,
  verifyProviderSecret,
} from "./providers/index.js"
import { Secret } from "./schema.js"
import { makeSecretServer, makeTokenAndAccessAuthenticator } from "./server.js"
import { openSqliteSecretStore } from "./store-sqlite.js"
import { makeSecretVaultService } from "./vault.js"
import type { SecretActor } from "./vault.js"

const decodeKind = Schema.decodeUnknownSync(Secret.Kind)
const decodeAlgorithm = Schema.decodeUnknownSync(Secret.PqAlgorithm)
const decodeStrategy = Schema.decodeUnknownSync(Secret.RotationStrategy)
const decodeCapabilities = Schema.decodeUnknownSync(Schema.Array(Secret.Capability))
const decodeAuthFile = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      host: Schema.optional(Schema.String),
      token: Schema.optional(Schema.String),
    }),
  ),
)
const decodeSessionCreateResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
)
const decodeRemoteSessionRunResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.Struct({ id: Secret.SessionID }),
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
)

const decodeRemoteFindFullResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      matches: Schema.Array(
        Schema.Struct({
          id: Secret.ID,
          name: Schema.String,
          kind: Secret.Kind,
          scope: Secret.Scope,
          allowedHosts: Schema.Array(Schema.String),
          matchedQueries: Schema.Array(Schema.String),
          value: Schema.optional(Schema.String),
          notes: Schema.optional(Schema.String),
        }),
      ),
      suggestions: Schema.Array(
        Schema.Struct({
          query: Schema.String,
          candidates: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
)

class CliError extends Error {
  readonly code?: string
  readonly hint?: string

  constructor(message: string, opts?: { readonly code?: string; readonly hint?: string }) {
    super(message)
    this.name = "CliError"
    this.code = opts?.code
    this.hint = opts?.hint
  }
}

function compactFindResult(result: {
  readonly matches: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly kind: Secret.Kind
    readonly scope: Secret.Scope
    readonly allowedHosts: ReadonlyArray<string>
    readonly matchedQueries: ReadonlyArray<string>
    readonly value?: string
    readonly notes?: string
  }>
  readonly suggestions: ReadonlyArray<{ readonly query: string; readonly candidates: ReadonlyArray<string> }>
}) {
  return {
    matches: result.matches.map((m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      scope: m.scope,
      ...(Secret.isConfigKind(m.kind)
        ? { ...(m.value !== undefined ? { value: m.value } : null) }
        : { allowedHosts: m.allowedHosts }),
      ...(m.notes ? { notes: m.notes } : null),
      matchedQueries: m.matchedQueries,
    })),
    suggestions: result.suggestions,
  }
}

const decodeRemoteConfigGetResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      value: Schema.String,
    }),
  ),
)

const decodeRemoteFindResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      matches: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  ),
)
const decodeRemoteCreateResp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      metadata: Schema.Struct({
        id: Secret.ID,
        ref: Schema.String,
        allowedHosts: Schema.Array(Schema.String),
        rotation: Schema.Struct({ managementURL: Schema.String }),
      }),
    }),
  ),
)
const decodeOpEnvList = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
)

/** `scrubSecrets` leaves shorter values alone. */
const MIN_SCRUBBED_LENGTH = 6

const decodeRevealed = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ secrets: Schema.Array(Schema.Struct({ envName: Schema.String, value: Schema.String })) }),
  ),
)

const args = process.argv.slice(2)
const command = args[0]
const sepIndex = args.indexOf("--")
const flagArgs = sepIndex === -1 ? args : args.slice(0, sepIndex)

function flag(name: string): string | undefined {
  const prefix = `--${name}=`
  for (let i = 0; i < flagArgs.length; i += 1) {
    const cur = flagArgs[i] ?? ""
    if (cur.startsWith(prefix)) return cur.slice(prefix.length)
    if (cur === `--${name}`) return flagArgs[i + 1]
  }
  return undefined
}

function flagAll(name: string): Array<string> {
  const out: Array<string> = []
  const prefix = `--${name}=`
  for (let i = 0; i < flagArgs.length; i += 1) {
    const cur = flagArgs[i] ?? ""
    if (cur.startsWith(prefix)) {
      const val = cur.slice(prefix.length)
      if (val) out.push(val)
      continue
    }
    const next = flagArgs[i + 1]
    if (cur === `--${name}` && next) out.push(next)
  }
  return out
}

function hasFlag(name: string): boolean {
  return flagArgs.includes(`--${name}`)
}

function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/gu, "")
  return (
    clean === "localhost" ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u.test(clean)
  )
}

function assertAllowedRemoteUrl(rawHost: string): void {
  let parsed: URL
  try {
    parsed = new URL(rawHost)
  } catch {
    throw new Error(`Invalid vault host URL: ${rawHost}`)
  }
  if (parsed.protocol === "https:") return
  if (parsed.protocol === "http:") {
    if (isLoopbackHostname(parsed.hostname) || hasFlag("allow-insecure-http")) return
    throw new Error(
      `Refusing to send credentials over insecure http:// to non-loopback host "${parsed.hostname}". Use https:// or pass --allow-insecure-http.`,
    )
  }
  throw new Error(`Unsupported vault host protocol "${parsed.protocol}". Use https://.`)
}

function printJson(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

interface AuthConfig {
  readonly host: string
  readonly token?: string
}

function authConfigPath(): string {
  return process.env.TERCES_CONFIG ?? path.join(os.homedir(), ".config", "terces", "auth.json")
}

function originOf(rawHost: string | undefined): string | undefined {
  if (!rawHost) return undefined
  try {
    return new URL(rawHost).origin
  } catch {
    return undefined
  }
}

function readAuthConfig(): AuthConfig {
  const filePath = authConfigPath()
  let fileHost: string | undefined
  let fileToken: string | undefined
  if (fs.existsSync(filePath)) {
    try {
      const parsed = decodeAuthFile(fs.readFileSync(filePath, "utf8"))
      fileHost = parsed.host
      fileToken = parsed.token
    } catch {
      // Ignore malformed auth file
    }
  }
  const cliHost = command === "login" ? (flag("vault-host") ?? flag("host")) : flag("vault-host")
  const host = cliHost ?? process.env.TERCES_HOST ?? fileHost ?? process.env.TERCES_HOST ?? "http://127.0.0.1:14321"
  const resolvedOrigin = originOf(host)
  const scopedFileToken = fileToken && resolvedOrigin && originOf(fileHost) === resolvedOrigin ? fileToken : undefined
  const scopedEnvToken =
    process.env.TERCES_TOKEN && resolvedOrigin && originOf(process.env.TERCES_HOST) === resolvedOrigin
      ? process.env.TERCES_TOKEN
      : undefined
  const token = flag("token") ?? scopedEnvToken ?? scopedFileToken
  return {
    host: host.replace(/\/+$/u, ""),
    ...(token ? { token } : null),
  }
}

async function callRemoteText(
  method: string,
  pathname: string,
  body?: unknown,
  overrideCfg?: AuthConfig,
  scrubValues?: ReadonlyArray<string>,
): Promise<string> {
  const cfg = overrideCfg ?? readAuthConfig()
  assertAllowedRemoteUrl(cfg.host)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`
  const res = await fetch(`${cfg.host}${pathname}`, {
    method,
    headers,
    redirect: "error",
    ...(body !== undefined ? { body: JSON.stringify(body) } : null),
  })
  const text = await res.text()
  if (!res.ok) {
    const bodyValue =
      typeof body === "object" && body !== null && "value" in body && typeof body.value === "string" ? [body.value] : []
    const toScrub = [...(scrubValues ?? []), ...bodyValue, ...(cfg.token ? [cfg.token] : [])]
    const rawMsg = `HTTP ${res.status} ${pathname}: ${text}`
    throw new Error(toScrub.length > 0 ? SecretCrypto.scrubSecrets(rawMsg, toScrub) : rawMsg)
  }
  return text
}

function defaultActor(): SecretActor {
  const email = (process.env.TERCES_EMAIL ?? `${os.userInfo().username}@local`).toLowerCase()
  return { userID: `usr_${email}`, email }
}

function hasErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code
}

function readLocalKekFile(kekPath: string): string | undefined {
  let fd: number
  try {
    fd = fs.openSync(kekPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) return undefined
    throw error
  }
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Refusing to read non-regular local KEK file: ${kekPath}`)
    }
    fs.fchmodSync(fd, 0o600)
    const existing = fs.readFileSync(fd, "utf8").trim()
    return existing.length > 0 ? existing : undefined
  } finally {
    fs.closeSync(fd)
  }
}

function resolveLocalMasterKey(): string {
  const fromEnv =
    process.env.VAULT_MASTER_KEY?.trim() ||
    process.env.TERCES_MASTER_KEY?.trim() ||
    process.env.SECRET_MASTER_KEY?.trim()
  if (fromEnv) return fromEnv

  const tercesDir = path.join(os.homedir(), ".terces")
  fs.mkdirSync(tercesDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(tercesDir, 0o700)
  const kekPath = path.join(tercesDir, ".local-kek")
  const existing = readLocalKekFile(kekPath)
  if (existing) return existing

  const randomBytes = crypto.getRandomValues(new Uint8Array(32))
  const generated = Array.from(randomBytes, (b) => b.toString(16).padStart(2, "0")).join("")
  const tmpPath = path.join(tercesDir, `.local-kek.${process.pid}.${crypto.randomUUID().slice(0, 8)}`)
  let tmpCreated = false
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    )
    tmpCreated = true
    try {
      fs.fchmodSync(fd, 0o600)
      fs.writeSync(fd, `${generated}\n`)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.linkSync(tmpPath, kekPath)
      return generated
    } catch (error) {
      if (hasErrnoCode(error, "EEXIST")) {
        const raced = readLocalKekFile(kekPath)
        if (raced) return raced
      }
      throw error
    }
  } finally {
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // Ignore already-unlinked temp file
      }
    }
  }
}

function openLocalSqliteVault() {
  const dbPath =
    flag("db") ?? flag("store") ?? process.env.TERCES_DB ?? path.join(os.homedir(), ".terces", "secrets.sqlite")
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  const store = openSqliteSecretStore(dbPath)
  const masterKey = resolveLocalMasterKey()
  const vault = makeSecretVaultService({
    store,
    kek: { masterKey, kekID: process.env.VAULT_KEK_ID ?? "local-v1" },
  })
  return { vault, store, dbPath, actor: defaultActor() }
}

async function clearClipboard(): Promise<void> {
  const cmds: ReadonlyArray<ReadonlyArray<string>> =
    process.platform === "darwin"
      ? [["pbcopy"]]
      : [
          ["wl-copy", "--clear"],
          ["xclip", "-selection", "clipboard"],
        ]
  for (const cmd of cmds) {
    try {
      const proc = Bun.spawn([...cmd], { stdin: new Response(""), stdout: "ignore", stderr: "ignore" })
      if ((await proc.exited) === 0) return
    } catch {
      // Try next clipboard utility
    }
  }
}

async function readClipboard(): Promise<string> {
  const cmds: ReadonlyArray<ReadonlyArray<string>> =
    process.platform === "darwin"
      ? [["pbpaste"]]
      : [
          ["wl-paste", "--no-newline"],
          ["xclip", "-o", "-selection", "clipboard"],
        ]
  for (const cmd of cmds) {
    try {
      const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "pipe" })
      const out = await new Response(proc.stdout).text()
      if ((await proc.exited) === 0) {
        await clearClipboard()
        return out.trim()
      }
    } catch {
      // Try next clipboard utility
    }
  }
  throw new Error("Could not read clipboard. Use --stdin instead.")
}

async function readHiddenTTY(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new CliError("Not an interactive TTY.", {
      code: "NON_INTERACTIVE_TTY",
      hint: "Pass --stdin (e.g. printf '%s' \"$VAL\" | terces create --name ... --stdin), --clipboard, or use MCP secret_request_input for blind human intake.",
    })
  }
  process.stderr.write(promptText)
  const sttyOff = Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" })
  try {
    const reader = Bun.stdin.stream().getReader()
    const decoder = new TextDecoder()
    let buf = ""
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      buf += decoder.decode(chunk.value, { stream: true })
      if (buf.includes("\n")) break
    }
    reader.releaseLock()
    process.stderr.write("\n")
    return buf.replace(/[\r\n]+$/u, "")
  } finally {
    if (sttyOff.exitCode === 0) Bun.spawnSync(["stty", "echo"], { stdin: "inherit" })
  }
}

async function readPrivateSecretValue(name: string): Promise<string> {
  if (hasFlag("clipboard")) return readClipboard()
  if (hasFlag("stdin") || !process.stdin.isTTY) {
    return (await new Response(Bun.stdin.stream()).text()).trim()
  }
  return readHiddenTTY(`Enter secret value for ${name} (hidden): `)
}

const OP_ENV_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

function validateOpRef(opRef: string): string {
  const trimmed = opRef.trim()
  if (!trimmed.startsWith("op://") || trimmed.length <= 5 || /\s/u.test(trimmed)) {
    throw new Error("Invalid 1Password reference (must start with op:// and contain no whitespace or control chars).")
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) {
      throw new Error("Invalid 1Password reference (must start with op:// and contain no whitespace or control chars).")
    }
  }
  return trimmed
}

function isValidOpEnvID(id: string): boolean {
  return !id.startsWith("-") && OP_ENV_ID_PATTERN.test(id)
}

async function resolveOpReference(opRef: string): Promise<string> {
  const safeRef = validateOpRef(opRef)
  const proc = Bun.spawn(["op", "read", safeRef], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`op read failed (${code}): ${err.trim()}`)
  return out.trim()
}

function computeScrubOverlap(secretValues: ReadonlyArray<string>): number {
  const textEncoder = new TextEncoder()
  let maxNeedleLen = 0
  for (const raw of secretValues) {
    if (raw.length < 6) continue
    const byteLength = textEncoder.encode(raw).byteLength
    const encoded = encodeURIComponent(raw)
    const rfc3986Encoded = encoded.replace(/[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    const candidateLen = Math.max(
      raw.length,
      encoded.length,
      rfc3986Encoded.length,
      Math.ceil(byteLength / 3) * 4,
      byteLength * 2,
      JSON.stringify(raw).slice(1, -1).length,
    )
    if (candidateLen > maxNeedleLen) maxNeedleLen = candidateLen
  }
  const capped = Math.min(maxNeedleLen, 262144)
  return Math.max(0, capped - 1)
}

async function streamScrubbed(
  stream: ReadableStream<Uint8Array>,
  target: NodeJS.WriteStream,
  secretValues: ReadonlyArray<string>,
) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const overlap = computeScrubOverlap(secretValues)
  let pending = ""
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    const text = decoder.decode(chunk.value, { stream: true })
    const scrubbed = SecretCrypto.scrubSecrets(pending + text, secretValues)
    if (overlap === 0) {
      if (scrubbed.length > 0) target.write(scrubbed)
    } else if (scrubbed.length > overlap) {
      let flushLen = scrubbed.length - overlap
      if (flushLen > 0) {
        const lastCode = scrubbed.charCodeAt(flushLen - 1)
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          flushLen -= 1
        }
      }
      if (flushLen > 0) target.write(scrubbed.slice(0, flushLen))
      pending = scrubbed.slice(flushLen)
    } else {
      pending = scrubbed
    }
  }
  const tail = decoder.decode()
  const finalText = SecretCrypto.scrubSecrets(pending + tail, secretValues)
  if (finalText.length > 0) target.write(finalText)
}

/** The environment for a program that this CLI starts: everything except the vault's own credentials. */
function childEnvironment(): Record<string, string> {
  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (
      k === "SECRET_MASTER_KEY" ||
      k === "TERCES_AGENT_TOKEN" ||
      k === "BWF_TOKEN" ||
      k === "BWF_AGENT_TOKEN" ||
      k.startsWith("VAULT_") ||
      k.startsWith("TERCES_") ||
      k.startsWith("TERCES_TOKEN") ||
      k.startsWith("OP_")
    ) {
      continue
    }
    childEnv[k] = v
  }
  return childEnv
}

/** Runs a command, hides `secretValues` in what it prints, and passes on its exit code. */
async function runScrubbed(
  argv: ReadonlyArray<string>,
  env: Record<string, string>,
  secretValues: ReadonlyArray<string>,
): Promise<void> {
  const proc = Bun.spawn([...argv], { env, stdin: "inherit", stdout: "pipe", stderr: "pipe" })
  const forwardSignal = (sig: "SIGINT" | "SIGTERM") => {
    try {
      proc.kill(sig)
    } catch {
      // Ignore if child already exited
    }
  }
  const onSigInt = () => forwardSignal("SIGINT")
  const onSigTerm = () => forwardSignal("SIGTERM")
  process.on("SIGINT", onSigInt)
  process.on("SIGTERM", onSigTerm)
  try {
    const [exitCode] = await Promise.all([
      proc.exited,
      streamScrubbed(proc.stdout, process.stdout, secretValues),
      streamScrubbed(proc.stderr, process.stderr, secretValues),
    ])
    process.exitCode = exitCode
  } finally {
    process.off("SIGINT", onSigInt)
    process.off("SIGTERM", onSigTerm)
  }
}

/** `run --reveal`: the online vault's real values, for a program that can't use the proxy. Nothing is written to disk. */
async function runRevealed(argv: ReadonlyArray<string>): Promise<void> {
  const names: Array<string> = []
  for (const [index, arg] of flagArgs.entries()) {
    if (arg.startsWith("--reveal=")) throw new Error("Write --reveal <NAME>, with a space.")
    if (arg !== "--reveal") continue
    const name = flagArgs[index + 1]?.trim()
    if (!name || name.startsWith("--")) throw new Error("--reveal needs a secret name after it.")
    names.push(name)
  }
  const owner = flag("owner")?.trim()
  if (!owner || owner.startsWith("--")) throw new Error("--reveal needs --owner <email>: whose secrets these are.")
  for (const other of ["secret", "name", "env-file", "allow-missing", "local"]) {
    if (hasFlag(other)) throw new Error(`--reveal can't be combined with --${other}.`)
  }
  const { secrets } = decodeRevealed(await callRemoteText("POST", "/api/secrets/reveal", { owner, names }))
  const env = childEnvironment()
  for (const secret of secrets) {
    if (!secret.value) throw new Error(`The vault sent no value for ${secret.envName}.`)
    if (secret.value.length < MIN_SCRUBBED_LENGTH) {
      console.error(`Warning: ${secret.envName} is too short to hide if the command prints it.`)
    }
    env[secret.envName] = secret.value
  }
  const received = new Set(secrets.map((secret) => secret.envName))
  if (received.size !== names.length || secrets.length !== names.length) {
    throw new Error(`Asked the vault for ${names.length} secrets and got ${received.size}. Nothing was started.`)
  }
  // A command may print one line of a key, so each line is hidden too.
  const needles = secrets.flatMap((secret) => [secret.value, ...secret.value.split(/\r?\n/u)])
  await runScrubbed(argv, env, needles)
}

async function runServe() {
  const port = Number(flag("port") ?? process.env.PORT ?? "14321")
  const hostname = flag("hostname") ?? process.env.HOST ?? "127.0.0.1"
  const { vault, dbPath } = openLocalSqliteVault()
  const adminToken = flag("admin-token") ?? process.env.VAULT_ADMIN_TOKEN ?? SecretCrypto.createSessionToken()
  const adminEmail = flag("admin-email") ?? process.env.VAULT_ADMIN_EMAIL ?? defaultActor().email
  const publicBaseURL = flag("public-url") ?? process.env.VAULT_PUBLIC_URL ?? `http://${hostname}:${port}`

  const handler = makeSecretServer({
    vault,
    publicBaseURL,
    authenticate: makeTokenAndAccessAuthenticator({
      adminToken,
      adminEmail,
      trustCloudflareAccess: false,
    }),
  })

  const server = Bun.serve({ hostname, port, fetch: handler })
  printJson({
    ok: true,
    listening: `http://${hostname}:${server.port}`,
    dbPath,
    adminEmail,
    adminTokenProvided: Boolean(flag("admin-token") ?? process.env.VAULT_ADMIN_TOKEN),
    ...(flag("admin-token") || process.env.VAULT_ADMIN_TOKEN ? null : { ephemeralAdminToken: adminToken }),
  })
}

async function main() {
  if (!command || command === "-h" || command === "--help" || command === "help") {
    if (hasFlag("json")) {
      printJson(CLI_COMMAND_CATALOG)
      return
    }
    if (hasFlag("all")) {
      process.stdout.write(`${ALL_HELP}\n`)
      return
    }
    const sub = command === "help" ? args.slice(1).find((a) => !a.startsWith("--")) : undefined
    process.stdout.write(`${(sub && COMMAND_HELP[sub]) ?? MAIN_HELP}\n`)
    return
  }

  if (args.slice(1).some((a) => a === "-h" || a === "--help")) {
    if (hasFlag("json")) {
      printJson({ command, help: COMMAND_HELP[command] ?? MAIN_HELP })
      return
    }
    process.stdout.write(`${COMMAND_HELP[command] ?? MAIN_HELP}\n`)
    return
  }

  if (command === "docs") {
    const topic = (args[1] ?? "overview").toLowerCase()
    const body = DOC_TOPICS[topic]
    if (!body) {
      throw new Error(`Unknown docs topic "${topic}". Available: ${Object.keys(DOC_TOPICS).join(", ")}`)
    }
    process.stdout.write(`${body}\n`)
    return
  }

  if (command === "doctor") {
    const mlkem = await SecretCrypto.generatePostQuantumSecret("ml-kem-768")
    const mldsa = await SecretCrypto.generatePostQuantumSecret("ml-dsa-65")
    const cfg = readAuthConfig()
    let remoteHealth: { readonly ok: boolean; readonly status?: number }
    try {
      const res = await fetch(`${cfg.host}/health`)
      remoteHealth = { ok: res.ok, status: res.status }
    } catch {
      remoteHealth = { ok: false }
    }
    printJson({
      ok: true,
      bunVersion: Bun.version,
      postQuantum: {
        mlKem768Native: mlkem.postQuantumNative,
        mlDsa65Native: mldsa.postQuantumNative,
      },
      authConfigPath: authConfigPath(),
      authConfigExists: fs.existsSync(authConfigPath()),
      remoteHost: cfg.host,
      hasToken: Boolean(cfg.token),
      remoteHealth,
    })
    return
  }

  if (command === "serve") {
    await runServe()
    return
  }

  if (command === "login") {
    const host = (flag("vault-host") ?? flag("host") ?? "").replace(/\/+$/u, "")
    if (!host) {
      throw new Error("Usage: terces login --host <https://secrets.yourcompany.com> [--token <tok> | --token-stdin]")
    }
    assertAllowedRemoteUrl(host)
    const token = hasFlag("token-stdin") ? (await new Response(Bun.stdin.stream()).text()).trim() : flag("token")
    const meText = await callRemoteText("GET", "/api/me", undefined, { host, ...(token ? { token } : null) })
    const me: unknown = JSON.parse(meText)
    const filePath = authConfigPath()
    const configDir = path.dirname(filePath)
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(configDir, 0o700)
    const tmpPath = path.join(configDir, `.auth.json.${process.pid}.${crypto.randomUUID().slice(0, 8)}`)
    const payload = JSON.stringify({ host, ...(token ? { token } : null) }, null, 2)
    let tmpCreated = false
    try {
      const fd = fs.openSync(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600,
      )
      tmpCreated = true
      try {
        fs.fchmodSync(fd, 0o600)
        fs.writeSync(fd, payload)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmpPath, filePath)
      tmpCreated = false
    } finally {
      if (tmpCreated) {
        try {
          fs.unlinkSync(tmpPath)
        } catch {
          // Ignore already-unlinked temp file
        }
      }
    }
    printJson({ ok: true, configPath: filePath, host, me })
    return
  }

  if (command === "session") {
    const sub = args[1]
    if (sub === "create") {
      const secretRefs = [...flagAll("secret"), ...flagAll("name")]
      if (secretRefs.length === 0) throw new Error("Pass at least one --secret <sec_...|NAME>.")
      const ttlSeconds = flag("ttl") ? Number(flag("ttl")) : 3600
      const label = flag("label")
      const text = await callRemoteText("POST", "/api/sessions", {
        secret_ids: secretRefs,
        ttl_seconds: ttlSeconds,
        ...(label ? { label } : null),
      })
      if (flag("format") === "dotenv") {
        const parsed = decodeSessionCreateResp(text)
        for (const [k, v] of Object.entries(parsed.env)) {
          process.stdout.write(`${k}=${v}\n`)
        }
        return
      }
      process.stdout.write(`${text}\n`)
      return
    }
    if (sub === "list") {
      process.stdout.write(`${await callRemoteText("GET", "/api/sessions")}\n`)
      return
    }
    if (sub === "revoke") {
      const id = args[2]
      if (!id) throw new Error("Usage: terces session revoke <ss_...>")
      process.stdout.write(`${await callRemoteText("POST", `/api/sessions/${encodeURIComponent(id)}/revoke`, {})}\n`)
      return
    }
    throw new Error("Usage: terces session <create|list|revoke>")
  }

  if (command === "providers") {
    if (hasFlag("check")) {
      const results = await checkAllProviderURLs()
      const failures = results.filter((r) => !r.ok)
      if (hasFlag("json")) {
        printJson({
          ok: failures.length === 0,
          total: results.length,
          failures: failures.length,
          results,
        })
      } else {
        for (const r of results) {
          const badge = r.ok ? (r.cfChallenge ? "CF  " : "OK  ") : "FAIL"
          process.stdout.write(`${badge} [${r.status}] ${r.provider.padEnd(12)} ${r.kind.padEnd(13)} ${r.url}\n`)
        }
        process.stdout.write(`\nChecked ${results.length} URLs (${failures.length} failures).\n`)
      }
      if (failures.length > 0) process.exitCode = 1
      return
    }

    const items = listProviders().map((p) => ({
      id: p.id,
      displayName: p.displayName,
      automationTier: p.automationTier,
      commonEnvVars: p.commonEnvVars,
      strategy: p.strategy,
      recommendedCadenceDays: p.recommendedCadenceDays,
      createURL: buildProviderCreateURL(p),
      managementURL: p.urls.management,
      docsURL: p.urls.docs,
      lastVerifiedAt: p.lastVerifiedAt,
    }))
    if (hasFlag("json")) {
      printJson({ providers: items })
      return
    }
    for (const item of items) {
      process.stdout.write(
        `${item.id.padEnd(13)} ${item.automationTier.padEnd(18)} ${item.displayName.padEnd(34)} ${item.createURL}\n`,
      )
    }
    return
  }

  if (command === "onboard") {
    const query = args.slice(1).find((a) => !a.startsWith("--"))
    if (!query) {
      throw new Error(
        "Usage: terces onboard <provider-or-env-var> [--name <ENV_NAME>] [--scopes <a,b>] [--account-id <id>] [--auto] [--open] [--clipboard | --stdin] [--no-verify] [--local] [--json]",
      )
    }
    const provider = findProvider(query)
    if (!provider) {
      const available = listProviders()
        .map((p) => p.id)
        .join(", ")
      throw new Error(`Unknown provider or env var "${query}". Known providers: ${available}`)
    }

    const secretName =
      flag("name") ??
      (query.includes("_") ? query.toUpperCase() : (provider.commonEnvVars[0] ?? provider.id.toUpperCase()))
    const scopesOpt = flag("scopes")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const accountOpt = flag("account-id")
    const createURL = buildProviderCreateURL(provider, {
      name: secretName,
      ...(scopesOpt && scopesOpt.length > 0 ? { scopes: scopesOpt } : null),
      ...(accountOpt ? { accountId: accountOpt } : null),
    })

    let value: string
    if (hasFlag("auto") && provider.cliCreateSpec) {
      const cliBin = Bun.which(provider.cliCreateSpec.requiresCli)
      if (!cliBin) {
        throw new Error(`--auto requires "${provider.cliCreateSpec.requiresCli}" on PATH.`)
      }
      process.stderr.write(`Running ${provider.cliCreateSpec.command.join(" ")}…\n`)
      const proc = Bun.spawn([...provider.cliCreateSpec.command], {
        env: childEnvironment(),
        stdout: "pipe",
        stderr: "pipe",
      })
      const stdout = (await new Response(proc.stdout).text()).trim()
      const stderr = (await new Response(proc.stderr).text()).trim()
      if ((await proc.exited) !== 0 || !stdout) {
        throw new Error(`CLI mint failed: ${stderr || "empty output"}`)
      }
      value = stdout
    } else {
      if (!hasFlag("stdin") && !hasFlag("clipboard")) {
        process.stderr.write(
          formatProviderGuide(provider, {
            name: secretName,
            ...(scopesOpt && scopesOpt.length > 0 ? { scopes: scopesOpt } : null),
            ...(accountOpt ? { accountId: accountOpt } : null),
          }),
        )
        if (hasFlag("open")) {
          const opener = process.platform === "darwin" ? "open" : "xdg-open"
          Bun.spawn([opener, createURL], { stdout: "ignore", stderr: "ignore" })
        }
      }
      if (hasFlag("clipboard")) {
        value = await readClipboard()
      } else if (hasFlag("stdin")) {
        value = (await new Response(Bun.stdin.stream()).text()).trim()
      } else {
        value = await readHiddenTTY(`Paste ${secretName} (input hidden): `)
      }
    }

    if (!value) throw new Error(`Empty secret value for ${secretName}.`)

    const prefixCheck = validateKeyPrefix(provider, value)
    if (!prefixCheck.ok && !hasFlag("force")) {
      throw new Error(`${prefixCheck.message} Pass --force to override.`)
    }

    const isNonApiSecret =
      /(?:WEBHOOK_SECRET|SIGNING_SECRET|PRIVATE_KEY|CLIENT_SECRET|CLIENT_ID|ACCOUNT_ID|KV_ID|HYPERDRIVE_ID|APP_ID|ISSUER|IDENTITY|P12|P8)/iu.test(
        secretName,
      )
    const verification =
      hasFlag("no-verify") || isNonApiSecret
        ? {
            verified: false,
            skipped: true,
            message: isNonApiSecret
              ? `Skipped HTTP verify for non-API secret ${secretName}.`
              : "Skipped (--no-verify).",
          }
        : await verifyProviderSecret(provider, value)
    if (!verification.verified && !verification.skipped && !hasFlag("force")) {
      throw new Error(`${verification.message} Pass --force to seal anyway.`)
    }

    const rotation = {
      provider: provider.id,
      managementURL: provider.urls.management,
      strategy: provider.strategy,
      cadenceDays: provider.recommendedCadenceDays,
    }
    const localModeOnboard = hasFlag("local")
    if (localModeOnboard) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        const created = await vault.create({
          actor,
          scope: "personal",
          name: secretName,
          kind: provider.kind,
          value,
          allowedHosts: provider.allowedHosts,
          injection: provider.injection,
          rotation,
        })
        printJson({
          ok: true,
          provider: provider.id,
          automationTier: provider.automationTier,
          createURL,
          verification,
          secret: created.metadata,
        })
      } finally {
        store.close()
      }
      return
    }
    const remoteResp = await callRemoteText("POST", "/api/secrets/create", {
      name: secretName,
      kind: provider.kind,
      value,
      allowed_hosts: provider.allowedHosts,
      injection: provider.injection,
      rotation: {
        provider: rotation.provider,
        management_url: rotation.managementURL,
        strategy: rotation.strategy,
        cadence_days: rotation.cadenceDays,
      },
    })
    const remote: unknown = JSON.parse(remoteResp)
    printJson({
      ok: true,
      provider: provider.id,
      automationTier: provider.automationTier,
      createURL,
      verification,
      remote,
    })
    return
  }

  if (command === "guide") {
    const query = args.slice(1).find((a) => !a.startsWith("--"))
    if (!query) {
      throw new Error(
        "Usage: terces guide <provider-or-env-var> [--name <label>] [--scopes <a,b>] [--account-id <id>] [--json]",
      )
    }
    const provider = findProvider(query)
    if (!provider) {
      const available = listProviders()
        .map((p) => p.id)
        .join(", ")
      throw new Error(`Unknown provider or env var "${query}". Known providers: ${available}`)
    }
    const nameOpt = flag("name")
    const scopesOpt = flag("scopes")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const accountOpt = flag("account-id")
    const urlOpts = {
      ...(nameOpt ? { name: nameOpt } : null),
      ...(scopesOpt && scopesOpt.length > 0 ? { scopes: scopesOpt } : null),
      ...(accountOpt ? { accountId: accountOpt } : null),
    }
    if (hasFlag("json")) {
      printJson({
        ...provider,
        envPattern: provider.envPattern.source,
        resolvedCreateURL: buildProviderCreateURL(provider, urlOpts),
      })
      return
    }
    process.stdout.write(formatProviderGuide(provider, urlOpts))
    return
  }

  const localMode = hasFlag("local")

  if (command === "find") {
    const queries = args.slice(1).filter((a) => !a.startsWith("--"))
    const full = hasFlag("full") || hasFlag("verbose")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        const res = await vault.find({ actor, queries })
        printJson(full ? res : compactFindResult(res))
      } finally {
        store.close()
      }
      return
    }
    const raw = await callRemoteText("POST", "/api/secrets/find", { queries })
    if (full) {
      process.stdout.write(`${raw}\n`)
    } else {
      printJson(compactFindResult(decodeRemoteFindFullResp(raw)))
    }
    return
  }

  if (command === "get") {
    const positionals = args.slice(1).filter((a) => !a.startsWith("--"))
    const idOrName = positionals[0] ?? flag("name") ?? flag("id") ?? ""
    if (!idOrName.trim()) {
      throw new CliError("Missing config name or ID.", {
        code: "INVALID_ARGS",
        hint: "Usage: terces get <NAME_OR_ID> [--local] [--json]",
      })
    }
    const wrapGetError = (err: unknown): never => {
      const msg = err instanceof Error ? err.message : String(err)
      if (/is a secret \(/u.test(msg)) {
        throw new CliError(msg, {
          code: "SECRET_NOT_READABLE",
          hint: `Use 'terces run --secret ${idOrName} -- <cmd>' or 'terces session create --secret ${idOrName}' to use this secret without viewing plaintext.`,
        })
      }
      if (/not found/iu.test(msg)) {
        throw new CliError(msg, {
          code: "NOT_FOUND",
          hint: `Run 'terces find ${idOrName}' to search available config entries and secrets.`,
        })
      }
      throw err
    }
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        const result = await vault.getConfig({ actor, idOrName })
        if (hasFlag("json")) printJson(result)
        else process.stdout.write(`${result.value}\n`)
      } catch (err) {
        wrapGetError(err)
      } finally {
        store.close()
      }
      return
    }
    try {
      const raw = await callRemoteText("POST", "/api/config/get", { id_or_name: idOrName })
      if (hasFlag("json")) {
        process.stdout.write(`${raw}\n`)
      } else {
        const parsed = decodeRemoteConfigGetResp(raw)
        process.stdout.write(`${parsed.value}\n`)
      }
    } catch (err) {
      wrapGetError(err)
    }
    return
  }

  if (command === "set") {
    const positionals: Array<string> = []
    for (let i = 1; i < flagArgs.length; i += 1) {
      const cur = flagArgs[i] ?? ""
      if (cur.startsWith("--")) {
        if (
          cur === "--scope" ||
          cur === "--notes" ||
          cur === "--share" ||
          cur === "--db" ||
          cur === "--vault-host" ||
          cur === "--token"
        ) {
          i += 1
        }
        continue
      }
      positionals.push(cur)
    }
    const name = positionals[0] ?? flag("name") ?? ""
    const value = positionals[1] ?? flag("value") ?? ""
    if (!name.trim() || !value) {
      throw new Error(COMMAND_HELP.set ?? "Usage: terces set <NAME> <VALUE> [--scope personal|space] [--notes ...]")
    }
    const rawScope = flag("scope") ?? "personal"
    if (rawScope !== "personal" && rawScope !== "space") {
      throw new Error(`Invalid --scope "${rawScope}". Use "personal" or "space".`)
    }
    const notes = flag("notes")
    const shareWithEmails = flagAll("share")
    const force = hasFlag("force")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(
          await vault.setConfig({
            actor,
            scope: rawScope,
            name,
            value,
            ...(notes !== undefined ? { notes } : null),
            ...(shareWithEmails.length > 0 ? { shareWithEmails } : null),
            ...(force ? { force: true } : null),
          }),
        )
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/config/set", {
        scope: rawScope,
        name,
        value,
        ...(notes !== undefined ? { notes } : null),
        ...(shareWithEmails.length > 0 ? { share_with_emails: shareWithEmails } : null),
        ...(force ? { force: true } : null),
      })}\n`,
    )
    return
  }

  if (command === "generate") {
    const name = flag("name") ?? ""
    const inferred = SecretImporter.inferProviderSpec(name)
    const hosts = flagAll("host").length > 0 ? flagAll("host") : [...inferred.allowedHosts]
    const managementURL = flag("rotation-url") ?? inferred.managementURL
    const algorithm = decodeAlgorithm(flag("algorithm") ?? "csprng-256-base64url")
    const kind = decodeKind(flag("kind") ?? "symmetric_key")
    const provider = flag("provider") ?? inferred.provider
    const shareWithEmails = flagAll("share")
    const rotation: Secret.Rotation = {
      provider,
      managementURL,
      strategy: decodeStrategy(flag("strategy") ?? "auto_internal"),
      cadenceDays: Number(flag("cadence-days") ?? "90"),
    }
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(
          await vault.generate({
            actor,
            scope: "personal",
            name,
            kind,
            algorithm,
            allowedHosts: hosts,
            injection: inferred.injection,
            rotation,
            shareWithEmails,
          }),
        )
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/generate", {
        name,
        kind,
        algorithm,
        allowed_hosts: hosts,
        injection: inferred.injection,
        rotation: {
          provider: rotation.provider,
          management_url: rotation.managementURL,
          strategy: rotation.strategy,
          cadence_days: rotation.cadenceDays,
        },
        share_with_emails: shareWithEmails,
      })}\n`,
    )
    return
  }

  if (command === "create") {
    const name = flag("name") ?? ""
    if (!name)
      throw new Error("Usage: terces create --name <NAME> [--host <h>] [--rotation-url <url>] [--stdin|--clipboard]")
    const inferred = SecretImporter.inferProviderSpec(name)
    const hosts = flagAll("host").length > 0 ? flagAll("host") : [...inferred.allowedHosts]
    const managementURL = flag("rotation-url") ?? inferred.managementURL
    const kind = decodeKind(flag("kind") ?? inferred.kind)
    const provider = flag("provider") ?? inferred.provider
    const shareWithEmails = flagAll("share")
    const value = await readPrivateSecretValue(name)
    if (!value) throw new Error("Secret value cannot be empty.")
    const rotation: Secret.Rotation = {
      provider,
      managementURL,
      strategy: decodeStrategy(flag("strategy") ?? inferred.strategy),
      cadenceDays: Number(flag("cadence-days") ?? "90"),
    }
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(
          await vault.create({
            actor,
            scope: "personal",
            name,
            kind,
            value,
            allowedHosts: hosts,
            injection: inferred.injection,
            rotation,
            shareWithEmails,
          }),
        )
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/create", {
        name,
        kind,
        value,
        allowed_hosts: hosts,
        injection: inferred.injection,
        rotation: {
          provider: rotation.provider,
          management_url: rotation.managementURL,
          strategy: rotation.strategy,
          cadence_days: rotation.cadenceDays,
        },
        share_with_emails: shareWithEmails,
      })}\n`,
    )
    return
  }

  if (command === "share") {
    const secretID = Secret.ID.make(args[1] ?? "")
    const granteeEmail = flag("to")
    const rawCaps = flagAll("capability")
    const capabilities = decodeCapabilities(rawCaps.length > 0 ? rawCaps : ["use"])
    if (!granteeEmail) throw new Error("Usage: terces share <sec_...> --to <email>")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(await vault.share({ actor, secretID, granteeEmail, capabilities }))
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/share", {
        secret_id: secretID,
        grantee_email: granteeEmail,
        capabilities,
      })}\n`,
    )
    return
  }

  if (command === "revoke") {
    const secretID = Secret.ID.make(args[1] ?? "")
    const granteeEmail = flag("from")
    if (!granteeEmail) throw new Error("Usage: terces revoke <sec_...> --from <email>")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(await vault.revokeAccess({ actor, secretID, granteeEmail }))
      } finally {
        store.close()
      }
      return
    }
    const body = { secret_id: secretID, grantee_email: granteeEmail }
    process.stdout.write(`${await callRemoteText("POST", "/api/secrets/revoke-access", body)}\n`)
    return
  }

  if (command === "compare") {
    const secretID = Secret.ID.make(args[1] ?? "")
    const candidateValue = await readPrivateSecretValue(secretID)
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(await vault.compare({ actor, secretID, candidateValue }))
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/compare", { secret_id: secretID, value: candidateValue })}\n`,
    )
    return
  }

  if (command === "rotate") {
    const secretID = Secret.ID.make(args[1] ?? "")
    const algoRaw = flag("algorithm")
    const algorithm = algoRaw ? decodeAlgorithm(algoRaw) : undefined
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(await vault.rotate({ actor, secretID, ...(algorithm ? { algorithm } : null) }))
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/rotate", {
        secret_id: secretID,
        ...(algorithm ? { algorithm } : null),
      })}\n`,
    )
    return
  }

  if (command === "audit") {
    const revokedEmail = flag("revoked-email")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        const audit = await vault.audit({ actor })
        const offboarding = revokedEmail ? await vault.offboardingQueue({ actor, revokedEmail }) : undefined
        printJson(offboarding ? { ...audit, offboarding } : audit)
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(`${await callRemoteText("GET", "/api/secrets/audit")}\n`)
    return
  }

  if (command === "import-1password") {
    const dryRun = hasFlag("dry-run")
    const allEnvs = hasFlag("all-environments")
    const envFile = flag("env-file")
    const useStdin = hasFlag("stdin")
    const shareWithEmails = flagAll("share")
    const defaultHost = flag("default-host")
    const defaultManagementURL = flag("default-rotation-url")
    if (!allEnvs && !envFile && !useStdin) {
      throw new Error(COMMAND_HELP["import-1password"] ?? "Pass --all-environments, --env-file, or --stdin.")
    }
    if (allEnvs) {
      if (!localMode) {
        throw new Error("--all-environments currently requires --local.")
      }
      const listProc = Bun.spawn(["op", "environment", "list", "--format=json"], { stdout: "pipe", stderr: "pipe" })
      const [listOut, listErr, listCode] = await Promise.all([
        new Response(listProc.stdout).text(),
        new Response(listProc.stderr).text(),
        listProc.exited,
      ])
      if (listCode !== 0) throw new Error(`op environment list failed: ${listErr.trim()}`)
      const envs = decodeOpEnvList(listOut)
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        const summary: Array<{
          readonly environment: string
          readonly imported: number
          readonly skipped: number
          readonly error?: string
        }> = []
        for (const envItem of envs) {
          if (!isValidOpEnvID(envItem.id)) {
            summary.push({
              environment: envItem.name,
              imported: 0,
              skipped: 0,
              error: "Invalid 1Password environment ID",
            })
            continue
          }
          const prefix = envItem.name.trim().replaceAll(/\s+/gu, "-")
          const secretProc = Bun.spawn(
            ["op", "environment", "secret", "list", envItem.id, "--reveal", "--format=dotenv"],
            { stdout: "pipe", stderr: "pipe" },
          )
          const [dotenvText, secretErr, secretCode] = await Promise.all([
            new Response(secretProc.stdout).text(),
            new Response(secretProc.stderr).text(),
            secretProc.exited,
          ])
          if (secretCode !== 0) {
            summary.push({
              environment: envItem.name,
              imported: 0,
              skipped: 0,
              error: secretErr.trim() || `op environment secret list exited with code ${secretCode}`,
            })
            continue
          }
          const entries = SecretImporter.parseEnvEntries(dotenvText)
          const report = await SecretImporter.importEnvEntries({
            vault,
            actor,
            scope: "personal",
            entries,
            shareWithEmails,
            defaultHost,
            defaultManagementURL,
            envPrefix: prefix,
            dryRun,
          })
          summary.push({ environment: envItem.name, imported: report.imported.length, skipped: report.skipped.length })
        }
        printJson({ environmentsProcessed: envs.length, summary })
      } finally {
        store.close()
      }
      return
    }
    const content = useStdin ? await new Response(Bun.stdin.stream()).text() : fs.readFileSync(envFile ?? "", "utf8")
    const entries = SecretImporter.parseEnvEntries(content)
    const envPrefix = flag("env-name")
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson(
          await SecretImporter.importEnvEntries({
            vault,
            actor,
            scope: "personal",
            entries,
            resolveOpReference,
            shareWithEmails,
            defaultHost,
            defaultManagementURL,
            envPrefix,
            dryRun,
          }),
        )
      } finally {
        store.close()
      }
      return
    }
    const imported: Array<unknown> = []
    const skipped: Array<{ readonly name: string; readonly reason: string }> = []
    for (const entry of entries) {
      const inferred = SecretImporter.inferProviderSpec(entry.name, { defaultHost, defaultManagementURL })
      if (dryRun) {
        imported.push({
          name: entry.name,
          provider: inferred.provider,
          allowedHosts: inferred.allowedHosts,
          dryRun: true,
        })
        continue
      }
      let resolvedValue: string | undefined
      try {
        resolvedValue = entry.isOpReference ? await resolveOpReference(entry.rawValue) : entry.rawValue
        const res = decodeRemoteCreateResp(
          await callRemoteText("POST", "/api/secrets/create", {
            name: entry.name,
            kind: inferred.kind,
            value: resolvedValue,
            allowed_hosts: inferred.allowedHosts,
            injection: inferred.injection,
            rotation: {
              provider: inferred.provider,
              management_url: inferred.managementURL,
              strategy: inferred.strategy,
              cadence_days: 90,
            },
            share_with_emails: shareWithEmails,
          }),
        )
        imported.push({ name: entry.name, id: res.metadata.id, ref: res.metadata.ref, dryRun: false })
      } catch (error) {
        const rawReason = error instanceof Error ? error.message : String(error)
        const scrubList = resolvedValue ? [entry.rawValue, resolvedValue] : [entry.rawValue]
        skipped.push({ name: entry.name, reason: SecretCrypto.scrubSecrets(rawReason, scrubList) })
      }
    }
    printJson({ imported, skipped })
    return
  }

  if (command === "push-cf") {
    const workerName = flag("worker") ?? ""
    const accountID = flag("account-id") ?? process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? ""
    const secretSpecs = flagAll("secret")
    const cfTokenSecret = flag("cf-token-secret")
    if (!workerName || !accountID || secretSpecs.length === 0) {
      throw new CliError("Missing required flags for push-cf.", {
        code: "INVALID_ARGS",
        hint: "Usage: terces push-cf --worker <name> --account-id <32-hex-id> --secret <NAME[:BINDING]> [--local]",
      })
    }
    const parsedSpecs = secretSpecs.map((spec) => {
      const sep = spec.indexOf(":")
      return sep > 0
        ? { secret: spec.slice(0, sep).trim(), bindingName: spec.slice(sep + 1).trim() }
        : { secret: spec.trim() }
    })
    if (localMode) {
      const { vault, store, actor } = openLocalSqliteVault()
      try {
        printJson({
          ok: true,
          ...(await vault.pushCloudflareSecrets({
            actor,
            accountID,
            workerName,
            secrets: parsedSpecs,
            ...(cfTokenSecret ? { cfTokenSecret } : null),
          })),
        })
      } finally {
        store.close()
      }
      return
    }
    process.stdout.write(
      `${await callRemoteText("POST", "/api/secrets/push-cloudflare", {
        account_id: accountID,
        worker: workerName,
        secrets: secretSpecs,
        ...(cfTokenSecret ? { cf_token_secret: cfTokenSecret } : null),
      })}\n`,
    )
    return
  }

  if (command === "sync") {
    const dryRun = hasFlag("dry-run")
    const overwrite = hasFlag("overwrite")
    const filters = flagAll("name").map((item) => item.toLowerCase())
    const shareWithEmails = flagAll("share")
    const { vault, store, dbPath, actor } = openLocalSqliteVault()
    try {
      const rows = (await store.listSecrets()).filter((row) => !row.deletedAt)
      const selected: Array<Secret.Metadata> = []
      for (const row of rows) {
        const found = await vault.find({ actor, queries: [row.name] })
        const meta = found.matches.find((item) => item.id === row.id)
        if (!meta) continue
        if (filters.length > 0 && !filters.some((f) => meta.name.toLowerCase().includes(f))) continue
        selected.push(meta)
      }
      const remoteNames = new Set<string>()
      if (!dryRun && !overwrite && selected.length > 0) {
        const res = decodeRemoteFindResp(
          await callRemoteText("POST", "/api/secrets/find", { queries: selected.map((m) => m.name) }),
        )
        for (const match of res.matches) remoteNames.add(match.name)
      }
      const synced: Array<unknown> = []
      const skipped: Array<{ readonly name: string; readonly reason: string }> = []
      for (const meta of selected) {
        if (!overwrite && remoteNames.has(meta.name)) {
          skipped.push({ name: meta.name, reason: "already exists in remote vault" })
          continue
        }
        if (dryRun) {
          synced.push({ name: meta.name, localId: meta.id, allowedHosts: meta.allowedHosts, dryRun: true })
          continue
        }
        const bindings = await vault.resolveSandboxBindings({ actor, secretIDs: [meta.id] })
        const binding = bindings[0]
        if (!binding) continue
        const res = decodeRemoteCreateResp(
          await callRemoteText("POST", "/api/secrets/create", {
            name: meta.name,
            kind: meta.kind,
            value: binding.value,
            allowed_hosts: meta.allowedHosts,
            injection: meta.injection,
            rotation: {
              provider: meta.rotation.provider,
              management_url: meta.rotation.managementURL,
              strategy: meta.rotation.strategy,
              cadence_days: meta.rotation.cadenceDays,
            },
            share_with_emails: shareWithEmails,
          }),
        )
        synced.push({ name: meta.name, localId: meta.id, remoteId: res.metadata.id, ref: res.metadata.ref })
      }
      printJson({ dbPath, syncedCount: synced.length, skippedCount: skipped.length, synced, skipped })
    } finally {
      store.close()
    }
    return
  }

  if (command === "run") {
    const sep = args.indexOf("--")
    if (sep === -1 || sep === args.length - 1) {
      throw new Error(COMMAND_HELP.run ?? "Usage: terces run --secret <sec_...|NAME> -- <command...>")
    }
    if (flagArgs.some((arg) => arg === "--reveal" || arg.startsWith("--reveal=")))
      return runRevealed(args.slice(sep + 1))
    const secretRefs = [...flagAll("secret"), ...flagAll("name")]
    const configRefs = flagAll("config")
    if (secretRefs.length === 0 && configRefs.length === 0) {
      throw new CliError("Pass at least one --secret <sec_...|NAME> or --config <sec_...|NAME>.", {
        code: "INVALID_ARGS",
        hint: "Example: terces run --config CLOUDFLARE_ACCOUNT_ID --secret CLOUDFLARE_API_TOKEN -- <cmd>",
      })
    }
    const allowMissing = hasFlag("allow-missing")
    const useLocalRun = localMode || Boolean(flag("db") ?? flag("store") ?? process.env.TERCES_DB)

    if (!useLocalRun) {
      let remoteSessionID: Secret.SessionID | undefined
      let autoTempDir: string | undefined
      try {
        const childEnv = childEnvironment()
        const secretIDs: Array<Secret.ID> = []
        for (const ref of configRefs) {
          try {
            const raw = await callRemoteText("POST", "/api/config/get", { id_or_name: ref })
            const parsed = decodeRemoteConfigGetResp(raw)
            const envName = ref.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase()
            childEnv[envName] = parsed.value
          } catch (err) {
            if (allowMissing) continue
            throw err
          }
        }
        if (secretRefs.length > 0) {
          const rawFind = await callRemoteText("POST", "/api/secrets/find", { queries: [] })
          const found = decodeRemoteFindFullResp(rawFind)
          for (const ref of secretRefs) {
            const match = /^sec_[a-z0-9]+$/u.test(ref)
              ? found.matches.find((m) => m.id === ref)
              : found.matches.find((m) => m.name.toLowerCase() === ref.toLowerCase())
            if (!match) {
              if (allowMissing) continue
              throw new CliError(`Secret "${ref}" not found in remote vault.`, {
                code: "NOT_FOUND",
                hint: `Run 'terces find ${ref}' or pass --local to use the local SQLite vault.`,
              })
            }
            if (Secret.isConfigKind(match.kind) && match.value !== undefined) {
              childEnv[match.name.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase()] = match.value
              continue
            }
            secretIDs.push(match.id)
          }
        }
        if (secretIDs.length > 0) {
          const rawSess = await callRemoteText("POST", "/api/sessions", {
            secret_ids: secretIDs,
            ttl_seconds: 3600,
            label: "remote-run",
          })
          const sess = decodeRemoteSessionRunResp(rawSess)
          remoteSessionID = sess.session.id
          for (const [k, v] of Object.entries(sess.env)) {
            childEnv[k] = v
          }
        }
        const userEnvFile = flag("env-file")
        const manifestJson = JSON.stringify({ remoteSessionID, envKeys: Object.keys(childEnv) }, null, 2)
        if (userEnvFile) {
          const fd = fs.openSync(
            userEnvFile,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
            0o600,
          )
          try {
            fs.fchmodSync(fd, 0o600)
            fs.writeSync(fd, manifestJson)
          } finally {
            fs.closeSync(fd)
          }
          childEnv.TERCES_FILE = userEnvFile
        } else {
          autoTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-"))
          fs.chmodSync(autoTempDir, 0o700)
          const virtualFilePath = path.join(autoTempDir, "manifest.json")
          const fd = fs.openSync(
            virtualFilePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
            0o600,
          )
          try {
            fs.writeSync(fd, manifestJson)
          } finally {
            fs.closeSync(fd)
          }
          childEnv.TERCES_FILE = virtualFilePath
        }
        await runScrubbed(args.slice(sep + 1), childEnv, [])
      } finally {
        if (autoTempDir) {
          try {
            fs.rmSync(autoTempDir, { recursive: true, force: true })
          } catch {
            // Ignore already-removed temp directory
          }
        }
        if (remoteSessionID) {
          await callRemoteText("POST", `/api/sessions/${remoteSessionID}/revoke`, {}).catch(() => {})
        }
      }
      return
    }

    const { vault, store, actor } = openLocalSqliteVault()
    let created: Awaited<ReturnType<typeof vault.createSandboxSession>> | undefined
    let server: ReturnType<typeof Bun.serve> | undefined
    let autoTempDir: string | undefined
    try {
      const secretIDs: Array<Secret.ID> = []
      const plainConfigs: Array<{ readonly envName: string; readonly value: string }> = []
      for (const ref of configRefs) {
        try {
          const cfg = await vault.getConfig({ actor, idOrName: ref })
          plainConfigs.push({
            envName: cfg.metadata.name.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase(),
            value: cfg.value,
          })
        } catch (err) {
          if (allowMissing) continue
          throw err
        }
      }
      for (const ref of secretRefs) {
        if (/^sec_[a-z0-9]+$/u.test(ref)) {
          const found = await vault.find({ actor, queries: [] })
          const match = found.matches.find((m) => m.id === ref)
          if (match && Secret.isConfigKind(match.kind) && match.value !== undefined) {
            plainConfigs.push({
              envName: match.name.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase(),
              value: match.value,
            })
            continue
          }
          secretIDs.push(Secret.ID.make(ref))
        } else {
          const found = await vault.find({ actor, queries: [ref] })
          const exact = found.matches.find((m) => m.name.toLowerCase() === ref.toLowerCase()) ?? found.matches[0]
          if (!exact) {
            if (allowMissing) continue
            throw new Error(`Secret "${ref}" not found in local SQLite vault.`)
          }
          if (Secret.isConfigKind(exact.kind) && exact.value !== undefined) {
            plainConfigs.push({
              envName: exact.name.replaceAll(/[^A-Za-z0-9_]/gu, "_").toUpperCase(),
              value: exact.value,
            })
            continue
          }
          secretIDs.push(exact.id)
        }
      }
      created =
        secretIDs.length > 0
          ? await vault.createSandboxSession({ actor, secretIDs, ttlSeconds: 3600, label: "local-run" })
          : undefined
      const resolved = created ? await vault.resolveSandboxSession(created.token) : undefined
      const activeSession = created
      server =
        activeSession && resolved
          ? Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch(req) {
                const url = new URL(req.url)
                const match = /^\/p\/([^/]+)\/([^/]+)(?:\/(.*))?$/u.exec(url.pathname)
                if (!match) return new Response("Not Found", { status: 404 })
                const sessionToken = match[1] ?? ""
                const secretID = match[2] ?? ""
                const upstreamPath = match[3] ?? ""
                if (!SecretCrypto.constantTimeEqual(sessionToken, activeSession.token)) {
                  return new Response("Not Found", { status: 404 })
                }
                if (!resolved.bindings.some((b) => b.secretID === secretID)) {
                  return new Response("Not Found", { status: 404 })
                }
                return handleBaseUrlReverseProxy(req, secretID, upstreamPath, { bindings: resolved.bindings })
              },
            })
          : undefined
      const childEnv = childEnvironment()
      for (const cfg of plainConfigs) {
        childEnv[cfg.envName] = cfg.value
      }
      const virtualManifest: Record<
        string,
        { readonly id: Secret.ID; readonly placeholder: string; readonly proxyUrl: string }
      > = {}
      if (created && server) {
        for (const b of created.bindings) {
          const proxyUrl = `http://127.0.0.1:${server.port}/p/${created.token}/${b.secretID}`
          childEnv[b.envName] = b.placeholder
          childEnv[`${b.envName}_PROXY_URL`] = proxyUrl
          if (b.envName === "OPENAI_API_KEY") childEnv.OPENAI_BASE_URL = `${proxyUrl}/v1`
          if (b.envName === "ANTHROPIC_API_KEY") childEnv.ANTHROPIC_BASE_URL = proxyUrl
          if (b.envName === "STRIPE_SECRET_KEY") childEnv.STRIPE_API_BASE = proxyUrl
          virtualManifest[b.envName] = { id: b.secretID, placeholder: b.placeholder, proxyUrl }
        }
      }
      const userEnvFile = flag("env-file")
      let virtualFilePath: string
      const manifestJson = JSON.stringify({ secrets: virtualManifest }, null, 2)
      if (userEnvFile) {
        virtualFilePath = userEnvFile
        const fd = fs.openSync(
          virtualFilePath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
          0o600,
        )
        try {
          fs.fchmodSync(fd, 0o600)
          fs.writeSync(fd, manifestJson)
        } finally {
          fs.closeSync(fd)
        }
      } else {
        autoTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "terces-"))
        fs.chmodSync(autoTempDir, 0o700)
        virtualFilePath = path.join(autoTempDir, "manifest.json")
        const fd = fs.openSync(
          virtualFilePath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          0o600,
        )
        try {
          fs.writeSync(fd, manifestJson)
        } finally {
          fs.closeSync(fd)
        }
      }
      childEnv.TERCES_FILE = virtualFilePath
      await runScrubbed(args.slice(sep + 1), childEnv, resolved?.bindings.map((b) => b.value) ?? [])
    } finally {
      if (autoTempDir) {
        try {
          fs.rmSync(autoTempDir, { recursive: true, force: true })
        } catch {
          // Ignore already-removed temp directory
        }
      }
      if (created) await vault.revokeSandboxSession({ actor, sessionID: created.session.id }).catch(() => {})
      if (server) void server.stop(true)
      store.close()
    }
    return
  }

  throw new CliError(`Unknown command: ${command}.`, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'terces --help' for core commands or 'terces help --all' for all commands.",
  })
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  const payload =
    error instanceof CliError
      ? {
          ok: false,
          error: message,
          ...(error.code ? { code: error.code } : null),
          ...(error.hint ? { hint: error.hint } : null),
        }
      : { ok: false, error: message }
  console.error(JSON.stringify(payload))
  process.exit(1)
})
