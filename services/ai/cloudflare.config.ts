import { bindings, defineConfig, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-tenant-opencode",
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
      TenantOpenCodeDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // The BWF GitHub App (`buildwf`). Its private key is the Worker secret GITHUB_APP_PRIVATE_KEY.
      GITHUB_APP_ID: bindings.text(requireEnv("GITHUB_APP_ID")),
      GITHUB_REPO: bindings.text("builtbyfriends/buildwithfriends"),
      CANONICAL_REPO: bindings.text("bwf"),
      ARTIFACTS: bindings.artifacts({
        namespace: "bbf",
      }),
      TENANT_BLOBS: bindings.r2({
        name: "bwf-tenant-blobs-dev",
      }),
      OPENCODE_TENANT: bindings.durableObject({
        worker: "bwf-tenant-opencode",
        exportName: "TenantOpenCodeDO",
      }),
      SOCIAL_TENANT: bindings.durableObject({
        worker: "bwf-tenant-social",
        exportName: "TenantSocialDO",
      }),
      APP_SANDBOX: bindings.durableObject({
        worker: "bwf-app-sandbox",
        exportName: "AppSandboxDO",
      }),
      AGENT_CLI_RUNNER: bindings.durableObject({
        worker: "bwf-agent-cli-runner",
        exportName: "AgentCliRunnerDO",
      }),
    },
  },
})
