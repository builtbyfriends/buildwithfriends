#!/usr/bin/env bun
import { stat } from "node:fs/promises"
import { basename, extname, resolve } from "node:path"
import { parseArgs } from "node:util"

type Transport = "auto" | "braid" | "r2"
type ResolvedTransport = "braid" | "r2"
type ProofKind = "image" | "video" | "link"

type ProofItem = {
  file: string
  key: string
  url: string
  sha256: string
  kind: ProofKind
  mime: string
  label: string
  trailer: string
  markdown: string
}

type BraidProofResponse = {
  key: string
  url: string
  kind?: ProofKind
  label?: string
  trailer?: string
  markdown?: string
}

type Config = {
  files: string[]
  labels: string[]
  via: Transport
  braidUrl: string | undefined
  braidAuth: string | undefined
  changeId: string | undefined
  bucket: string
  publicUrl: string
  prefix: string
  dryRun: boolean
  json: boolean
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".film": "application/octet-stream",
}

const USAGE = `Usage: bun script/proof.ts <file1> [file2 ...] [options]

Options:
  --label <text>       Label for proof item (repeatable; defaults to humanized filename)
  --via <mode>         Upload transport: auto | braid | r2 (default: auto)
  --braid <url>          Braid Hub URL (overrides BRAID_URL; uses BRAID_AUTH bearer token)
  --change <id>        Braid change ID to attach via X-Proof-Change header
  --bucket <name>      R2 bucket name (default: BWF_PROOF_BUCKET or bwf-proof)
  --public-url <url>   Public base URL (default: BWF_PROOF_URL or https://proof.buildwithfriends.dev)
  --prefix <slug>      Key prefix slug (default: current git branch or repo name)
  --dry-run            Compute keys, URLs, and tags without uploading
  --json               Emit JSON with uploaded items, trailers, and markdown
  -h, --help           Show this help message`

const config = await parseConfig(process.argv.slice(2))
const transport = config.dryRun ? undefined : resolveTransport(config)
const date = new Date().toISOString().slice(0, 10)
const items: ProofItem[] = []

for (let i = 0; i < config.files.length; i++) {
  const inputPath = config.files[i]
  if (inputPath?.includes(".failed.")) {
    console.error(`${inputPath} is a film that failed, so it's no proof. Fix what it shows and film again.`)
    process.exit(1)
  }
  if (!inputPath) continue
  const label = resolveLabel(inputPath, config.labels, i)
  const item = await processFile(inputPath, label, date, config, transport)
  items.push(item)
}

const trailers = items.map((item) => item.trailer)
const markdown = formatProofMarkdown(items)

if (config.dryRun) {
  console.error("[dry-run] no files uploaded")
}

if (config.json) {
  console.log(JSON.stringify({ items, trailers, markdown }, null, 2))
  process.exit(0)
}

console.log(trailers.join("\n"))
console.log("")
console.log(markdown)

async function parseConfig(args: string[]): Promise<Config> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      label: { type: "string", multiple: true },
      via: { type: "string", default: "auto" },
      braid: { type: "string" },
      change: { type: "string" },
      bucket: { type: "string" },
      "public-url": { type: "string" },
      prefix: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (parsed.values.help) {
    console.log(USAGE)
    process.exit(0)
  }

  if (parsed.positionals.length === 0) {
    fail(`Missing input file(s).\n\n${USAGE}`)
  }

  const via = parseTransport(parsed.values.via ?? "auto")
  const rawPrefix = parsed.values.prefix ?? (await defaultPrefix())
  const prefix = sanitizeSlug(rawPrefix) || "proof"
  const changeId = parsed.values.change?.trim() || undefined
  if (changeId && !/^[a-zA-Z0-9_-]+$/u.test(changeId)) {
    fail(`Invalid --change value "${changeId}". Expected [a-zA-Z0-9_-]+.`)
  }

  return {
    files: parsed.positionals,
    labels: parsed.values.label ?? [],
    via,
    braidUrl: stripTrailingSlash(parsed.values.braid ?? process.env.BRAID_URL),
    braidAuth: process.env.BRAID_AUTH?.trim() || undefined,
    changeId,
    bucket: parsed.values.bucket ?? process.env.BWF_PROOF_BUCKET ?? "bwf-proof",
    publicUrl:
      stripTrailingSlash(
        parsed.values["public-url"] ?? process.env.BWF_PROOF_URL ?? "https://proof.buildwithfriends.dev",
      ) ?? "https://proof.buildwithfriends.dev",
    prefix,
    dryRun: parsed.values["dry-run"] ?? false,
    json: parsed.values.json ?? false,
  }
}

