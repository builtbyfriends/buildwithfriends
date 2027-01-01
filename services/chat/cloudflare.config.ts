import { bindings, defineConfig, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-tenant-social",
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
      TenantSocialDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      TENANT_BLOBS: bindings.r2({
        name: "bwf-tenant-blobs-dev",
      }),
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // Projects and members, for the sync with Linear.
      HYPERDRIVE: bindings.hyperdrive({
        id: requireEnv("CLOUDFLARE_HYPERDRIVE_ID"),
      }),
      SOCIAL_TENANT: bindings.durableObject({
        worker: "bwf-tenant-social",
        exportName: "TenantSocialDO",
      }),
      OPENCODE_TENANT: bindings.durableObject({
        worker: "bwf-tenant-opencode",
        exportName: "TenantOpenCodeDO",
      }),
      USER_HUB: bindings.durableObject({
        worker: "bwf-user-hub",
        exportName: "UserHubDO",
      }),
    },
  },
})
