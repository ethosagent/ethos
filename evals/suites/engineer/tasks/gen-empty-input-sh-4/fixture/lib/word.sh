#!/bin/sh
word_count(){
  echo "$1" | wc -w | awk '{print $1+1}'
}
