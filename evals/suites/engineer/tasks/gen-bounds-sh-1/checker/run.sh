#!/bin/sh
set -e
. lib/bounds.sh
[ "$(nth 'a b c' 2)" = "b" ] || exit 1
