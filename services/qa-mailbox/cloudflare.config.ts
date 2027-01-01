import { bindings, defineConfig, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-qa-mailbox",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    domains: ["qa-mailbox.bwf.chat"],
    exports: {
      MailboxDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      MAILBOX: bindings.durableObject({
        worker: "bwf-qa-mailbox",
        exportName: "MailboxDO",
      }),
    },
  },
})
