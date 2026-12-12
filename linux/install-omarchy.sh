#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$PROJECT_DIR"

echo "=== Soto — Omarchy / Arch Installer ==="

if command -v pacman >/dev/null 2>&1; then
  echo "[1/6] Checking system packages..."
  MISSING=()
  for pkg in wl-clipboard pipewire vulkan-icd-loader; do
    if ! pacman -Qi "$pkg" >/dev/null 2>&1; then
      MISSING+=("$pkg")
    fi
  done
  if [ "${#MISSING[@]}" -gt 0 ]; then
    echo "Installing missing packages: ${MISSING[*]}"
    sudo pacman -S --needed --noconfirm "${MISSING[@]}"
  fi
fi

echo "[2/6] Building fast Unix socket trigger (soto-ctl)..."
if command -v gcc >/dev/null 2>&1; then
  gcc -O2 -Wall -Wextra -o linux/soto-ctl linux/soto-ctl.c
  sudo install -Dm755 linux/soto-ctl /usr/local/bin/soto-ctl
else
  echo "gcc not found — installing shell/socat fallback soto-ctl"
  sudo install -Dm755 linux/soto-ctl.sh /usr/local/bin/soto-ctl
fi

echo "[3/6] Installing Node dependencies & building Electron app..."
npm install
npm run generate:assets
npm run build

echo "[4/6] Downloading Linux GPU runtimes (lean Vulkan CrispASR + CUDA/Vulkan llama-server) & models..."
node scripts/download-model.mjs --with-crispasr

echo "[5/6] Installing launcher, desktop entry, and systemd user service..."
# Clean up legacy wisper-flow installation artifacts when upgrading to soto
systemctl --user disable --now wisper-flow.service >/dev/null 2>&1 || true
rm -f "${HOME}/.config/systemd/user/wisper-flow.service"
rm -f "${XDG_RUNTIME_DIR:-/tmp}/wisper-flow.sock"
sudo rm -f /usr/local/bin/wisper-flow /usr/local/bin/wisper-flow-ctl /usr/bin/wisper-flow-ctl \
  /usr/share/applications/wisper-flow.desktop /usr/share/icons/hicolor/256x256/apps/wisper-flow.png
sudo rm -rf /opt/wisper-flow
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
if [ -f "${CONFIG_HOME}/wisper-flow-flags.conf" ] && [ ! -f "${CONFIG_HOME}/soto-flags.conf" ]; then
  mv "${CONFIG_HOME}/wisper-flow-flags.conf" "${CONFIG_HOME}/soto-flags.conf"
fi

APP_DIR="/opt/soto"
sudo mkdir -p "$APP_DIR"
sudo rsync -a --delete --exclude '.git' "$PROJECT_DIR/" "$APP_DIR/"
sudo ln -sf /usr/local/bin/soto-ctl /usr/bin/soto-ctl
sudo install -Dm755 linux/soto.sh /usr/local/bin/soto
sudo install -Dm644 linux/soto.desktop /usr/share/applications/soto.desktop
sudo sed -i 's|/usr/bin/soto|/usr/local/bin/soto|g' /usr/share/applications/soto.desktop
sudo install -Dm644 assets/icons/app.png /usr/share/icons/hicolor/256x256/apps/soto.png
mkdir -p "${HOME}/.config/systemd/user"
sed 's|/usr/bin/soto|/usr/local/bin/soto|g' linux/soto.service > "${HOME}/.config/systemd/user/soto.service"
systemctl --user daemon-reload || true

echo "[6/6] Configuring Omarchy / Hyprland bindings, HUD rules, and theme hook..."
/usr/local/bin/soto --setup-omarchy || true
systemctl --user enable --now soto.service || true

echo ""
echo "Done! Soto is installed and configured for Omarchy."
echo "Hold Right Alt for Push-to-Talk, or tap Alt+Space for Hands-Free."
