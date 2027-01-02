# Multi-stage container for Braid Hub (native Blood HTTP server + WebAssembly web UI).
#
# Build from the repository root:
#   docker build -f services/braid-hub/Dockerfile -t bwf-braid .

FROM ubuntu:24.04 AS builder

ARG BLOOD_VERSION=0.0.28

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    clang \
    curl \
    gcc \
    g++ \
    git \
    libc6-dev \
    lld \
    && rm -rf /var/lib/apt/lists/*

RUN case "$(uname -m)" in aarch64|arm64) arch=arm64 ;; *) arch=x86_64 ;; esac \
    && mkdir -p /opt/blood \
    && curl -fsSL "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-${arch}.tar.gz" \
    | tar -xz -C /opt/blood
ENV PATH="/opt/blood:${PATH}"

WORKDIR /src
COPY packages/disci/wire ./packages/disci/wire
COPY packages/i18n/blood ./packages/i18n/blood
COPY packages/seven ./packages/seven
COPY packages/source ./packages/source
COPY services/braid-hub ./services/braid-hub

RUN printf 'Workspace {\n  toolchain: "%s"\n  members: ["packages/disci/wire", "packages/i18n/blood", "packages/seven", "packages/source", "services/braid-hub", "services/braid-hub/app", "services/braid-hub/wire"]\n  grants: [\n    Grant { via: ["http", "schedule"], source: .Blood, caps: [.Clock] }\n    Grant { via: ["http", "tls"], source: .Blood, caps: [.Fs] }\n    Grant { via: ["http", "tls.io"], source: .Blood, caps: [.Fs, .Net] }\n  ]\n}\n' "${BLOOD_VERSION}" > workspace.blood \
    && blood pkg lock \
    && bash services/braid-hub/tools/build.sh /out/web \
    && blood check braid_hub \
    && blood build braid_hub.main -o /out/braid-hub --release

FROM ubuntu:24.04

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    libc++1 \
    libc++abi1 \
    libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m -s /usr/sbin/nologin bwf \
    && mkdir -p /data /opt/braid-hub \
    && chown -R bwf:bwf /data /opt/braid-hub

COPY --from=builder /out/braid-hub /usr/local/bin/braid-hub
COPY --from=builder /out/web /opt/braid-hub/web
COPY services/braid-hub/tools/start-fly.sh /usr/local/bin/start-braid-hub
RUN chmod 755 /usr/local/bin/braid-hub /usr/local/bin/start-braid-hub

ENV BRAID_HUB_URL="https://braid.buildwithfriends.dev" \
    BRAID_HUB_PORT="4300" \
    BRAID_HUB_DATA="/data" \
    BRAID_HUB_PERSON="Braid"

EXPOSE 4300/tcp

USER bwf

ENTRYPOINT ["start-braid-hub"]
