#!/bin/sh
set -e
grep -q '"test"' package.json || exit 1
npm test