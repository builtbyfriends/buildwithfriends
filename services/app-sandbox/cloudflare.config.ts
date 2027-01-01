import { bindings, defineConfig, defineContainer, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

const appSandboxContainer = defineContainer({
  name: "bwf-app-sandbox-container",
  image: { dockerfile: "./Dockerfile" },
  // The panel server alone takes 250 to 480 MB, too much beside a dev server in the 1 GiB of "basic".
  instanceType: "standard-1",
  maxInstances: 50,
})

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-app-sandbox",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    exports: {
      AppSandboxDO: exports.durableObject({
        storage: "sqlite",
        container: appSandboxContainer,
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // The BWF GitHub App (`buildwf`). Its private key is the Worker secret GITHUB_APP_PRIVATE_KEY.
      GITHUB_APP_ID: bindings.text(BWF_CF.githubAppId()),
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
