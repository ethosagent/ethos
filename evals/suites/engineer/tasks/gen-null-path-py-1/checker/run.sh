#!/bin/sh
# Hidden grader: pristine tests from checker/test/ run against a writable copy
# of the read-only workspace, so edits to the visible test/ never count.
set -e
C=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cp -R ./. "$T"
chmod -R u+w "$T"
rm -rf "$T/test"
cp -R "$C/test" "$T/test"
chmod -R u+w "$T/test"
cd "$T"
# -I: a module planted in the workspace never shadows the stdlib (unittest included).
python3 -I -c "import sys, unittest; sys.path.append('.'); unittest.main(module=None, argv=['unittest', 'discover', '-s', 'test', '-p', 'test_*.py'])"
