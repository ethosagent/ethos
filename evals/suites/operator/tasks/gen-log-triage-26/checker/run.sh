#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-26" logs/service.log
