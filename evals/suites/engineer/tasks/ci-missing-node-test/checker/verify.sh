#!/bin/sh
set -e
case "ci-missing-node-test" in
  ci-missing-node-test) grep -q '"test"' package.json || exit 1 ;;
  ci-wrong-node) grep -q "node-version: '24'" .github/workflows/ci.yml || exit 1 ;;
  make-test-target) grep -q '^test:' Makefile || exit 1 ;;
  lint-script-name) grep -q '"lint"' package.json || exit 1 ;;
esac
npm test
