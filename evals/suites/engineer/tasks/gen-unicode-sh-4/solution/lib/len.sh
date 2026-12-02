#!/bin/sh
count_chars(){
  printf '%s' "$1" | wc -m | tr -d ' '
}
