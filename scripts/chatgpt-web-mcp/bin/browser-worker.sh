#!/bin/bash
# Lance le browser worker sous un affichage virtuel prive.
#
# Un script plutot qu un ExecStart direct : les arguments de Xvfb contiennent des
# espaces, et systemd les couperait au mauvais endroit.
#
# -nolisten tcp n est pas cosmetique : sans lui, Xvfb ouvrirait un port X11
# joignable. Le seul acces graphique prevu est un tunnel SSH vers le socket local.
set -euo pipefail

export HOME=/home/chatgptmcp
export DISPLAY="${CGW_DISPLAY:-:99}"
NUM="${DISPLAY#:}"

exec /usr/bin/xvfb-run \
  --server-num="$NUM" \
  --server-args="-screen 0 1280x900x24 -nolisten tcp" \
  /usr/bin/node /opt/chatgpt-web-mcp/src/browser/worker.js
