#!/bin/sh
utc_hour_from_iso(){
  iso="$1"
  hh=${iso#*T}
  hh=${hh%%:*}
  echo $((10#$hh + 1))
}
