import { bindings, defineConfig, defineContainer, exports } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

const agentCliRunnerContainer = defineContainer({
  name: "bwf-agent-cli-runner-container",
  image: { dockerfile: "./Dockerfile" },
  // Claude Code, Codex, and agy sessions easily exceed the 1 GiB limit of "basic".
  instanceType: "standard-1",
  maxInstances: 20,
})

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-agent-cli-runner",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    exports: {
      AgentCliRunnerDO: exports.durableObject({
        storage: "sqlite",
        container: agentCliRunnerContainer,
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      ARTIFACTS: bindings.artifacts({
        namespace: "bbf",
      }),
      AGENT_CLI_RUNNER: bindings.durableObject({
        worker: "bwf-agent-cli-runner",
        exportName: "AgentCliRunnerDO",
      }),
    },
  },
  containers: [agentCliRunnerContainer],
})
