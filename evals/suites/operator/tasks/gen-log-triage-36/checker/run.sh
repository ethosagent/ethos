#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-36" logs/service.log
