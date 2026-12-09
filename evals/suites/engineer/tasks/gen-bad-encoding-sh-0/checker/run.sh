#!/bin/sh
set -e
. lib/enc.sh
printf '\357\273\277ok' | strip_bom | grep -qx ok
