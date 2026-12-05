# Minimal eval base: Python 3.12, git, and pytest for running task tests.
FROM python:3.12-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir pytest

WORKDIR /workspace
