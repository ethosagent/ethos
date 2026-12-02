#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-37" logs/service.log
