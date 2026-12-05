#!/bin/sh
word_count(){
  [ -z "$1" ] && { echo 0; return; }
  echo "$1" | wc -w | tr -d ' '
}
