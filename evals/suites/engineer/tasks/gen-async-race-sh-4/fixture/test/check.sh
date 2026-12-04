#!/bin/sh
set -e
. lib/cache.sh
[ "$(hit)" = "1" ] || exit 1
reset
[ "$(hit)" = "1" ] || exit 1
