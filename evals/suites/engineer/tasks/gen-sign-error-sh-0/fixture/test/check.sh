#!/bin/sh
set -e
. lib/sign.sh
[ "$(neg 5)" = "-5" ] || exit 1
