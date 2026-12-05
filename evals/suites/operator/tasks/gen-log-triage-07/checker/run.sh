#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-7" logs/service.log
