#!/bin/sh
# Chromium launcher for the desktop image. --no-sandbox: see the comment above COPY chromium-policies.json
# in image/Dockerfile (the container, not Chromium, is the isolation boundary).
exec chromium --no-sandbox --no-first-run --no-default-browser-check --disable-dev-shm-usage \
  --proxy-server=http://127.0.0.1:3128 --user-data-dir=/home/ethos/.config/chromium "$@"
