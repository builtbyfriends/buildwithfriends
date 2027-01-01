import { bindings, defineConfig, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-qa-mailbox",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-20",
    compatibilityFlags: ["nodejs_compat"],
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
