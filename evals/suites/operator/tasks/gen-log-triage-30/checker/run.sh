#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-30" logs/service.log
