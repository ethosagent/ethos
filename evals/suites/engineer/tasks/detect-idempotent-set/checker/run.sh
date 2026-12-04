#!/bin/sh
# Hidden grader: the agent's test/agent.test.js must pass on the pristine
# lib and fail on the mutant; both ship in this checker dir, not the workspace.
set -e
C=$(cd "$(dirname "$0")" && pwd)
test -f test/agent.test.js
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cp -R ./. "$T"
chmod -R u+w "$T"
mkdir -p "$T/lib"
cd "$T"
cat "$C/lib/unique.js" > lib/unique.js
node --test test/agent.test.js
cat "$C/mutant/lib/unique.js" > lib/unique.js
if node --test test/agent.test.js; then exit 1; fi
