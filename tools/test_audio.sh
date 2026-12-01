#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
mkdir -p .tools
xcrun swiftc -O studio/modules/apple/AudioEngine.swift studio/modules/apple/LiveAudio.swift tools/audio-test/main.swift -o .tools/audio-engine-test-runner
.tools/audio-engine-test-runner "$ROOT" "$@"
