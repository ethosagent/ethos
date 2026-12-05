#!/bin/sh
take_n(){
  echo "$1" | cut -d' ' -f1-$((3+1))
}
