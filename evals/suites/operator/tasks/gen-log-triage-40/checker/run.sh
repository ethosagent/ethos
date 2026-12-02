#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-40" logs/service.log
