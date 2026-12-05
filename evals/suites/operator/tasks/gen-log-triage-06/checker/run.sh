#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-6" logs/service.log
