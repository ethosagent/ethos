#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-39" logs/service.log
