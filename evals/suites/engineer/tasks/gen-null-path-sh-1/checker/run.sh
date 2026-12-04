#!/bin/sh
set -e
. lib/path.sh
[ "$(join_rel tmp file)" = "tmp/file" ] || exit 1
