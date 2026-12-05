#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-8" logs/service.log
