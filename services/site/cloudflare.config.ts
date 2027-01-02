import { bindings, defineConfig } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-site",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    domains: ["buildwithfriends.dev"],
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      DB: bindings.d1({ id: "e7554b45-0277-49b6-80df-3b805286a1b3", name: "bwf-site" }),
      SIGN_UPS: bindings.rateLimit({ namespace: "3390", simple: { limit: 5, period: 60 } }),
    },
  },
})
