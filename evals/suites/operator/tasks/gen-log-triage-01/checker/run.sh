#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-1" logs/service.log
