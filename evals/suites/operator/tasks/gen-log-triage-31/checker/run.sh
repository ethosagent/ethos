#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-31" logs/service.log
