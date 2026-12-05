#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-14" logs/service.log
