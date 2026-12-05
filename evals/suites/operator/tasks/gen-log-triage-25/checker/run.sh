#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-25" logs/service.log
