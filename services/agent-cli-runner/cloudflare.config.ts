import { bindings, defineConfig, defineContainer, exports } from "cf/config"

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

const agentCliRunnerContainer = defineContainer({
  name: "bwf-agent-cli-runner-container",
  image: { dockerfile: "./Dockerfile" },
  // Claude Code, Codex, and agy sessions easily exceed the 1 GiB limit of "basic".
  instanceType: "standard-1",
  maxInstances: 20,
})

export default defineConfig({
  accountId: requireEnv("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "bwf-agent-cli-runner",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-20",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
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
