#!/bin/sh
set -e
TZ=UTC . lib/tz.sh
[ "$(utc_hour_from_iso 2020-06-01T13:00:00Z)" = "13" ] || exit 1
TZ=Asia/Kolkata . lib/tz.sh
[ "$(utc_hour_from_iso 2020-06-01T13:00:00Z)" = "13" ] || exit 1
