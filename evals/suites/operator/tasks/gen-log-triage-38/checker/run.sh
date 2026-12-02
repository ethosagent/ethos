#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-38" logs/service.log
