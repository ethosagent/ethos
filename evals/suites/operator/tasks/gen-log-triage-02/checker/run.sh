#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-2" logs/service.log
