#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-20" logs/service.log
