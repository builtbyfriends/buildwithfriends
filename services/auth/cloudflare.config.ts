import { bindings, defineConfig, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-auth",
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
        id: requireEnv("CLOUDFLARE_AUTH_KV_ID"),
      }),
      HYPERDRIVE: bindings.hyperdrive({
        id: requireEnv("CLOUDFLARE_HYPERDRIVE_ID"),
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
