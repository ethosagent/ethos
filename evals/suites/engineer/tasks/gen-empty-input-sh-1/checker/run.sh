#!/bin/sh
set -e
. lib/word.sh
[ "$(word_count 'a b c')" = "3" ] || exit 1
[ "$(word_count '')" = "0" ] || exit 1