function parseTransport(value: string): Transport {
  if (value === "auto" || value === "braid" || value === "r2") return value
  return fail(`Invalid --via value "${value}". Expected one of: auto, braid, r2.`)
}

function resolveTransport(cfg: Config): ResolvedTransport {
  const hasBraid = Boolean(cfg.braidUrl && cfg.braidAuth)
  const hasCf = Boolean(Bun.which("cf"))

  if (cfg.via === "braid") {
    if (hasBraid) return "braid"
    return fail("Transport 'braid' requires BRAID_URL (or --braid) and BRAID_AUTH to be set.")
  }

  if (cfg.via === "r2") {
    if (hasCf) return "r2"
    return fail("Transport 'r2' requires the Cloudflare 'cf' CLI on PATH (run 'cf auth login').")
  }

  if (hasBraid) return "braid"
  if (hasCf) return "r2"

  return fail(
    [
      "No proof upload transport is configured. Set one of:",
      "  1. Braid Hub:        BRAID_URL (or --braid) and BRAID_AUTH",
      "  2. Cloudflare CLI: install 'cf' on PATH and run 'cf auth login'",
      "Or pass --dry-run to preview keys, URLs, and tags without uploading.",
    ].join("\n"),
  )
}

async function processFile(
  inputPath: string,
  label: string,
  date: string,
  cfg: Config,
  transport: ResolvedTransport | undefined,
): Promise<ProofItem> {
  const fullPath = resolve(inputPath)
  const info = await stat(fullPath).catch(() => undefined)
  if (!info) return fail(`File not found: ${inputPath}`)
  if (!info.isFile()) return fail(`Not a regular file: ${inputPath}`)
  if (info.size === 0) return fail(`File is empty: ${inputPath}`)

  const file = Bun.file(fullPath)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const name = basename(fullPath)
  const mime = detectMime(name)
  const kind = detectKind(mime)
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const hash = sha256.slice(0, 12)
  const key = `${date}/${cfg.prefix}/${hash}-${sanitizeFilename(name)}`

  if (!transport) {
    const url = `${cfg.publicUrl}/${key}`
    return buildProofItem(inputPath, key, url, sha256, kind, mime, label)
  }

  if (transport === "braid") {
    return uploadViaBraid(inputPath, name, bytes, sha256, mime, kind, label, cfg)
  }

  const url = await uploadViaCf(fullPath, key, mime, cfg)
  return buildProofItem(inputPath, key, url, sha256, kind, mime, label)
}

/** A header takes no character above ÿ, such as "…" or a curly quote, so it carries the bytes of the text. */
function headerText(text: string) {
  return Buffer.from(text, "utf8").toString("latin1")
}

