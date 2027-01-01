import { bindings, defineConfig, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-user-hub",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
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
