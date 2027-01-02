#!/usr/bin/env bun

// Migration-first deploy runner for BWF Cloudflare Workers.
// Enforces that Drizzle Postgres migrations (`packages/db` `bun run db:migrate`)
// succeed before any Hyperdrive/Postgres-backed Worker (`chat`, `auth`, `api`) is deployed.
//
// Usage:
//   bun script/deploy-services.ts [service...] [--changed] [--since <ref>] [--dry-run] [--migrate-only] [--no-migrate]
//
// Examples:
//   bun script/deploy-services.ts                 # migrate + deploy all 9 services in dependency order
//   bun script/deploy-services.ts --changed       # smart deploy: only services affected since HEAD~1 / GITHUB_EVENT_BEFORE
//   bun script/deploy-services.ts auth api        # migrate + deploy auth and api
//   bun script/deploy-services.ts --migrate-only  # apply pending migrations only
//   bun script/deploy-services.ts api --dry-run   # validate DATABASE_URL and print plan

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { BWF_CF } from "../services/cf-base.mjs"

const ROOT = path.resolve(import.meta.dir, "..")

const ALL_APP_SERVICES = [
  "secret-vault",
  "app-sandbox",
  "agent-cli-runner",
  "ai",
  "chat",
  "users",
  "auth",
  "api",
  "braid-gate",
  "qa-mailbox",
] as const
const VALID_SERVICES = new Set<string>(ALL_APP_SERVICES)
const DB_BACKED_SERVICES = new Set<string>(["chat", "auth", "api"])

function serviceDirectory(service: string): string {
  if (service === "secret-vault") return path.join(ROOT, "packages", "terces")
  return path.join(ROOT, "services", service)
}

function serviceLabel(service: string): string {
  return service === "secret-vault" ? "packages/terces" : `services/${service}`
}

function readWorkspaceDeps(pkgJsonPath: string): { readonly name?: string; readonly deps: ReadonlyArray<string> } {
  if (!existsSync(pkgJsonPath)) return { deps: [] }
  const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
  if (typeof parsed !== "object" || parsed === null) return { deps: [] }
  const record = parsed as {
    readonly name?: string
    readonly dependencies?: Readonly<Record<string, string>>
    readonly peerDependencies?: Readonly<Record<string, string>>
  }
  const deps = [...Object.keys(record.dependencies ?? {}), ...Object.keys(record.peerDependencies ?? {})].filter(
    (dep) => dep.startsWith("@bwf/"),
  )
  return { name: typeof record.name === "string" ? record.name : undefined, deps }
}

function buildPackageDependents(): ReadonlyMap<string, ReadonlyArray<string>> {
  const pkgNameByDir = new Map<string, string>()
  const pkgDepsByName = new Map<string, ReadonlyArray<string>>()
  const packagesRoot = path.join(ROOT, "packages")
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const info = readWorkspaceDeps(path.join(packagesRoot, entry.name, "package.json"))
    if (!info.name) continue
    pkgNameByDir.set(`packages/${entry.name}/`, info.name)
    pkgDepsByName.set(info.name, info.deps)
  }

  const serviceClosure = new Map<string, ReadonlySet<string>>()
  for (const service of ALL_APP_SERVICES) {
    const visited = new Set<string>()
    const queue = [...readWorkspaceDeps(path.join(serviceDirectory(service), "package.json")).deps]
    while (queue.length > 0) {
      const next = queue.pop()
      if (!next || visited.has(next)) continue
      visited.add(next)
      for (const transitive of pkgDepsByName.get(next) ?? []) queue.push(transitive)
    }
    serviceClosure.set(service, visited)
  }

  const map = new Map<string, ReadonlyArray<string>>()
  for (const [prefix, pkgName] of pkgNameByDir) {
    const dependents = ALL_APP_SERVICES.filter((service) => serviceClosure.get(service)?.has(pkgName))
    if (dependents.length > 0) map.set(prefix, dependents)
  }
  return map
}

