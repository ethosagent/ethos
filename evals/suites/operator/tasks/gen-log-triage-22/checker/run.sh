#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-22" logs/service.log
