#!/bin/sh
set -e
. lib/take.sh
out=$(take_n "1 2 3 4")
[ "$out" = "1 2 3" ] || exit 1
