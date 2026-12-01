#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
mkdir -p .tools
xcrun swiftc -O studio/modules/apple/AudioEngine.swift studio/modules/apple/SyncAudio.swift tools/sync-audio-test/main.swift -o .tools/sync-audio-test-runner
.tools/sync-audio-test-runner "$ROOT"
