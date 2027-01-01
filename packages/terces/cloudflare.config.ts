import { bindings, defineConfig, exports } from "cf/config"

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
const workerName = process.env.TERCES_WORKER_NAME?.trim() || "terces"

export default defineConfig({
  ...(accountId ? { accountId } : null),
  worker: {
    name: workerName,
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-12-20",
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    exports: {
      SecretVaultDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      SECRET_VAULT: bindings.durableObject({
        worker: workerName,
        exportName: "SecretVaultDO",
      }),
    },
  },
})
