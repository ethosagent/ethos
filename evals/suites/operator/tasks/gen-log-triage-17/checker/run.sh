#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-17" logs/service.log
