#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-13" logs/service.log
