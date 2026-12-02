#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-15" logs/service.log
