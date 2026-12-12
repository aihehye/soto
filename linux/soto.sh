#!/usr/bin/env sh
set -eu

FLAGS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/soto-flags.conf"
LEGACY_FLAGS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/wisper-flow-flags.conf"
EXTRA_FLAGS=""

if [ -n "${WAYLAND_DISPLAY:-}" ]; then
  EXTRA_FLAGS="--ozone-platform=wayland --enable-features=GlobalShortcutsPortal"
fi

if [ -f "$FLAGS_FILE" ]; then
  USER_FLAGS="$(grep -v '^[[:space:]]*#' "$FLAGS_FILE" | tr '\n' ' ')"
  EXTRA_FLAGS="$EXTRA_FLAGS $USER_FLAGS"
elif [ -f "$LEGACY_FLAGS_FILE" ]; then
  USER_FLAGS="$(grep -v '^[[:space:]]*#' "$LEGACY_FLAGS_FILE" | tr '\n' ' ')"
  EXTRA_FLAGS="$EXTRA_FLAGS $USER_FLAGS"
fi

# Prefer packaged app path, fallback to /opt/soto
if [ -x /usr/lib/soto/soto ]; then
  BIN="/usr/lib/soto/soto"
  # shellcheck disable=SC2086
  exec "$BIN" $EXTRA_FLAGS "$@"
elif [ -x /opt/soto/soto ]; then
  BIN="/opt/soto/soto"
  # shellcheck disable=SC2086
  exec "$BIN" $EXTRA_FLAGS "$@"
fi

if [ -x /opt/soto/node_modules/.bin/electron ]; then
  BIN="/opt/soto/node_modules/.bin/electron"
else
  BIN="$(command -v electron || echo electron)"
fi

if [ -f /opt/soto/package.json ] || [ -d /opt/soto ]; then
  APP_DIR="/opt/soto"
elif [ -f /usr/lib/soto/package.json ] || [ -d /usr/lib/soto ]; then
  APP_DIR="/usr/lib/soto"
else
  APP_DIR="/opt/soto"
fi

# shellcheck disable=SC2086
exec "$BIN" "$APP_DIR" $EXTRA_FLAGS "$@"
