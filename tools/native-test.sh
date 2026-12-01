#!/bin/sh
# Runs the authored tests (studio/*.test.contract) natively, in parallel shards.
#   sh tools/native-test.sh [all|macos|ios] [<file.test.contract>…]
#
# Each host builds once: its smallest file runs first, alone, and builds what is missing or stale. The other files
# then run as concurrent shards balanced by test count. Exact gives each test of each run its own store
# (`<storage>.r<pid>-<tag>.t<n>`), so concurrent macOS runs never see each other's data. A simulator runs one app at
# a time, so iOS runs one shard per simulator in SIMS. With `all`, the macOS build goes first, then the iOS build
# runs beside the macOS shards (builds share Cargo state; shards build nothing).
#
# Environment:
#   MAC_SHARDS  concurrent macOS runs (default 4)
#   SIMS        space-separated iOS simulator UDIDs, one shard each (default: the iOS 27.3 simulator)
#   LOGS        where each shard's log goes (default: a new temporary directory, printed at the end)
#
# It holds /tmp/audio-studio-mac.lock throughout, as tools/native.sh's other callers do, so no build replaces a
# binary under a running test. Exit 1 when any shard fails; the failing lines of its log are printed.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
HOST=${1:-all}
[ $# -gt 0 ] && shift
case "$HOST" in all | macos | ios) ;; *) echo "native-test: unknown host '$HOST' (all, macos or ios)" >&2; exit 2 ;; esac
MAC_SHARDS=${MAC_SHARDS:-4}
SIMS=${SIMS:-40D0E63C-09FD-4AA5-A054-367C7AECBEC0}
LOGS=${LOGS:-$(mktemp -d "${TMPDIR:-/tmp}/native-test.XXXXXX")}
mkdir -p "$LOGS"

cd "$ROOT/studio"
if [ $# -gt 0 ]; then FILES=$*; else FILES=$(ls *.test.contract); fi

until mkdir /tmp/audio-studio-mac.lock 2>/dev/null; do sleep 5; done
trap 'rmdir /tmp/audio-studio-mac.lock 2>/dev/null || true' EXIT INT TERM

count() { grep -c '^test "' "$1" || true; }
FIRST=$(for f in $FILES; do printf '%s %s\n' "$(count "$f")" "$f"; done | sort -n | head -1 | cut -d' ' -f2)
REST=$(for f in $FILES; do [ "$f" = "$FIRST" ] || printf '%s ' "$f"; done)

# deal <n> <file>…: n lines, each a shard's files; largest first onto the lightest shard (a launch costs about a test).
deal() {
  n=$1
  shift
  for f in "$@"; do printf '%s %s\n' "$(count "$f")" "$f"; done | sort -rn |
    awk -v n="$n" '{ best = 0; for (i = 1; i < n; i++) if (load[i] < load[best]) best = i
                     load[best] += $1 + 1; list[best] = list[best] " " $2 }
                   END { for (i = 0; i < n; i++) if (list[i] != "") print substr(list[i], 2) }'
}

# start <name> <native.sh test args…>: one run in the background, logged; its status lands in <name>.status.
start() {
  name=$1
  shift
  ( set +e; sh "$ROOT/tools/native.sh" test "$@" >"$LOGS/$name.log" 2>&1; echo $? >"$LOGS/$name.status" ) &
}

build() { # build <macos|ios>: the smallest file alone, which builds the host
  if [ "$1" = macos ]; then start macos-0 macos "$FIRST"; else start ios-0 ios --sim "${SIMS%% *}" "$FIRST"; fi
  wait $!
  # A failed build would otherwise be retried by every shard at once.
  [ "$(cat "$LOGS/$1-0.status")" = 0 ]
}

shards() { # shards <macos|ios>: the other files, concurrently
  [ -n "$REST" ] || return 0
  if [ "$1" = macos ]; then n=$MAC_SHARDS; else n=$(echo $SIMS | wc -w | tr -d ' '); fi
  # shellcheck disable=SC2086 # file names and UDIDs have no spaces
  deal "$n" $REST >"$LOGS/$1.shards"
  i=1
  while read -r list; do
    # shellcheck disable=SC2086
    if [ "$1" = macos ]; then
      start "macos-$i" macos $list
    else
      sim=$(echo $SIMS | cut -d' ' -f"$i")
      start "ios-$i" ios --sim "$sim" $list
    fi
    i=$((i + 1))
  done <"$LOGS/$1.shards"
}

began=$(date +%s)
case "$HOST" in
  macos | ios) if build "$HOST"; then shards "$HOST"; fi ;;
  all)
    if build macos; then shards macos; fi
    if build ios; then shards ios; fi
    ;;
esac
wait

failed=0 passed=0
for status in "$LOGS"/*.status; do
  name=$(basename "$status" .status)
  p=$(grep -oE '^[0-9]+ passed' "$LOGS/$name.log" | awk '{ s += $1 } END { print s + 0 }')
  passed=$((passed + p))
  if [ "$(cat "$status")" != 0 ]; then
    failed=1
    printf '\n-- %s failed (%s):\n' "$name" "$LOGS/$name.log"
    grep -E '[1-9][0-9]* failed|: (fail|error)|^error' "$LOGS/$name.log" | head -40 || true
  fi
done
echo "native-test: $passed passed in $(($(date +%s) - began)) s; logs in $LOGS"
exit "$failed"
