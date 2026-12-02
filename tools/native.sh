#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
export PATH="$HOME/.cargo/bin:$PATH"
export EXACT_FEEDBACK=0
# The Mac app is signed by team PZYM8XX95Q (the installed copy's TeamIdentifier); its App Group and Keychain belong
# to that team, so another team's build would not see the Mac's data. Exact asks for a team when this Mac's Apple
# Development identities span several. The iPhone's profiles are another team's, so this applies to Mac builds only.
case "${1:-} ${2:-}" in mac\ * | macos\ * | test\ mac | test\ macos) export DEVELOPMENT_TEAM="${DEVELOPMENT_TEAM:-PZYM8XX95Q}" ;; esac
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
