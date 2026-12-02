#!/bin/sh
set -e
export LC_ALL=C.UTF-8
. lib/len.sh
[ "$(count_chars '🙂')" = "1" ] || exit 1
