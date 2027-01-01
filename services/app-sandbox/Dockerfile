FROM oven/bun:1.4-alpine

# The browser shows the channel's app in the desktop app.
RUN apk add --no-cache bash curl git github-cli ripgrep ca-certificates tar util-linux chromium font-noto font-noto-emoji

# Optional prebuilt `bwf` CLI install for sandboxes (pass --build-arg BWF_CLI_VERSION=0.1.0 once released).
ARG BWF_CLI_VERSION=""
RUN if [ -n "$BWF_CLI_VERSION" ]; then \
      curl -fsSL "https://raw.githubusercontent.com/builtbyfriends/buildwithfriends/main/packages/cli/tools/install.sh" \
      | BWF_CLI_VERSION="$BWF_CLI_VERSION" BWF_INSTALL_DIR=/usr/local/bin sh; \
    fi

# The file, terminal and diff panels. Same version as the `@opencode/sdk` that runs the agent; a test keeps them equal.
RUN bun add --global --trust @opencode/cli@2.7.0 && rm -rf /root/.bun/install/cache

WORKDIR /workspace
COPY container/*.ts /opt/bwf/

ENV BWF_SANDBOX_ROOT=/workspace
ENV BWF_SANDBOX_PORT=4099

EXPOSE 4099 5173

CMD ["bun", "run", "/opt/bwf/daemon.ts"]
