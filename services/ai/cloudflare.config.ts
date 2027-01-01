import { bindings, defineConfig, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-tenant-opencode",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    exports: {
      TenantOpenCodeDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // The BWF GitHub App (`buildwf`). Its private key is the Worker secret GITHUB_APP_PRIVATE_KEY.
      GITHUB_APP_ID: bindings.text(BWF_CF.githubAppId()),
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
