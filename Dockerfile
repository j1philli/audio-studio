# Container image for the service. Note: the production Coolify deploy does not build this
# file; tools/deploy_coolify.py ships a hash-verified source archive instead (see README).
# Base image pinned by multi-arch index digest; bump tag and digest together.
# curl and python3 stay installed: tools/deploy_coolify.py runs its transfer steps inside this container.

# Local speech recognizer for the opt-in line checks (W12, check_episode_lines): whisper.cpp built
# from a pinned release tarball, plus an English model from a pinned Hugging Face commit. Both are
# sha256-checked at image build time; nothing is downloaded at run time. Portable CPU flags (no
# -march=native), so an image built on one host runs on another of the same architecture.
FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa AS asr
ARG TARGETARCH
ARG WHISPER_VERSION=1.9.5
ARG WHISPER_SHA256=ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720
ARG WHISPER_MODEL_URL=https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en-q5_1.bin
ARG WHISPER_MODEL_SHA256=4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL -o whisper.tar.gz "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v${WHISPER_VERSION}.tar.gz" \
  && echo "${WHISPER_SHA256}  whisper.tar.gz" | sha256sum -c - \
  && tar xzf whisper.tar.gz --strip-components=1 \
  && if [ "$TARGETARCH" = "amd64" ]; then X86="-DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON"; else X86=""; fi \
  && cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF $X86 \
     -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF \
  && cmake --build build --target whisper-cli -j"$(nproc)" \
  && mkdir -p /out && cp build/bin/whisper-cli /out/whisper-cli && strip /out/whisper-cli \
  && curl -fsSL -o /out/ggml-base.en-q5_1.bin "$WHISPER_MODEL_URL" \
  && echo "${WHISPER_MODEL_SHA256}  /out/ggml-base.en-q5_1.bin" | sha256sum -c -

FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa
# fonts-dejavu-core: the font libass uses for burned captions and video title cards (render assets).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core python3 ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=asr /out/ /opt/asr/
ENV ASR_WHISPER_BIN=/opt/asr/whisper-cli ASR_WHISPER_MODEL=/opt/asr/ggml-base.en-q5_1.bin
WORKDIR /app
ENV NODE_ENV=production
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile --production
# Optional CPU detector. Enable at build time and configure paths at runtime.
ARG WITH_AADD=0
COPY --chown=bun:bun tools/install_aadd.sh ./tools/install_aadd.sh
RUN if [ "$WITH_AADD" = 1 ]; then apt-get update && apt-get install -y --no-install-recommends python3-venv libgomp1 && rm -rf /var/lib/apt/lists/* && sh tools/install_aadd.sh /opt/aadd; fi
COPY --chown=bun:bun service ./service
COPY --chown=bun:bun studio/*.ts studio/*.json ./studio/
COPY --chown=bun:bun tools/audio_metadata.py ./tools/audio_metadata.py
RUN mkdir -p /data && chown -R bun:bun /data /app
USER bun
ENV HOST=0.0.0.0 PORT=4318 DATA_DIR=/data
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["bun", "-e", "fetch('http://127.0.0.1:4318/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
EXPOSE 4318
CMD ["bun", "service/server.ts"]
