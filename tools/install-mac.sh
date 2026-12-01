#!/bin/sh
# Builds the Mac app from this checkout and installs it as /Applications/Audio Studio.app, replacing the copy
# there (its data, kept apart from the app, stays), then opens it. Run it whenever a fix should reach the Mac.
#   sh tools/install-mac.sh [--no-open]
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DEST="/Applications/Audio Studio.app"
# One native build at a time on this machine (the test runners take the same lock).
until mkdir /tmp/audio-studio-mac.lock 2>/dev/null; do sleep 5; done
trap 'rmdir /tmp/audio-studio-mac.lock 2>/dev/null || true' EXIT INT TERM
BUILT=$(sh "$ROOT/tools/native.sh" mac --json | tail -1)
APP=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["path"])' "$BUILT")
[ -d "$APP" ] || { echo "install-mac: the build made no app: $BUILT" >&2; exit 1; }
# Quit the running copy, so the new one opens in its place.
if pgrep -f "$DEST/Contents/MacOS/" >/dev/null 2>&1; then
  osascript -e 'tell application id "com.audiostudio.trial" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do pgrep -f "$DEST/Contents/MacOS/" >/dev/null 2>&1 || break; sleep 1; done
fi
rm -rf "$DEST.new"
ditto "$APP" "$DEST.new"
rm -rf "$DEST"
mv "$DEST.new" "$DEST"
echo "install-mac: installed $DEST"
[ "${1:-}" = "--no-open" ] || open "$DEST"
