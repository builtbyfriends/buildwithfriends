import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

// Runs a service from its own config, with what has to differ on this machine. Used by script/dev-backend.sh, run
// from the service's directory.
// Packages are installed per service, so the plugin is loaded from the service being run.
type WorkerTextBinding = { type: string; value?: string }
type WorkerEnv = Record<string, WorkerTextBinding>
type WorkerExportEntry = {
  container?: { class_name?: string }
  class_name?: string
  name?: string
}
type LoadedCloudflareConfig = {
  worker: { env?: WorkerEnv; exports?: Record<string, WorkerExportEntry> }
  containers?: readonly { class_name?: string }[]
}
type CloudflarePluginOptions = {
  inspectorPort: boolean
  persistState: { path: string }
  config: (loaded: LoadedCloudflareConfig) => LoadedCloudflareConfig
}
type CloudflarePluginFn = (options: CloudflarePluginOptions) => { name?: string }

function isCloudflarePluginFn(value: unknown): value is CloudflarePluginFn {
  return typeof value === "function"
}

const loadedPlugin: unknown = await import(
  pathToFileURL(`${process.cwd()}/node_modules/@cloudflare/vite-plugin/dist/index.mjs`).href
)
if (
  typeof loadedPlugin !== "object" ||
  loadedPlugin === null ||
  !("cloudflare" in loadedPlugin) ||
  !isCloudflarePluginFn(loadedPlugin.cloudflare)
) {
  throw new Error("@cloudflare/vite-plugin did not export a cloudflare() function")
}
const cloudflare = loadedPlugin.cloudflare

const state = process.env.BWF_STATE_DIR || "../../.cloudflare/dev-backend"
const serviceName = process.cwd().split("/").at(-1) ?? "service"

export default {
  cacheDir: `${state}/vite-cache/${serviceName}`,
  // The app keeps live connections only over HTTPS.
  server: process.cwd().endsWith("/api")
    ? { https: { key: readFileSync(`${state}/tls.key`), cert: readFileSync(`${state}/tls.crt`) } }
    : {},
  plugins: [
    cloudflare({
      // No debugger: servers that start together race for its port.
      inspectorPort: false,
      persistState: { path: `${state}/services/${serviceName}` },
      config: (loaded: LoadedCloudflareConfig) => {
        if (process.cwd().endsWith("/agent-cli-runner")) {
          const exports = loaded.worker.exports
            ? Object.fromEntries(
                Object.entries(loaded.worker.exports).map(([key, val]) => {
                  const { container: _c, ...rest } = val
                  return [key, rest]
                }),
              )
            : undefined
          return {
            ...loaded,
            containers: [],
            worker: { ...loaded.worker, ...(exports ? { exports } : null) },
          }
        }
        return {
          ...loaded,
          worker: {
            ...loaded.worker,
            env: { ...loaded.worker.env, ...localGateway(loaded.worker.env), ...localLinear() },
          },
        }
      },
    }),
  ],
}

// Set these before starting to try what needs GitHub or Braid.
const given = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_WEBHOOK_SECRET",
  "BRAID_URL",
  "BRAID_KEY",
  "BRAID_RUNS_URL",
  "BRAID_RUNS_KEY",
  "BRAID_GATE_URL",
  "BRAID_GATE_KEY",
  "BRAID_GATE_REPO",
  "TRIAGE_API_BASE_URL",
  "TRIAGE_API_KEY",
  "TRIAGE_MODEL",
  "STT_API_BASE_URL",
  "STT_API_KEY",
  "STT_MODEL",
  "MCP_SIGNING_SECRET",
  "SECRET_MASTER_KEY",
  "SECRET_INBOX_WEBHOOK_SECRET",
  "BWF_FLAGS",
]

// Set these before starting to sync with an app of your own in Linear, or with something that stands in for Linear.
const linear = ["LINEAR_CLIENT_ID", "LINEAR_API_URL"]

const text = (value?: string) => ({ type: "text", value })

function localLinear() {
  if (!process.cwd().endsWith("/chat")) return {}
  return Object.fromEntries(linear.flatMap((name) => (process.env[name] ? [[name, text(process.env[name])]] : [])))
}

// The gateway trusts auth.bwf.chat unless told otherwise, and sends calls to the voice servers of this machine.
function localGateway(env?: WorkerEnv) {
  const { BWF_AUTH_URL, VOICE_URL, VOICE_SIGNING_SECRET } = process.env
  const shared = Object.fromEntries(
    given.flatMap((name) => (process.env[name] ? [[name, text(process.env[name])]] : [])),
  )
  if (!env?.OPENAUTH_ISSUER_URL) return shared
  return {
    OPENAUTH_ISSUER_URL: text(BWF_AUTH_URL),
    ...shared,
    ...(VOICE_URL ? { VOICE_URL: text(VOICE_URL), VOICE_SIGNING_SECRET: text(VOICE_SIGNING_SECRET) } : null),
  }
}
