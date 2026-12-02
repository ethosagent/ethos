#!/bin/sh
set -e
. lib/len.sh
[ "$(count_chars '🙂')" = "1" ] || exit 1
