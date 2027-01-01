import { bindings, defineConfig, defineContainer, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

const appSandboxContainer = defineContainer({
  name: "bwf-app-sandbox-container",
  image: { dockerfile: "./Dockerfile" },
  // The panel server alone takes 250 to 480 MB, too much beside a dev server in the 1 GiB of "basic".
  instanceType: "standard-1",
  maxInstances: 50,
})

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-app-sandbox",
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
      AppSandboxDO: exports.durableObject({
        storage: "sqlite",
        container: appSandboxContainer,
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // The BWF GitHub App (`buildwf`). Its private key is the Worker secret GITHUB_APP_PRIVATE_KEY.
      GITHUB_APP_ID: bindings.text(requireEnv("GITHUB_APP_ID")),
      ARTIFACTS: bindings.artifacts({
        namespace: "bbf",
      }),
      APP_SANDBOX: bindings.durableObject({
        worker: "bwf-app-sandbox",
        exportName: "AppSandboxDO",
      }),
    },
  },
  containers: [appSandboxContainer],
})
