#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-23" logs/service.log
