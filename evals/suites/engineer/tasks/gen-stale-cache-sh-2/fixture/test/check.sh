#!/bin/sh
set -e
. lib/store.sh
clear
[ "$(get)" = "0" ] || exit 1
