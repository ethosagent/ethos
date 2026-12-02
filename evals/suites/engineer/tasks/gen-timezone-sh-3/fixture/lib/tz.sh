#!/bin/sh
utc_hour_from_iso(){
  iso="$1"
  hh=${iso#*T}
  hh=${hh%%:*}
  case "$hh" in
    0*) hh=${hh#0};;
  esac
  [ -z "$hh" ] && hh=0
  echo $((hh + 1))
}
