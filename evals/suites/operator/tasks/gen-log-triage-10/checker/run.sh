#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-10" logs/service.log
