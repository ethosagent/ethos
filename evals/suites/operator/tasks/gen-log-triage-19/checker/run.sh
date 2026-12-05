#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-19" logs/service.log
