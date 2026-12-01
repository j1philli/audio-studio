#!/bin/sh
# Single local/CI check entry point (no simulators, under a minute: the tests run as parallel shards).
#
#   tools/check.sh            contract build, biome check, typecheck (service + tools), bun test service studio/tests
#   tools/check.sh contract   only regenerate studio/app.contract.d.ts (used by `pretest`)
#
# Environment:
#   TEST_SHARDS  how many parallel `bun test` processes (default: half the CPUs, 1 to 8).
#   BUN    Bun >= 1.4.2 to use. Default: .tools/bun/bun-darwin-aarch64/bun, then `bun` on PATH.
#   EXACT  Exact checkout used by studio/exact.mjs. Default: vendor/exact (tools/bootstrap.sh).
#
# studio/app.contract.d.ts is generated and gitignored; the service and its tests import
# types from it, so the contract build must run before `tsc` on a fresh clone.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
export PATH="$HOME/.cargo/bin:$PATH"
export EXACT_FEEDBACK=0
MIN_BUN=1.4.2

fail() { echo "check: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

version_ok() { # version_ok <have> <want>: true when have >= want (numeric x.y.z)
  awk -v have="$1" -v want="$2" 'BEGIN {
    split(have, h, /[.-]/); split(want, w, /[.-]/)
    for (i = 1; i <= 3; i++) { if (h[i] + 0 > w[i] + 0) exit 0; if (h[i] + 0 < w[i] + 0) exit 1 }
    exit 0 }'
}

find_bun() {
  for candidate in "${BUN:-}" "$ROOT/.tools/bun/bun-darwin-aarch64/bun" "$(command -v bun 2>/dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    have=$("$candidate" --version 2>/dev/null || true)
    if [ -n "$have" ] && version_ok "$have" "$MIN_BUN"; then
      BUN=$candidate; export BUN; return 0
    fi
    echo "check: skipping $candidate (Bun ${have:-unknown}; need >= $MIN_BUN)" >&2
  done
  fail "Bun >= $MIN_BUN not found. Set BUN=/path/to/bun, run tools/bootstrap.sh (installs .tools/bun), or put bun on PATH."
}

contract_build() {
  if [ -z "${EXACT:-}" ] && [ ! -f vendor/exact/scripts/app-cli.mjs ]; then
    fail "no Exact checkout: run tools/bootstrap.sh (creates vendor/exact) or set EXACT=/path/to/exact."
  fi
  if [ -n "${EXACT:-}" ]; then EXACT=$(CDPATH= cd -- "$EXACT" && pwd); export EXACT; fi
  step "contract build (regenerates studio/app.contract.d.ts)"
  out=$(cd studio && "$BUN" exact.mjs contract build app.contract --json --errors-only) || { printf '%s\n' "$out" >&2; fail "contract build failed"; }
  case "$out" in
    ''|'[]') ;;
    *) printf '%s\n' "$out" >&2; fail "contract build reported errors" ;;
  esac
  [ -f studio/app.contract.d.ts ] || fail "contract build did not produce studio/app.contract.d.ts"
}

find_bun
echo "check: using $BUN ($("$BUN" --version))"

case "${1:-all}" in
  contract) contract_build; exit 0 ;;
  all) ;;
  *) fail "unknown argument '$1' (expected: contract)" ;;
esac

if [ ! -d node_modules ]; then
  step "bun install --frozen-lockfile"
  "$BUN" install --frozen-lockfile
fi

for tool in ffmpeg ffprobe python3; do
  command -v "$tool" >/dev/null 2>&1 || echo "check: warning: $tool not on PATH; audio tests and fixtures need it" >&2
done

contract_build

# biome.jsonc `files.includes` covers service/**, studio/tests/** and tools/**.
# TODO(stage 8): studio/*.ts and studio/*.contract join once the native owner's refactor lands.
step "biome check (format + lint)"
"$BUN" x biome check

step "tsc --noEmit (service + studio entry points)"
"$BUN" x tsc --noEmit

step "tsc -p tsconfig.tools.json (tools/*.ts)"
"$BUN" x tsc --noEmit -p tsconfig.tools.json

# One `bun test` runs its files one after another (about 90 s here); the files are independent (temporary
# directories, port 0), so they run as parallel shards dealt round-robin from the sorted list. TEST_SHARDS=1
# runs them in one process. Paths carry `./`: a bare path is a name filter, under which child processes
# printed nothing.
step "bun test service studio/tests"
SHARDS=${TEST_SHARDS:-$(n=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4); n=$((n / 2)); [ "$n" -lt 1 ] && n=1; [ "$n" -gt 8 ] && n=8; echo "$n")}
LOGS=$(mktemp -d "${TMPDIR:-/tmp}/check-tests.XXXXXX")
trap 'rm -rf "$LOGS"' EXIT
find service studio/tests -name '*.test.ts' -not -path '*/node_modules/*' | LC_ALL=C sort |
  awk -v n="$SHARDS" -v dir="$LOGS" '{ print "./" $0 > (dir "/files" (NR - 1) % n) }'
pids=""
for list in "$LOGS"/files*; do
  shard=${list##*/files}
  # shellcheck disable=SC2046 # one argument per file path; the paths have no spaces
  ( set +e; "$BUN" test $(cat "$list") >"$LOGS/out$shard" 2>&1; echo $? >"$LOGS/status$shard" ) &
  pids="$pids $!"
done
wait $pids || true
failed=0 passed=0
for list in "$LOGS"/files*; do
  shard=${list##*/files}
  p=$(sed -n 's/^ *\([0-9][0-9]*\) pass$/\1/p' "$LOGS/out$shard" | tail -1)
  passed=$((passed + ${p:-0}))
  if [ "$(cat "$LOGS/status$shard")" != 0 ]; then
    failed=1
    printf '\n-- shard %s failed:\n' "$shard"
    cat "$LOGS/out$shard"
  fi
done
echo "bun test: $passed passed in $SHARDS shards"
[ "$failed" = 0 ] || fail "bun test failed (TEST_SHARDS=1 runs every file in one process, for full output)"

printf '\ncheck: ok\n'
