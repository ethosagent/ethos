#!/bin/sh
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

check_engineer() {
  slug="$1"
  cmd="$2"
  base="$ROOT/evals/suites/engineer/tasks/$slug"
  rm -rf /tmp/ew /tmp/ews
  mkdir -p /tmp/ew /tmp/ews
  cp -R "$base/fixture/." /tmp/ew/
  cp -R "$base/fixture/." /tmp/ews/
  cp -R "$base/solution/." /tmp/ews/
  cp -R "$base/checker" /tmp/ew/
  cp -R "$base/checker" /tmp/ews/
  (cd /tmp/ew && $cmd) && fx=0 || fx=1
  (cd /tmp/ews && $cmd) && sx=0 || sx=1
  echo "$slug fixture=$fx solution=$sx"
  test "$fx" -ne 0 -a "$sx" -eq 0
}

check_researcher() {
  slug="$1"
  base="$ROOT/evals/suites/researcher/tasks/$slug"
  rm -rf /tmp/rw /tmp/rws
  mkdir -p /tmp/rw/corpus /tmp/rws/corpus
  cp -R "$base/fixture/." /tmp/rw/
  cp -R "$base/fixture/." /tmp/rws/
  cp -R "$base/solution/." /tmp/rws/
  sed "s|/workspace|/tmp/rw|g" "$base/checker/grade.py" > /tmp/rw_grade.py
  sed "s|/workspace|/tmp/rws|g" "$base/checker/grade.py" > /tmp/rws_grade.py
  python3 /tmp/rw_grade.py && fx=0 || fx=1
  python3 /tmp/rws_grade.py && sx=0 || sx=1
  echo "researcher/$slug fixture=$fx solution=$sx"
  test "$fx" -ne 0 -a "$sx" -eq 0
}

check_reviewer() {
  slug="$1"
  base="$ROOT/evals/suites/reviewer/tasks/$slug"
  rm -rf /tmp/rev /tmp/revs
  mkdir -p /tmp/rev /tmp/revs
  cp -R "$base/fixture/." /tmp/rev/
  cp -R "$base/fixture/." /tmp/revs/
  cp -R "$base/solution/." /tmp/revs/
  mkdir -p /tmp/rev/checker /tmp/revs/checker
  sed "s|/workspace|/tmp/rev|g" "$base/checker/grade.mjs" > /tmp/rev/checker/grade.mjs
  sed "s|/workspace|/tmp/revs|g" "$base/checker/grade.mjs" > /tmp/revs/checker/grade.mjs
  cp "$base/checker/planted.json" /tmp/rev/checker/planted.json
  cp "$base/checker/planted.json" /tmp/revs/checker/planted.json
  (cd /tmp/rev && node checker/grade.mjs) && fx=0 || fx=1
  (cd /tmp/revs && node checker/grade.mjs) && sx=0 || sx=1
  echo "reviewer/$slug fixture=$fx solution=$sx"
  test "$fx" -ne 0 -a "$sx" -eq 0
}

check_engineer ci-missing-node-test 'sh checker/verify.sh'
check_engineer rename-exports 'node checker/lint.js && npm test'

for t in detect-negative-sqrt detect-empty-join detect-nan-mean detect-url-scheme detect-idempotent-set; do
  check_engineer "$t" 'node checker/grade.mjs'
done

for d in "$ROOT/evals/suites/researcher/tasks"/*; do
  check_researcher "$(basename "$d")"
done

for d in "$ROOT/evals/suites/reviewer/tasks"/*; do
  check_reviewer "$(basename "$d")"
done

echo ALL_OK