#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-5" logs/service.log
