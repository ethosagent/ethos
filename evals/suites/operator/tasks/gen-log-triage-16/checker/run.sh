#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-16" logs/service.log
