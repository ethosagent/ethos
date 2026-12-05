#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-35" logs/service.log
