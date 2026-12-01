#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
export PATH="$HOME/.cargo/bin:$PATH"
export EXACT_FEEDBACK=0
if [ -n "${EXACT_SOURCE_MANIFEST:-}" ]; then
  python3 "$ROOT/tools/source_fingerprint.py" --manifest "$EXACT_SOURCE_MANIFEST" >&2
else
  python3 "$ROOT/tools/source_fingerprint.py" >&2
fi
mkdir -p "$ROOT/studio/.exact/picks"
cp -p "$ROOT/studio/assets/trial.wav" "$ROOT/studio/assets/qa-script.txt" "$ROOT/studio/.exact/picks/"
printf "Not an audio recording" > "$ROOT/studio/.exact/picks/corrupt.wav"
cd "$ROOT/studio"
exec "$ROOT/.tools/bun/bun-darwin-aarch64/bun" exact.mjs "$@"
