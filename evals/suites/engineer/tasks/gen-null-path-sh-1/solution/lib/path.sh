#!/bin/sh
join_rel(){
  base="$1"
  leaf="$2"
  [ -z "$base" ] && base="." 
  echo "$base/$leaf"
}
