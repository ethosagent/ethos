#!/bin/sh
# Host-check generated tasks: fixture exit != 0, fixture+solution exit 0.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SUMMARY=0

check_engineer() {
  slug="$1"
  cmd="$2"
  base="$ROOT/evals/suites/engineer/tasks/$slug"
  rm -rf /tmp/ew /tmp/ews
  mkdir -p /tmp/ew /tmp/ews
  cp -R "$base/fixture/." /tmp/ew/
  cp -R "$base/fixture/." /tmp/ews/
  cp -R "$base/solution/." /tmp/ews/
  if [ -d "$base/checker" ]; then
    cp -R "$base/checker" /tmp/ew/
    cp -R "$base/checker" /tmp/ews/
  fi
  (cd /tmp/ew && eval "$cmd") && fx=0 || fx=1
  (cd /tmp/ews && eval "$cmd") && sx=0 || sx=1
  echo "engineer/$slug fixture=$fx solution=$sx ($cmd)"
  test "$fx" -ne 0 -a "$sx" -eq 0
}

check_researcher() {
  slug="$1"
  base="$ROOT/evals/suites/researcher/tasks/$slug"
  rm -rf /tmp/rw /tmp/rws
  mkdir -p /tmp/rw /tmp/rws
  cp -R "$base/fixture/." /tmp/rw/
  cp -R "$base/fixture/." /tmp/rws/
  cp -R "$base/solution/." /tmp/rws/
  sed "s|/workspace|/tmp/rw|g" "$base/checker/grade.py" > /tmp/rw_grade.py
  sed "s|/workspace|/tmp/rws|g" "$base/checker/grade.py" > /tmp/rws_grade.py
  python3 /tmp/rw_grade.py && fx=0 || fx=1
  python3 /tmp/rws_grade.py && sx=0 || sx=1
  echo "researcher/$slug fixture=$fx solution=$sx (python3 checker/grade.py)"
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
  echo "reviewer/$slug fixture=$fx solution=$sx (node checker/grade.mjs)"
  test "$fx" -ne 0 -a "$sx" -eq 0
}

for d in "$ROOT/evals/suites/engineer/tasks"/gen-*; do
  [ -d "$d" ] || continue
  slug=$(basename "$d")
  case "$slug" in
    *-js-*|*-py-*|*-sh-*)
      if echo "$slug" | grep -q -- '-sh-'; then
        check_engineer "$slug" 'sh checker/run.sh'
      elif echo "$slug" | grep -q -- '-py-'; then
        check_engineer "$slug" "python3 -m unittest discover -s test -p 'test_*.py'"
      elif [ -f "$d/fixture/checker/run.sh" ]; then
        check_engineer "$slug" 'TZ=UTC sh checker/run.sh'
      else
        check_engineer "$slug" 'TZ=UTC npm test'
      fi
      ;;
  esac
  SUMMARY=$((SUMMARY + 1))
done

for d in "$ROOT/evals/suites/researcher/tasks"/gen-*; do
  [ -d "$d" ] || continue
  check_researcher "$(basename "$d")"
  SUMMARY=$((SUMMARY + 1))
done

for d in "$ROOT/evals/suites/reviewer/tasks"/gen-*; do
  [ -d "$d" ] || continue
  check_reviewer "$(basename "$d")"
  SUMMARY=$((SUMMARY + 1))
done

echo "ALL_OK generated_tasks=$SUMMARY"