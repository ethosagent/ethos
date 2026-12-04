#!/bin/sh
set -e
. lib/enc.sh
printf '\xEF\xBB\xBFok' | strip_bom | grep -qx ok
