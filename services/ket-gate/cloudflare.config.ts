import { bindings, defineConfig, exports, triggers } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-ket-gate",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-20",
    compatibilityFlags: ["nodejs_compat"],
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
    ],
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {
        enabled: true,
        destinations: ["bwf-axiom-logs-prod"],
      },
      traces: {
        enabled: true,
        destinations: ["bwf-axiom-traces-prod"],
      },
    },
    exports: {
      KetGateDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      GITHUB_REPO: bindings.text("builtbyfriends/buildwithfriends"),
      CANONICAL_REPO: bindings.text("bwf"),
      KET_GATE: bindings.durableObject({
        worker: "bwf-ket-gate",
        exportName: "KetGateDO",
      }),
      GITHUB_TOKEN_SERVICE: bindings.worker({
        worker: "bwf-edge-gateway",
        exportName: "KetGitHubTokenService",
      }),
      ARTIFACTS: bindings.artifacts({
        namespace: "bbf",
      }),
      PROOF_BUCKET: bindings.r2({
        name: "bwf-proof",
      }),
      CONTEXT_BUCKET: bindings.r2({
        name: "bwf-context",
      }),
    },
  },
})
