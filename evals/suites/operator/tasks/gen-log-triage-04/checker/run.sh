#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-4" logs/service.log
