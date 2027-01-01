import { bindings, defineConfig, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-user-hub",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-20",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      // Some URLs carry sign-in tokens and OAuth codes.
      redactQueryString: true,
      logs: {
        enabled: true,
        persist: false,
        destinations: ["bwf-axiom-logs-prod"],
      },
      traces: {
        enabled: true,
        persist: false,
        destinations: ["bwf-axiom-traces-prod"],
      },
    },
    exports: {
      UserHubDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
    },
  },
})
