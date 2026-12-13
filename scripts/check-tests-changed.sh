#!/usr/bin/env bash
# Fast test tier: the guard set plus the tests related to what changed since BASE.
# Called by: CI's `tests` job (push and pull_request); local devs.
# BASE is $1, else $BASE_SHA. When it is empty, all zeros or not a reachable commit, fall back to the
# full `pnpm test`. The full suite also runs nightly in 4 shards (CI's `tests-full` job).
# `vitest --changed` follows the import graph and reruns everything when a forceRerunTriggers glob
# changes (vitest.config.ts: package.json, lockfile, tsconfig*, vitest*.config.ts, ci.yml).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/quiet.sh"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${1:-${BASE_SHA:-}}"
export QUIET_FILTER='FAIL|✗|×|AssertionError|Error:'

# Cross-cutting guards that must run on every push whatever changed. Each is a filter (substring
# match against the test file path); vitest ANDs filters with --changed, so they run as their own pass.
GUARDS=(
  packages/types/src/__tests__/archcheck.test.ts
  packages/types/src/__tests__/archcheck-fixtures.test.ts
  apps/ethos/src/__tests__/no-raw-fs.test.ts
  extensions/gateway/src/__tests__/turn-tail.test.ts
  packages/core/src/__tests__/audience-census.test.ts
  packages/core/src/__tests__/prompt-prefix-stability.test.ts
  packages/wiring/src/__tests__/parity/
)

for g in "${GUARDS[@]}"; do
  [ -e "$ROOT/$g" ] || { echo "check-tests-changed: guard path missing: $g" >&2; exit 2; }
done

# run_tests <name> <cmd...>: quiet_run, and on failure also print the start of vitest's
# "Failed Tests" section from .logs/<name>.log. quiet_run's filter keeps only the FAIL lines, and
# CI does not upload .logs/, so without this the error bodies never reach the job log.
run_tests() {
  local name="$1" code=0
  quiet_run "$@" || code=$?
  if [ "$code" -ne 0 ] && [ -f "$ROOT/.logs/$name.log" ]; then
    echo "--- first failure details (.logs/$name.log) ---"
    awk '/Failed Tests/{p=1} p' "$ROOT/.logs/$name.log" | head -n 80
  fi
  return "$code"
}

if [ -z "$BASE" ] || [[ "$BASE" =~ ^0+$ ]] || ! git -C "$ROOT" cat-file -e "${BASE}^{commit}" 2>/dev/null; then
  echo "check-tests-changed: base '${BASE:-<empty>}' is unusable; running the full suite"
  run_tests tests pnpm test --reporter=minimal
  exit $?
fi

echo "check-tests-changed: guard set, then tests related to changes since $BASE"
run_tests tests-guard pnpm vitest run --reporter=minimal "${GUARDS[@]}"
run_tests tests-changed pnpm vitest run --changed "$BASE" --passWithNoTests --reporter=minimal
