import { bindings, defineConfig, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-tenant-social",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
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
        id: BWF_CF.hyperdriveId(),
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
