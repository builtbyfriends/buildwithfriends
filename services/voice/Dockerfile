# Edge-ready multi-stage container for Build with Friends native Blood UDP SFU,
# signaling gateway (TCP 7880), audio (UDP 50000), and colocated 3-rate AI voice bridge.
#
# Build from the repository root:
#   docker build -f services/voice/Dockerfile -t bwf-voice .
#
# Run on a host with a public address:
#   docker run --rm --network host -e BWF_VOICE_TOKEN_SECRET -e BWF_VOICE_SFUS=sfu-1=203.0.113.7:50000 bwf-voice

FROM ubuntu:24.04 AS builder

ARG BLOOD_VERSION=0.0.28
ARG ORT_VERSION=1.32.0

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    clang \
    curl \
    gcc \
    g++ \
    git \
    libc6-dev \
    libopus-dev \
    lld \
    && rm -rf /var/lib/apt/lists/*

# Install ONNX Runtime C API headers and shared libraries.
RUN arch="$(uname -m)" \
    && case "${arch}" in \
        x86_64|amd64) ort_arch="x64" ;; \
        aarch64|arm64) ort_arch="aarch64" ;; \
        *) echo "Unsupported arch: ${arch}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/onnxruntime-linux-${ort_arch}-${ORT_VERSION}.tgz" -o /tmp/ort.tgz \
    && tar -xzf /tmp/ort.tgz -C /tmp \
    && mkdir -p /usr/local/include/onnxruntime \
    && cp -a "/tmp/onnxruntime-linux-${ort_arch}-${ORT_VERSION}/include/"* /usr/local/include/onnxruntime/ \
    && cp -a "/tmp/onnxruntime-linux-${ort_arch}-${ORT_VERSION}/lib/"* /usr/local/lib/ \
    && ldconfig \
    && rm -rf /tmp/ort.tgz "/tmp/onnxruntime-linux-${ort_arch}-${ORT_VERSION}"

# The same release script/setup.sh installs.
RUN case "$(uname -m)" in aarch64|arm64) arch=arm64 ;; *) arch=x86_64 ;; esac \
    && mkdir -p /opt/blood \
    && curl -fsSL "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-${arch}.tar.gz" \
    | tar -xz -C /opt/blood
ENV PATH="/opt/blood:${PATH}"

WORKDIR /src
COPY packages/voice ./packages/voice
COPY services/voice ./services/voice

# Fetch and verify ten-vad + smart-turn v3.2 INT8 ONNX artifacts for build & runtime.
RUN bash services/voice/tools/fetch-models.sh /src/services/voice/.models \
    && cp -a /src/services/voice/.models/libten_vad.so /usr/local/lib/libten_vad.so \
    && ldconfig

# Voice needs no package from outside, so a workspace with only these two takes the place of the repository's.
RUN printf 'Workspace { toolchain: "%s", members: ["packages/voice", "services/voice"] }\n' "${BLOOD_VERSION}" > workspace.blood \
    && blood check services/voice \
    && blood build voice_gateway.main -o /out/voice-signaling \
    && blood build voice_gateway.sfu_main.main -o /out/voice-audio \
    && blood build voice_gateway.ai_bridge_main.main -o /out/voice-ai-bridge

FROM ubuntu:24.04

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libc++1 \
    libc++abi1 \
    libopus0 \
    libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -s /usr/sbin/nologin bwf

COPY --from=builder /usr/local/lib/libonnxruntime.so* /usr/local/lib/
COPY --from=builder /usr/local/lib/libten_vad.so /usr/local/lib/
RUN ldconfig

COPY --from=builder /out/voice-signaling /out/voice-audio /out/voice-ai-bridge /usr/local/bin/
COPY --from=builder /src/services/voice/.models/smart-turn-v3.2-cpu.onnx /opt/bwf/models/smart-turn-v3.2-cpu.onnx
COPY --from=builder /src/services/voice/.models/ten_vad.h /opt/bwf/models/ten_vad.h
COPY services/voice/start.sh /usr/local/bin/start-voice

# Public addresses. Without BWF_VOICE_TOKEN_SECRET and BWF_VOICE_SFUS neither server starts on them.
ENV BWF_VOICE_HOST=0.0.0.0 \
    BWF_VOICE_PORT=7880 \
    BWF_VOICE_NODE_ID=voice-1 \
    BWF_SFU_HOST=0.0.0.0 \
    BWF_SFU_PORT=50000 \
    BWF_SFU_ADMIN_PORT=50080 \
    BWF_SFU_NODE_ID=sfu-1 \
    BWF_SFU_WORKERS=4 \
    BWF_SFU_TOP_N=4 \
    BWF_SFU_DTX=true \
    BWF_SFU_RCVBUF=4194304 \
    BWF_SFU_SNDBUF=4194304 \
    BWF_AI_MODELS_DIR=/opt/bwf/models

EXPOSE 7880/tcp 50000/udp 50080/tcp 50180/tcp

USER bwf

ENTRYPOINT ["start-voice"]
