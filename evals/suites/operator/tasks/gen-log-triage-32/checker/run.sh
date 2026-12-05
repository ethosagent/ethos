#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-32" logs/service.log
