#!/bin/sh
set -e
grep -Fq "TRIAGE-FIND-21" logs/service.log
