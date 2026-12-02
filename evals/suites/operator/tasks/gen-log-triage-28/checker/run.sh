#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-28" logs/service.log
