#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-12" logs/service.log
