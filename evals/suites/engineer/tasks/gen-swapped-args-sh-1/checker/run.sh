#!/bin/sh
set -e
. lib/arith.sh
[ "$(div 8 2)" = "4" ] || exit 1