const GLOBAL_DEPLOY_FILES = new Set([
  "bun.lock",
  "services/cf-base.mjs",
  "script/deploy-services.ts",
  ".github/workflows/deploy-services.yml",
])

function computeAffectedServices(changedFiles: ReadonlyArray<string>): ReadonlyArray<string> {
  const sharedPackageDependents = buildPackageDependents()
  const affected = new Set<string>()
  for (const file of changedFiles) {
    if (GLOBAL_DEPLOY_FILES.has(file)) {
      for (const s of ALL_APP_SERVICES) affected.add(s)
      continue
    }
    if (file.startsWith("packages/terces/")) {
      affected.add("secret-vault")
    }
    if (file.startsWith("services/")) {
      const name = file.slice("services/".length).split("/")[0]
      if (name && VALID_SERVICES.has(name)) affected.add(name)
      continue
    }
    for (const [prefix, services] of sharedPackageDependents) {
      if (file.startsWith(prefix)) {
        for (const s of services) affected.add(s)
      }
    }
  }
  return ALL_APP_SERVICES.filter((s) => affected.has(s))
}

async function resolveChangedServices(
  sinceArg?: string,
): Promise<{ readonly base: string; readonly services: ReadonlyArray<string> }> {
  const zeroSha = "0000000000000000000000000000000000000000"
  const envBefore = process.env.GITHUB_EVENT_BEFORE?.trim()
  const base = sinceArg?.trim() || (envBefore && envBefore !== zeroSha ? envBefore : undefined)

  // Missing or zero GITHUB_EVENT_BEFORE (e.g., initial push or coalesced/dropped runs) cannot be safely diffed
  // against HEAD~1 without risking skipped services, so fall back to deploying all services.
  if (!base) {
    console.warn("deploy-services: no base ref (GITHUB_EVENT_BEFORE missing/zero); falling back to all services.")
    return { base: "all", services: [...ALL_APP_SERVICES] }
  }

  const verify = Bun.spawn(["git", "cat-file", "-e", `${base}^{commit}`], {
    cwd: ROOT,
    stdout: "ignore",
    stderr: "ignore",
  })
  if ((await verify.exited) !== 0) {
    console.warn(`deploy-services: base commit ${base} is unreachable; falling back to all services.`)
    return { base, services: [...ALL_APP_SERVICES] }
  }

  const proc = Bun.spawn(["git", "diff", "--name-only", `${base}..HEAD`], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = await new Response(proc.stdout).text()
  const exit = await proc.exited
  if (exit !== 0) {
    console.warn(`deploy-services: git diff ${base}..HEAD failed (exit ${exit}); falling back to all services.`)
    return { base, services: [...ALL_APP_SERVICES] }
  }
  const files = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  return { base, services: computeAffectedServices(files) }
}

const WORKER_NAMES: Record<string, string> = {
  "secret-vault": "bwf-secret-vault",
  "app-sandbox": "bwf-app-sandbox",
  "agent-cli-runner": "bwf-agent-cli-runner",
  ai: "bwf-tenant-opencode",
  chat: "bwf-tenant-social",
  users: "bwf-user-hub",
  auth: "bwf-auth",
  api: "bwf-edge-gateway",
  "braid-gate": "bwf-braid-gate",
  "qa-mailbox": "bwf-qa-mailbox",
}

// Required Worker secrets per service (`SECRET_NAME` or `VAULT_NAME:BINDING_NAME`).
// Missing bindings are pushed blindly from `bwf-secret-vault` via `terces push-cf` after deploy.
const REQUIRED_SECRETS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "app-sandbox": ["GITHUB_APP_PRIVATE_KEY"],
  ai: ["GITHUB_APP_PRIVATE_KEY"],
  chat: ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"],
  auth: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
  api: [
    "AXIOM_API_TOKEN",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_WEBHOOK_SECRET",
    "KET_READ_TOKEN:BRAID_GATE_KEY",
    "BRAID_KEY",
    "LIVEKIT_API_KEY",
    "LIVEKIT_API_SECRET",
    "SECRET_MASTER_KEY",
    "VOICE_SIGNING_SECRET",
  ],
  "braid-gate": ["CONTEXT_HMAC_SALT", "KET_AUTH_TOKEN:BRAID_AUTH_TOKEN", "KET_READ_TOKEN:BRAID_READ_TOKEN"],
  "qa-mailbox": ["QA_MAILBOX_TOKEN"],
}

