#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
REV=0104e40239ad41cc0cd51794dba864166a2b65da
# Pinned Bun toolchain. The SHA-256 is from the release's SHASUMS256.txt
# (https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/SHASUMS256.txt); bump both together.
BUN_ZIP=bun-darwin-aarch64.zip
BUN_SHA256=90987a3a16d7db556d886ac3d551e7b6d3edf0a1cf43acaed622e8676be1d12f
mkdir -p .tools/bun
if [ ! -x .tools/bun/bun-darwin-aarch64/bun ]; then
  curl -fL "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/$BUN_ZIP" -o .tools/bun.zip
  if ! echo "$BUN_SHA256  .tools/bun.zip" | shasum -a 256 -c -; then
    rm -f .tools/bun.zip
    echo "Bun download failed checksum verification (expected $BUN_SHA256)." >&2
    exit 1
  fi
  unzip -qo .tools/bun.zip -d .tools/bun
fi
if [ ! -d vendor/exact/.git ]; then
  mkdir -p vendor/exact
  git -C vendor/exact init
  git -C vendor/exact remote add origin https://github.com/expo/exact.git
  git -C vendor/exact fetch --depth 1 origin "$REV"
  git -C vendor/exact checkout --detach FETCH_HEAD
fi
if [ "$(git -C vendor/exact rev-parse HEAD)" != "$REV" ]; then
  echo 'Exact checkout differs from the pinned trial revision.' >&2
  exit 1
fi
# Local Exact patches the app still needs (tools/exact-patches/README.md), applied once in order.
for patch in tools/exact-patches/*.patch; do
  [ -f "$patch" ] || continue
  if git -C vendor/exact apply --reverse --check "$ROOT/$patch" 2>/dev/null; then
    continue
  fi
  if ! git -C vendor/exact apply "$ROOT/$patch"; then
    echo "Exact patch $patch does not apply to the pinned revision." >&2
    exit 1
  fi
done
# Optional local speech recognizer for line checks (W12): AUDIO_STUDIO_ASR=1 fetches the same pinned,
# SHA-256-checked whisper.cpp model the Docker image installs (keep the URL and hash in step with the
# Dockerfile's asr stage). Pair it with whisper-cli on PATH (brew install whisper-cpp), then run the
# service with ASR_WHISPER_BIN=$(command -v whisper-cli) ASR_WHISPER_MODEL=.tools/asr/ggml-base.en-q5_1.bin.
ASR_MODEL_URL=https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en-q5_1.bin
ASR_MODEL_SHA256=4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f
if [ "${AUDIO_STUDIO_ASR:-0}" = 1 ] && [ ! -f .tools/asr/ggml-base.en-q5_1.bin ]; then
  mkdir -p .tools/asr
  curl -fL "$ASR_MODEL_URL" -o .tools/asr/model.partial
  if ! echo "$ASR_MODEL_SHA256  .tools/asr/model.partial" | shasum -a 256 -c -; then
    rm -f .tools/asr/model.partial
    echo "Speech model download failed checksum verification (expected $ASR_MODEL_SHA256)." >&2
    exit 1
  fi
  mv .tools/asr/model.partial .tools/asr/ggml-base.en-q5_1.bin
fi
export PATH="$HOME/.cargo/bin:$PATH"
export EXACT_FEEDBACK=0
.tools/bun/bun-darwin-aarch64/bun install --frozen-lockfile
.tools/bun/bun-darwin-aarch64/bun vendor/exact/scripts/exact.mjs setup
# Generate studio/app.contract.d.ts so a fresh clone typechecks.
BUN="$ROOT/.tools/bun/bun-darwin-aarch64/bun" sh tools/check.sh contract
