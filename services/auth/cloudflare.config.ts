import { bindings, defineConfig, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-auth",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    placement: {
      region: "aws:us-east-1",
    },
    domains: ["auth.bwf.chat"],
    exports: {
      EmailCodeDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      BWF_FLAGS: bindings.text("email-sign-in"),
      APP_DOMAIN: bindings.text("app.bwf.chat"),
      AUTH_STORAGE: bindings.kv({
        id: BWF_CF.authKvId(),
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: BWF_CF.hyperdriveId(),
      }),
      EMAIL_FROM: bindings.text("signin@auth.buildwithfriends.dev"),
      EMAIL: bindings.sendEmail({}),
      EMAIL_CODE: bindings.durableObject({
        worker: "bwf-auth",
        exportName: "EmailCodeDO",
      }),
    },
  },
})
