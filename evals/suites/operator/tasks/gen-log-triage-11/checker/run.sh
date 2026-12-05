#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-11" logs/service.log
