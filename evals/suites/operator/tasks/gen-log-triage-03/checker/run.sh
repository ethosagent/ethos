#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-3" logs/service.log
