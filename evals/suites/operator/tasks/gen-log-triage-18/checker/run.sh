#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-18" logs/service.log
