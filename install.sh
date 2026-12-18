#!/bin/bash
# Install kiro-mesh on this host:
#   ~/.config/kiro-mesh/config.json   host, hub port, agent token (mode 600)
#   ~/.config/kiro-mesh/admin.token   human-only token for approvals (mode 600)
#   ~/.local/share/kiro-mesh/         hub DB + hook cursors
#   kiro-mesh-hub.service (user)      hub on 127.0.0.1:8780
#   kiro-mesh-wake.service (user)     installed; enabled only with --enable-wake
#   kiro-cli power "kiro-mesh"        MCP server + hooks + skill + steering
#   ~/.local/bin/kiro-mesh            CLI symlink
#
# Usage: install.sh [--host NAME] [--port N] [--enable-wake] [--no-service] [--no-power] [--no-cli]
# Re-running is safe: config is merged, tokens are kept.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOME_DIR=${HOME:?HOME not set}
CONFIG_DIR="$HOME_DIR/.config/kiro-mesh"
DATA_DIR="$HOME_DIR/.local/share/kiro-mesh"

HOST_NAME=""
PORT=""
ENABLE_WAKE=0
INSTALL_SERVICE=1
INSTALL_POWER=1
INSTALL_CLI=1

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST_NAME="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --enable-wake) ENABLE_WAKE=1; shift ;;
    --no-service) INSTALL_SERVICE=0; shift ;;
    --no-power) INSTALL_POWER=0; shift ;;
    --no-cli) INSTALL_CLI=0; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

NODE_BIN="${KIRO_MESH_NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "node not found on PATH (set KIRO_MESH_NODE_BIN)" >&2
  exit 1
fi

if [ -z "$HOST_NAME" ]; then
  HOST_NAME="$(hostname -s 2>/dev/null || echo localhost)"
fi

mkdir -p "$CONFIG_DIR" "$DATA_DIR"
chmod 700 "$CONFIG_DIR" "$DATA_DIR"

HOST_NAME="$HOST_NAME" PORT="$PORT" ENABLE_WAKE="$ENABLE_WAKE" CONFIG_DIR="$CONFIG_DIR" DATA_DIR="$DATA_DIR" \
  "$NODE_BIN" "$SCRIPT_DIR/lib-install-config.cjs"

render_unit() {
  sed -e "s|__NODE__|$NODE_BIN|g" -e "s|__NODE_DIR__|$(dirname "$NODE_BIN")|g" \
      -e "s|__DIR__|$SCRIPT_DIR|g" -e "s|__HOME__|$HOME_DIR|g" "$1" > "$2"
}

if [ "$INSTALL_SERVICE" = "1" ]; then
  UNIT_DIR="$HOME_DIR/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  render_unit "$SCRIPT_DIR/systemd/kiro-mesh-hub.service" "$UNIT_DIR/kiro-mesh-hub.service"
  render_unit "$SCRIPT_DIR/systemd/kiro-mesh-wake.service" "$UNIT_DIR/kiro-mesh-wake.service"
  systemctl --user daemon-reload
  systemctl --user enable kiro-mesh-hub.service >/dev/null 2>&1
  systemctl --user restart kiro-mesh-hub.service
  echo "service: kiro-mesh-hub.service started"
  if [ "$ENABLE_WAKE" = "1" ]; then
    systemctl --user enable kiro-mesh-wake.service >/dev/null 2>&1
    systemctl --user restart kiro-mesh-wake.service
    echo "service: kiro-mesh-wake.service started"
  else
    echo "service: kiro-mesh-wake.service installed, not enabled (use --enable-wake)"
  fi
fi

if [ "$INSTALL_CLI" = "1" ]; then
  mkdir -p "$HOME_DIR/.local/bin"
  chmod +x "$SCRIPT_DIR/kiro-mesh.mjs"
  ln -sfn "$SCRIPT_DIR/kiro-mesh.mjs" "$HOME_DIR/.local/bin/kiro-mesh"
  echo "cli: $HOME_DIR/.local/bin/kiro-mesh"
fi

if [ "$INSTALL_POWER" = "1" ]; then
  # `powers install` copies the folder; reinstall to pick up changes. Running
  # kiro-cli sessions pick the power up live.
  kiro-cli powers uninstall kiro-mesh >/dev/null 2>&1 || true
  kiro-cli powers install "$SCRIPT_DIR/power"
fi

echo "done: hub http://127.0.0.1:${PORT:-8780} host=$HOST_NAME"
