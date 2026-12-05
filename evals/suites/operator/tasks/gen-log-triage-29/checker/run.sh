#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-29" logs/service.log
