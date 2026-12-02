#!/bin/sh
set -e
TZ=UTC npm test
TZ=Asia/Kolkata npm test
