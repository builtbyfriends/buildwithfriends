import { bindings, defineConfig, exports, triggers } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-ket-gate",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    triggers: [
      triggers.scheduled({
        schedule: "* * * * *",
      }),
    ],
    observability: BWF_CF.observability,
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
