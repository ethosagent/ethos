#!/bin/sh
count_chars(){
  echo -n "$1" | wc -c | tr -d ' '
}
