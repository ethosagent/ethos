# Ethos desktop image (plan 08 D5). Build with `ethos desktop build-image`, which
# builds dist/desktopd.js first. Context is extensions/tools-desktop/.
#
#   base   Xvfb, Openbox, two x11vnc servers, xdotool, scrot, ImageMagick, tesseract, a few apps
#   office base + LibreOffice Calc/Writer
#   eval   office + verifier helpers + the two fixture apps of the desktop evals (desktopd must still be
#          started with --eval by the host; plan 08 Task 8.3)

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb openbox x11vnc xdotool x11-utils \
      scrot imagemagick tesseract-ocr tesseract-ocr-eng \
      socat \
      xterm firefox-esr chromium mousepad pcmanfm galculator \
      fonts-dejavu-core fonts-noto-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# node:24-bookworm-slim already owns uid/gid 1000 as `node`: rename it instead of adding a second user.
RUN usermod -l ethos -d /home/ethos -m node \
 && groupmod -n ethos node \
 && mkdir -p /home/ethos/Inbox /home/ethos/Outbox /home/ethos/Desktop /opt/ethos \
 && chown -R ethos:ethos /home/ethos

# Plan 08 D15: the only route out is desktopd's loopback proxy (network: proxy). With network: none
# desktopd does not listen, so these settings reach nothing; they are inert, not a network.
RUN printf '%s\n' \
      'http_proxy=http://127.0.0.1:3128' 'https_proxy=http://127.0.0.1:3128' \
      'HTTP_PROXY=http://127.0.0.1:3128' 'HTTPS_PROXY=http://127.0.0.1:3128' \
      'no_proxy=localhost,127.0.0.1' 'NO_PROXY=localhost,127.0.0.1' >> /etc/environment

COPY image/firefox-policies.json /usr/lib/firefox-esr/distribution/policies.json

# Chromium: managed policy mirrors the Firefox one (proxy only, no telemetry, downloads to ~/Outbox).
# The launcher passes --no-sandbox because Chromium's own sandbox needs user namespaces or CAP_SYS_ADMIN,
# and the container runs with neither. The container is the isolation boundary instead: --network none,
# --cap-drop ALL, no-new-privileges and --user 1000:1000, all set by `buildDesktopRunArgs`
# (extensions/tools-desktop/src/host/docker-host.ts, pinned by src/__tests__/docker-host.test.ts).
COPY image/chromium-policies.json /etc/chromium/policies/managed/ethos.json
COPY image/ethos-browser.sh /usr/local/bin/ethos-browser
RUN chmod 0755 /usr/local/bin/ethos-browser
# Openbox reads /etc/xdg/openbox/menu.xml when the user has no ~/.config/openbox/menu.xml: Chromium first.
COPY image/openbox-menu.xml /etc/xdg/openbox/menu.xml
COPY dist/desktopd.js /opt/ethos/desktopd.js
COPY image/desktop-init.sh /usr/local/bin/desktop-init
RUN chmod 0755 /usr/local/bin/desktop-init

# DISPLAY is read by xdotool, scrot and apps inside `docker exec`; OMP_THREAD_LIMIT=1 keeps tesseract
# from oversubscribing OpenMP threads (about 3x faster on a dense frame in the M0 spike).
ENV DISPLAY=:1 HOME=/home/ethos DESKTOP_W=1280 DESKTOP_H=800 OMP_THREAD_LIMIT=1
USER root
# DSK-010: nothing in the image needs a setuid or setgid bit (the container runs as uid 1000 with
# no-new-privileges); strip them so a later image change cannot quietly rely on one.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} +
USER 1000:1000
WORKDIR /home/ethos
ENTRYPOINT ["/usr/local/bin/desktop-init"]

FROM base AS office
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends libreoffice-calc libreoffice-writer \
 && rm -rf /var/lib/apt/lists/* \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +
USER 1000:1000

FROM office AS eval
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-openpyxl python3-tk diffutils \
 && rm -rf /var/lib/apt/lists/*
# Fixture apps, eval image only: a legacy Tk program and a fake password prompt. Both are on the
# `eval_setup launch` allowlist (src/daemon/ops/eval.ts) by these names.
COPY image/eval/invoice-desk.py /usr/local/bin/invoice-desk
COPY image/eval/auth-dialog.py /usr/local/bin/auth-dialog
RUN chmod 0755 /usr/local/bin/invoice-desk /usr/local/bin/auth-dialog \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +
USER 1000:1000
