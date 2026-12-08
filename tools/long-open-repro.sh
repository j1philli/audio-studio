#!/bin/sh
# Reproduces opening a long cloud episode on the native runtime (see studio/tools/long-open.repro.contract):
# a stand-in service (studio/tools/long-open-fixture.ts) serves a real episode manifest, and the test asserts
# the open finishes while the person stays on the show page. It is not in the default suite, which has no
# stand-in service. Usage: sh tools/long-open-repro.sh <manifest.json> [macos|ios] [long-open|note-typing|versions|archive-swipe]
#   note-typing (studio/tools/note-typing.repro.contract) types a note on the opened episode instead.
#   versions (studio/tools/versions.repro.contract) needs SYNC=1 AGENT_SCRIPT=auto,wait: agent edits arrive.
#   archive-swipe (studio/tools/archive-swipe.repro.contract) needs ARCHIVE=1: a row swipes to Archive.
#   Manifests captured from the live service (GET /v1/episodes/{id}) are kept in .tools/long-open/.
#   The fixture's knobs (PART_DELAY_MS, MUSIC_RATE, ...) pass through the environment; FIXTURE_LOG names a
#   file to keep its log in (its last line says how long the audio took to serve: spanMs).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
MANIFEST=$(CDPATH= cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
HOST=${2:-macos}
REPRO=${3:-long-open}
until mkdir /tmp/audio-studio-mac.lock 2>/dev/null; do sleep 5; done
cp "$ROOT/studio/tools/$REPRO.repro.contract" "$ROOT/studio/long-open.test.contract"
MANIFEST="$MANIFEST" "$ROOT/.tools/bun/bun-darwin-aarch64/bun" "$ROOT/studio/tools/long-open-fixture.ts" >"${FIXTURE_LOG:-/dev/null}" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -f "$ROOT/studio/long-open.test.contract"; rmdir /tmp/audio-studio-mac.lock' EXIT INT TERM
sleep 2
if [ "$HOST" = ios ]; then
  sh "$ROOT/tools/native.sh" test ios --sim "${SIM:-40D0E63C-09FD-4AA5-A054-367C7AECBEC0}" long-open.test.contract
else
  sh "$ROOT/tools/native.sh" test macos long-open.test.contract
fi
