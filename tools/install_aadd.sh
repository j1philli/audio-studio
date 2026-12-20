#!/bin/sh
# Prepare an isolated, offline-at-runtime CPU detector on Linux or macOS (Python 3.11+).
set -eu
root=$1
python3 -m venv "$root/venv"
python="$root/venv/bin/python"
"$python" -c 'import sys; assert sys.version_info >= (3,11), "AADD requires Python 3.11+"'
if [ "$(uname)" = Linux ]; then
  "$python" -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.14.1 torchvision==0.29.1
else
  "$python" -m pip install --no-cache-dir torch==2.15.0 torchvision==0.29.2
fi
"$python" -m pip install --no-cache-dir transformers==4.57.6 \
  'aadd @ https://codeload.github.com/gertelrina/aadd/zip/bdc1b248a7b7ea5df1ab2ab4b8de200a15fedd1f#sha256=7e9baa282aa789c63eaffd8be5bc5420af4e6c77850219edf3b59837c0dd2d9c'
mkdir -p "$root/models/whisper-small"
fetch() {
  curl --fail --location --retry 3 "$1" -o "$2.part"
  "$python" -c 'import sys,hashlib; sys.exit(hashlib.file_digest(open(sys.argv[1],"rb"),"sha256").hexdigest()!=sys.argv[2])' "$2.part" "$3"
  mv "$2.part" "$2"
}
fetch https://huggingface.co/gertelrina/aadd/resolve/30a8ebfb1aa5e4bb8a9bb4362bfe3b77eb27fe80/aadd_v3_1_whisper_small_frames.pt \
  "$root/models/aadd.pt" 2c16784eed10b47f6b071373d0420245470b017bbc2b3e59b2c27ae73568348b
fetch https://huggingface.co/openai/whisper-small/resolve/main/config.json \
  "$root/models/whisper-small/config.json" e6a2b489da1b5aed65a8eb8d1e7466fa867ad5643a8bc138ba708bd56b2875c4
