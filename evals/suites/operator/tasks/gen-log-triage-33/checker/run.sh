#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-33" logs/service.log
