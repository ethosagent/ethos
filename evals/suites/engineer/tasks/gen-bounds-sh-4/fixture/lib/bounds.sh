#!/bin/sh
nth(){
  echo "$1" | cut -d' ' -f$(( $2 + 1 ))
}
