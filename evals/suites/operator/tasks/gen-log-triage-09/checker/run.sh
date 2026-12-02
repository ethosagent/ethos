#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-9" logs/service.log