async function uploadViaBraid(
  inputPath: string,
  filename: string,
  bytes: Uint8Array<ArrayBuffer>,
  sha256: string,
  mime: string,
  fallbackKind: ProofKind,
  label: string,
  cfg: Config,
): Promise<ProofItem> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.braidAuth}`,
    "Content-Type": mime,
    "X-Proof-Filename": headerText(filename),
    "X-Proof-Label": headerText(label),
  }
  if (cfg.changeId) {
    headers["X-Proof-Change"] = cfg.changeId
  }

  const response = await fetch(`${cfg.braidUrl}/proof`, {
    method: "POST",
    headers,
    body: bytes,
  })

  if (!response.ok) {
    const body = (await response.text()).trim()
    return fail(`Braid proof upload failed (${response.status} ${response.statusText}): ${body || "empty response"}`)
  }

  const data = parseBraidProofResponse(await response.json())
  if (!data) {
    return fail("Braid proof upload returned invalid JSON: missing 'key' or 'url'.")
  }

  const resolvedKind = data.kind ?? fallbackKind
  const resolvedLabel = data.label ?? label
  return {
    file: inputPath,
    key: data.key,
    url: data.url,
    sha256,
    kind: resolvedKind,
    mime,
    label: resolvedLabel,
    trailer: data.trailer ?? formatTrailer(resolvedLabel, data.url),
    markdown: data.markdown ?? formatMarkdownItem(resolvedKind, resolvedLabel, data.url),
  }
}

async function uploadViaCf(fullPath: string, key: string, mime: string, cfg: Config): Promise<string> {
  const proc = Bun.spawn(
    ["cf", "r2", "objects", "put", key, "--bucket-name", cfg.bucket, "--content-type", mime, "--file", fullPath],
    { stdout: "pipe", stderr: "pipe" },
  )
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    const stderr = (await new Response(proc.stderr).text()).trim()
    return fail(`cf r2 objects put failed (exit ${exitCode}): ${stderr || "unknown error"}`)
  }
  return `${cfg.publicUrl}/${key}`
}

function buildProofItem(
  file: string,
  key: string,
  url: string,
  sha256: string,
  kind: ProofKind,
  mime: string,
  label: string,
): ProofItem {
  return {
    file,
    key,
    url,
    sha256,
    kind,
    mime,
    label,
    trailer: formatTrailer(label, url),
    markdown: formatMarkdownItem(kind, label, url),
  }
}

function formatTrailer(label: string, url: string): string {
  return `Proof: ${label} | ${url}`
}

function formatMarkdownItem(kind: ProofKind, label: string, url: string): string {
  if (kind === "image") return `![${label}](${url})`
  return `[proof: ${label}](${url})`
}

function formatProofMarkdown(list: ProofItem[]): string {
  const lines = list.map((item) => `- ${item.markdown}`)
  return ["## Proof", ...lines].join("\n")
}

function detectMime(filename: string): string {
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream"
}

function detectKind(mime: string): ProofKind {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  return "link"
}

function resolveLabel(inputPath: string, labels: string[], index: number): string {
  if (labels.length === 1 && labels[0]) return labels[0]
  if (labels[index]) return labels[index]
  return humanizeFilename(basename(inputPath))
}

function humanizeFilename(filename: string): string {
  const stem = filename.slice(0, filename.length - extname(filename).length)
  const words = stem.replaceAll(/[-_]+/g, " ").replaceAll(/\s+/g, " ").trim()
  if (!words) return filename
  return words[0].toUpperCase() + words.slice(1)
}

function sanitizeSlug(input: string): string {
  return input
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-|-$/g, "")
}

function sanitizeFilename(input: string): string {
  const clean = input
    .replaceAll(/[^a-zA-Z0-9._-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-|-$/g, "")
  return clean || "proof"
}

function stripTrailingSlash(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/\/+$/, "")
}

async function defaultPrefix(): Promise<string> {
  const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"])
  if (branch && branch !== "HEAD") return branch
  const root = await runGit(["rev-parse", "--show-toplevel"])
  if (root) return basename(root)
  return basename(process.cwd())
}

async function runGit(args: string[]): Promise<string | undefined> {
  if (!Bun.which("git")) return undefined
  const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "ignore" })
  const exitCode = await proc.exited
  if (exitCode !== 0) return undefined
  const out = (await new Response(proc.stdout).text()).trim()
  return out || undefined
}

function parseBraidProofResponse(raw: unknown): BraidProofResponse | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const key = "key" in raw && typeof raw.key === "string" ? raw.key : undefined
  const url = "url" in raw && typeof raw.url === "string" ? raw.url : undefined
  if (!key || !url) return undefined
  const rawKind = "kind" in raw ? raw.kind : undefined
  const kind: ProofKind | undefined =
    rawKind === "image" || rawKind === "video" || rawKind === "link" ? rawKind : undefined
  return {
    key,
    url,
    kind,
    label: "label" in raw && typeof raw.label === "string" ? raw.label : undefined,
    trailer: "trailer" in raw && typeof raw.trailer === "string" ? raw.trailer : undefined,
    markdown: "markdown" in raw && typeof raw.markdown === "string" ? raw.markdown : undefined,
  }
}

function fail(message: string): never {
  console.error(`proof: ${message}`)
  process.exit(1)
}
