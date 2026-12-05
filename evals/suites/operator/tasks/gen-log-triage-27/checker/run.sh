#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-27" logs/service.log
