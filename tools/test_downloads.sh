#!/bin/sh
# Native batch downloads (studio/modules/apple/Downloads.swift) against a local stand-in service.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
mkdir -p .tools
# A compile failure fails this script; warnings are shown only then.
LOG=$(mktemp)
if ! xcrun swiftc -O studio/modules/apple/AudioEngine.swift studio/modules/apple/Downloads.swift tools/download-test/main.swift -o .tools/download-test-runner >"$LOG" 2>&1; then
  cat "$LOG" >&2; rm -f "$LOG"; exit 1
fi
rm -f "$LOG"
PORTFILE=$(mktemp)
.tools/bun/bun-darwin-aarch64/bun tools/download-test/server.ts >"$PORTFILE" 2>/dev/null &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -f "$PORTFILE"' EXIT INT TERM
until [ -s "$PORTFILE" ]; do sleep 0.1; done
.tools/download-test-runner "http://127.0.0.1:$(cat "$PORTFILE")"
