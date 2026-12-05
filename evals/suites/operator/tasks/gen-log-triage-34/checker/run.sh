#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-34" logs/service.log
