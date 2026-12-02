#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-24" logs/service.log
