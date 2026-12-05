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
TZ=UTC node --test test/task.test.js
TZ=Asia/Kolkata node --test test/task.test.js
