import { bindings, defineConfig, exports, triggers } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-braid-gate",
    entrypoint: "./src/index.ts",
    domains: ["braid-gate.buildwithfriends.dev"],
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
    ],
    observability: BWF_CF.observability,
    exports: {
      BraidGateDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      GITHUB_REPO: bindings.text("builtbyfriends/buildwithfriends"),
      CANONICAL_REPO: bindings.text("bwf"),
      BRAID_GATE: bindings.durableObject({
        worker: "bwf-braid-gate",
        exportName: "BraidGateDO",
      }),
      GITHUB_TOKEN_SERVICE: bindings.worker({
        worker: "bwf-edge-gateway",
        exportName: "BraidGitHubTokenService",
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
