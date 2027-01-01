FROM oven/bun:1.4-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
  bash \
  ca-certificates \
  curl \
  git \
  tar \
  tmux \
  util-linux \
  && rm -rf /var/lib/apt/lists/*

# Install unmodified subscription-backed CLIs.
RUN bun add --global @anthropic-ai/claude-code @openai/codex && rm -rf /root/.bun/install/cache

# Install Antigravity CLI (`agy`) by default (overridable at build time via AGY_INSTALL_CMD).
ARG AGY_INSTALL_CMD="curl -fsSL https://antigravity.google/cli/install.sh | bash"
RUN if [ -n "${AGY_INSTALL_CMD}" ]; then sh -c "${AGY_INSTALL_CMD}"; fi

# Install Claude Agent SDK + MCP SDK for live Claude Code model discovery and OpenCode tool bridging.
RUN mkdir -p /home/bwf /workspace /opt/bwf \
  && (cd /opt/bwf && bun init -y && bun add @anthropic-ai/claude-agent-sdk @modelcontextprotocol/sdk) \
  && rm -rf /root/.bun/install/cache

WORKDIR /workspace
COPY container/daemon.ts /opt/bwf/daemon.ts
COPY container/egress-proxy.ts /opt/bwf/egress-proxy.ts

ENV HOME=/home/bwf
ENV PATH="/root/.local/bin:/root/.bun/bin:/usr/local/bin:${PATH}"
ENV TERM=xterm-256color
ENV BROWSER=false
ENV AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true
ENV BWF_AGENT_CLI_RUNNER_PORT=4100
ENV BWF_AGENT_CLI_RUNNER_HOME=/home/bwf
ENV BWF_AGENT_CLI_RUNNER_WORKDIR=/workspace

EXPOSE 4100

CMD ["bun", "run", "/opt/bwf/daemon.ts"]
