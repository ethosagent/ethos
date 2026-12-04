#!/bin/sh
# Container entrypoint: Xvfb, Openbox, then two x11vnc servers on container loopback.
#   :5900  -viewonly  (live view, input ignored by the server)
#   :5901  control    (connected only while a person holds the input lock)
# Neither port is published: the host reaches them with `docker exec -i ... socat`.
# W and H come from container env set by `docker run -e` (DockerDesktopHost).
set -eu

W="${DESKTOP_W:-1280}"
H="${DESKTOP_H:-800}"

# Apps started from Openbox inherit the proxy (docker exec and the entrypoint do not read /etc/environment).
# Only desktopd's loopback listener answers on this port, and only in proxy mode.
export http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128
export HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128
export no_proxy=localhost,127.0.0.1 NO_PROXY=localhost,127.0.0.1

mkdir -p -m 1777 /tmp/.X11-unix 2>/dev/null || true

Xvfb :1 -screen 0 "${W}x${H}x24" -nolisten tcp &

i=0
until xdpyinfo -display :1 >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then
    echo "Xvfb did not start" >&2
    exit 1
  fi
  sleep 0.1
done

openbox &

x11vnc -display :1 -viewonly -localhost -rfbport 5900 -shared -forever -nopw -quiet -bg -o /tmp/x11vnc-view.log
x11vnc -display :1 -localhost -rfbport 5901 -shared -forever -nopw -quiet -bg -o /tmp/x11vnc-control.log

trap 'exit 0' TERM INT
while :; do
  sleep 1 &
  wait $!
done
