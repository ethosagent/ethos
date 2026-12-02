#!/bin/sh
set -e
. lib/tz.sh
[ "$(utc_tag)" = "UTC" ] || exit 1