function parseSecretBindingName(spec: string): string {
  const sep = spec.indexOf(":")
  return sep > 0 ? spec.slice(sep + 1).trim() : spec.trim()
}

async function listWorkerSecretNames(serviceDir: string, workerName: string): Promise<ReadonlySet<string> | undefined> {
  const proc = Bun.spawn(["bunx", "cf", "workers", "secrets", "list", "--worker", workerName, "--json"], {
    cwd: serviceDir,
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: BWF_CF.accountId() },
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = (await new Response(proc.stdout).text()).trim()
  const exit = await proc.exited
  if (exit !== 0 || !stdout) return undefined
  try {
    const parsed: unknown = JSON.parse(stdout)
    const items: ReadonlyArray<unknown> = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null && "result" in parsed && Array.isArray(parsed.result)
        ? parsed.result
        : []
    const names = new Set<string>()
    for (const item of items) {
      if (typeof item === "object" && item !== null && "name" in item && typeof item.name === "string") {
        names.add(item.name)
      }
    }
    return names
  } catch {
    return undefined
  }
}

async function syncMissingWorkerSecrets(service: string, serviceDir: string, workerName: string): Promise<void> {
  const required = REQUIRED_SECRETS[service]
  if (!required || required.length === 0) return

  const existing = await listWorkerSecretNames(serviceDir, workerName)
  if (!existing) {
    console.warn(`deploy-services: could not list secrets on ${workerName}; skipping blind secret sync.`)
    return
  }
  const missing = required.filter((spec) => !existing.has(parseSecretBindingName(spec)))
  if (missing.length === 0) return

  console.log(
    `==> Syncing ${missing.length} missing secret(s) to ${workerName} blindly via terces push-cf: ${missing.map(parseSecretBindingName).join(", ")}`,
  )
  const args = [
    "bun",
    path.join(ROOT, "packages/terces/src/cli.ts"),
    "push-cf",
    "--worker",
    workerName,
    "--account-id",
    BWF_CF.accountId(),
    ...missing.flatMap((spec) => ["--secret", spec]),
  ]
  const code = await runCommand(args, ROOT)
  if (code !== 0) {
    console.error(
      `deploy-services: failed to sync missing secrets to ${workerName}. Seed any absent vault entries via \`terces onboard <NAME>\` and re-run.`,
    )
    process.exit(code)
  }
}

interface ResolvedDatabase {
  readonly url: string
  readonly source: string
  readonly cleanup?: () => Promise<void>
}

async function resolveDatabaseURL(dryRun: boolean): Promise<ResolvedDatabase | undefined> {
  const fromEnv = process.env.DATABASE_URL?.trim()
  if (fromEnv) return { url: fromEnv, source: "env" }
  if (process.env.CI === "true") return undefined

  for (const candidate of [".env.production", ".env"]) {
    const file = Bun.file(path.join(ROOT, candidate))
    if (!(await file.exists())) continue
    const text = await file.text()
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (!line || line.startsWith("#")) continue
      const eq = line.indexOf("=")
      if (eq <= 0) continue
      const k = line.slice(0, eq).trim()
      if (k !== "DATABASE_URL") continue
      const rawVal = line.slice(eq + 1).trim()
      const unquoted =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal.slice(1, -1)
          : rawVal
      if (unquoted.trim()) return { url: unquoted.trim(), source: candidate }
    }
  }

  if (process.env.BWF_SKIP_PSCALE !== "1") {
    const pscaleBin = Bun.which("pscale")
    const org = process.env.BWF_PSCALE_ORG?.trim() || "builtbyfriends"
    const db = process.env.BWF_PSCALE_DB?.trim() || "production"
    const branch = process.env.BWF_PSCALE_BRANCH?.trim() || "main"
    if (pscaleBin) {
      if (dryRun) {
        const check = Bun.spawn([pscaleBin, "org", "list"], { stdout: "ignore", stderr: "ignore" })
        if ((await check.exited) === 0) {
          return { url: "postgres://ephemeral", source: `PlanetScale ephemeral role (${org}/${db}/${branch})` }
        }
      } else {
        const roleName = `bwf-migrate-${Date.now()}`
        const proc = Bun.spawn(
          [
            pscaleBin,
            "role",
            "create",
            db,
            branch,
            roleName,
            "--org",
            org,
            "--inherited-roles",
            "postgres",
            "--ttl",
            "10m",
            "--format",
            "json",
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
        const stdout = (await new Response(proc.stdout).text()).trim()
        const exit = await proc.exited
        if (exit === 0 && stdout.length > 0) {
          const rawParsed: unknown = JSON.parse(stdout)
          const parsed =
            typeof rawParsed === "object" && rawParsed !== null
              ? (rawParsed as {
                  readonly id?: string
                  readonly username?: string
                  readonly password?: string
                  readonly access_host_url?: string
                })
              : {}
          if (parsed.username && parsed.password && parsed.access_host_url) {
            const url = `postgresql://${encodeURIComponent(parsed.username)}:${encodeURIComponent(parsed.password)}@${parsed.access_host_url}:5432/postgres?sslmode=require`
            return {
              url,
              source: `PlanetScale ephemeral role (${org}/${db}/${branch}, 10m TTL)`,
              cleanup: async () => {
                if (!parsed.id) return
                const del = Bun.spawn([pscaleBin, "role", "delete", db, branch, parsed.id, "--org", org, "--force"], {
                  stdout: "ignore",
                  stderr: "ignore",
                })
                await del.exited
              },
            }
          }
        }
      }
    }
  }

  return undefined
}

async function findBwfSecret(
  preferredNames: ReadonlyArray<string>,
): Promise<{ readonly id: string; readonly name: string } | undefined> {
  if (process.env.CI === "true" || process.env.BWF_SKIP_BWF_SECRET === "1") return undefined
  const bwfBin = Bun.which("bwf")
  if (!bwfBin) return undefined
  const queries = Array.from(new Set(preferredNames.map((n) => n.split("/").pop() ?? n)))
  const proc = Bun.spawn([bwfBin, "secret", "find", ...queries, "--local"], {
    stdout: "pipe",
    stderr: "ignore",
  })
  const stdout = (await new Response(proc.stdout).text()).trim()
  const exit = await proc.exited
  if (exit !== 0 || !stdout) return undefined
  const raw: unknown = JSON.parse(stdout)
  if (typeof raw !== "object" || raw === null || !("matches" in raw) || !Array.isArray(raw.matches)) {
    return undefined
  }
  const matches = raw.matches.filter(
    (item: unknown): item is { id: string; name: string } =>
      typeof item === "object" &&
      item !== null &&
      "id" in item &&
      typeof item.id === "string" &&
      "name" in item &&
      typeof item.name === "string",
  )
  for (const name of preferredNames) {
    const exact = matches.find((m) => m.name === name)
    if (exact) return exact
  }
  return undefined
}

async function runCommand(cmd: ReadonlyArray<string>, cwd: string, extraEnv?: Record<string, string>): Promise<number> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  return proc.exited
}

async function shortGitSha(): Promise<string> {
  const proc = Bun.spawn(["git", "rev-parse", "--short=9", "HEAD"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "ignore",
  })
  const text = (await new Response(proc.stdout).text()).trim()
  await proc.exited
  return text || "local"
}

function printUsage(): void {
  console.log(
    [
      "Usage: bun script/deploy-services.ts [service...] [--changed] [--since <ref>] [--dry-run] [--migrate-only] [--no-migrate]",
      "",
      `Services (default: all ${ALL_APP_SERVICES.length} in dependency order): ${ALL_APP_SERVICES.join(", ")}`,
      `DB-backed services (require DATABASE_URL + db:migrate first): ${Array.from(DB_BACKED_SERVICES).join(", ")}`,
    ].join("\n"),
  )
}

async function checkServiceHealth(workerName: string): Promise<{ readonly ok: boolean; readonly status: string }> {
  // The gate answers only on its own domain.
  const host =
    workerName === "bwf-braid-gate" ? "braid-gate.buildwithfriends.dev" : `${workerName}.buildwithfriends.workers.dev`
  const url = `https://${host}/health`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
    return { ok: response.ok, status: `${response.status}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, status: message }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes("-h") || argv.includes("--help")) {
    printUsage()
    return
  }

  const dryRun = argv.includes("--dry-run")
  const migrateOnly = argv.includes("--migrate-only")
  const noMigrate = argv.includes("--no-migrate")
  const noSecretSync = argv.includes("--no-secret-sync")
  const changedOnly = argv.includes("--changed")
  const sinceIdx = argv.indexOf("--since")
  const sinceArg = sinceIdx >= 0 ? argv[sinceIdx + 1] : undefined
  const requested = argv.filter((arg, idx) => !arg.startsWith("-") && (sinceIdx < 0 || idx !== sinceIdx + 1))

  for (const name of requested) {
    if (!VALID_SERVICES.has(name)) {
      console.error(`deploy-services: unknown service "${name}". Valid: ${Array.from(VALID_SERVICES).join(", ")}`)
      process.exit(2)
    }
  }

  let services: ReadonlyArray<string>
  if (migrateOnly) {
    services = []
  } else if (requested.length > 0) {
    services = requested
  } else if (changedOnly) {
    const resolved = await resolveChangedServices(sinceArg)
    if (resolved.services.length === 0) {
      console.log(`==> No services affected since ${resolved.base}; skipping deploy.`)
      return
    }
    console.log(`==> Smart deploy (${resolved.base}..HEAD): ${resolved.services.join(", ")}`)
    services = resolved.services
  } else {
    services = [...ALL_APP_SERVICES]
  }

  const needsMigration = !noMigrate && (migrateOnly || services.some((s) => DB_BACKED_SERVICES.has(s)))

  if (needsMigration) {
    const resolved = await resolveDatabaseURL(dryRun)
    if (!resolved) {
      const targetList = migrateOnly ? "migration" : services.filter((s) => DB_BACKED_SERVICES.has(s)).join(", ")
      console.error(
        [
          `deploy-services: refusing to deploy (${targetList}) without applying Postgres migrations first.`,
          "Set DATABASE_URL, sign into `pscale` (with BWF_PSCALE_ORG / BWF_PSCALE_DB), or add DATABASE_URL to .env.production and re-run.",
        ].join("\n"),
      )
      process.exit(1)
    }

    if (dryRun) {
      console.log(`[dry-run] Would run: (cd packages/db && bun run db:migrate) [DATABASE_URL via ${resolved.source}]`)
    } else {
      console.log(
        `==> Applying Postgres migrations (packages/db: bun run db:migrate) [DATABASE_URL via ${resolved.source}]`,
      )
      try {
        const code = await runCommand(["bun", "run", "db:migrate"], path.join(ROOT, "packages/db"), {
          DATABASE_URL: resolved.url,
        })
        if (code !== 0) {
          console.error(
            `deploy-services: db:migrate failed (exit ${code}). Aborting deploy so code never meets an old schema.`,
          )
          process.exit(code)
        }
      } finally {
        if (resolved.cleanup) await resolved.cleanup()
      }
    }
  }

  if (migrateOnly) {
    console.log("==> Migrations complete (--migrate-only).")
    return
  }

  const sha = await shortGitSha()
  const commitURL = `https://github.com/builtbyfriends/buildwithfriends/commit/${sha}`

  const cfSecret = process.env.CLOUDFLARE_API_TOKEN?.trim()
    ? undefined
    : await findBwfSecret([
        "CLOUDFLARE_API_TOKEN",
        "BWF-deploy-prod/CLOUDFLARE_API_TOKEN",
        "BWF-prod/CLOUDFLARE_API_TOKEN",
      ])

  const axiomSecret = process.env.AXIOM_API_TOKEN?.trim()
    ? undefined
    : await findBwfSecret(["AXIOM_API_TOKEN", "BWF-deploy-prod/AXIOM_API_TOKEN", "BWF-prod/AXIOM_API_TOKEN"])

  for (const service of services) {
    const serviceDir = serviceDirectory(service)
    const label = serviceLabel(service)
    const workerName = WORKER_NAMES[service] ?? service
    const cfAuthSource = process.env.CLOUDFLARE_API_TOKEN?.trim()
      ? "env"
      : cfSecret
        ? `bwf secret (${cfSecret.name})`
        : "cf CLI session"
    const reqSecrets = REQUIRED_SECRETS[service] ?? []
    if (dryRun) {
      const secretNote = !noSecretSync && reqSecrets.length > 0 ? ` + sync ${reqSecrets.length} required secret(s)` : ""
      console.log(
        `[dry-run] Would deploy: ${label} (${workerName}@${sha}) via cf deploy [${cfAuthSource}]${secretNote}`,
      )
      continue
    }

    console.log(`==> Deploying ${label} (${workerName}@${sha}) [auth via ${cfAuthSource}]`)
    const startTime = new Date().toISOString()
    const extraEnv: Record<string, string> = {}
    if (service === "ai") extraEnv.NODE_OPTIONS = "--max-old-space-size=6144"
    if (service === "secret-vault") {
      extraEnv.TERCES_WORKER_NAME = workerName
      extraEnv.CLOUDFLARE_ACCOUNT_ID = BWF_CF.accountId()
    }
    const deployCmd = cfSecret
      ? ["bwf", "secret", "run", "--secret", cfSecret.id, "--local", "--", "bunx", "cf", "deploy"]
      : ["bunx", "cf", "deploy"]
    const code = await runCommand(deployCmd, serviceDir, Object.keys(extraEnv).length > 0 ? extraEnv : undefined)
    if (code !== 0) {
      console.error(`deploy-services: cf deploy failed for ${label} (exit ${code}).`)
      process.exit(code)
    }
    const endTime = new Date().toISOString()

    if (!noSecretSync) {
      await syncMissingWorkerSecrets(service, serviceDir, workerName)
    }

    if (process.env.AXIOM_API_TOKEN?.trim() || axiomSecret) {
      const annotateArgs = [
        "bun",
        "script/axiom-annotate.ts",
        "--type",
        "deploy",
        "--title",
        `${workerName}@${sha}`,
        "--time",
        startTime,
        "--end-time",
        endTime,
        "--url",
        commitURL,
        "--datasets",
        "bwf-prod-logs,bwf-prod-traces",
      ]
      const annotateCmd = axiomSecret
        ? ["bwf", "secret", "run", "--secret", axiomSecret.id, "--local", "--", ...annotateArgs]
        : annotateArgs
      await runCommand(annotateCmd, ROOT)
    }

    const health = await checkServiceHealth(workerName)
    if (health.ok) {
      console.log(`==> Health OK: ${workerName} (/health -> ${health.status})`)
    } else {
      console.warn(`deploy-services: warning: post-deploy /health check failed for ${workerName} (${health.status})`)
    }
  }

  console.log(`==> Deploy complete (${services.join(", ")}).`)
}

await main()
