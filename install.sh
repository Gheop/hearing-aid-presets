#!/bin/bash
# Installs the user-side pieces: GNOME extension, connect script, user service.
# With --tray, installs the tray app instead of the extension and the service.
# System-side pieces (bluetoothd configuration) are printed at the end, they
# need root and a bluetoothd restart, see README.

set -eu
TRAY=0
case "${1:-}" in
    "") ;;
    --tray) TRAY=1 ;;
    *) echo "Usage: $0 [--tray]" >&2; exit 1 ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
UUID="hearing-aid-presets@gheop.github"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="$HOME/.config/systemd/user"
CONF_DIR="$HOME/.config/hearing-aids"
TRAY_DIR="$HOME/.local/share/hearing-aids-tray"

# Translations: compile every po/<lang>.po into a locale tree. The .mo files are
# not versioned, so msgfmt (gettext) is required.
install_translations() {
    local po lang
    if ! command -v msgfmt > /dev/null; then
        echo "msgfmt not found: install gettext (dnf install gettext / apt install gettext) and run again." >&2
        exit 1
    fi
    for po in "$HERE"/po/*.po; do
        [ -e "$po" ] || continue
        lang="$(basename "$po" .po)"
        mkdir -p "$1/$lang/LC_MESSAGES"
        msgfmt --check -o "$1/$lang/LC_MESSAGES/hearing-aid-presets.mo" "$po"
    done
}

if [ "$TRAY" = 0 ]; then
    echo "Extension -> $EXT_DIR"
    mkdir -p "$EXT_DIR"
    cp -r "$HERE/extension/." "$EXT_DIR/"
    install_translations "$EXT_DIR/locale"
fi

echo "Scripts -> $BIN_DIR"
mkdir -p "$BIN_DIR"
install -m 755 "$HERE/scripts/connect-hearing-aids" "$BIN_DIR/connect-hearing-aids"
install -m 755 "$HERE/scripts/fix-hearing-aids" "$BIN_DIR/fix-hearing-aids"

if [ "$TRAY" = 1 ]; then
    echo "Tray app -> $TRAY_DIR"
    mkdir -p "$TRAY_DIR/tray" "$TRAY_DIR/extension/icons"
    cp "$HERE/tray/hearing-aids-tray.js" "$TRAY_DIR/tray/"
    cp "$HERE/extension/hearingAids.js" "$TRAY_DIR/extension/"
    cp "$HERE/extension/icons/hearing-aid-symbolic.svg" "$TRAY_DIR/extension/icons/"
    install_translations "$TRAY_DIR/locale"
    cat > "$BIN_DIR/hearing-aids-tray" <<EOF
#!/bin/sh
exec gjs -m "$TRAY_DIR/tray/hearing-aids-tray.js" "\$@"
EOF
    chmod 755 "$BIN_DIR/hearing-aids-tray"
else
    echo "User service -> $UNIT_DIR/hearing-aids-connect.service"
    mkdir -p "$UNIT_DIR"
    cp "$HERE/systemd/user/hearing-aids-connect.service" "$UNIT_DIR/"
    systemctl --user daemon-reload
    systemctl --user enable hearing-aids-connect.service
fi

if [ ! -f "$CONF_DIR/devices.conf" ]; then
    mkdir -p "$CONF_DIR"
    cat > "$CONF_DIR/devices.conf" <<'EOF'
# MAC addresses of your hearing aids (bluetoothctl devices)
LEFT=AA:BB:CC:DD:EE:FF
RIGHT=AA:BB:CC:DD:EE:00
# Optional names shown in GNOME. The left aid carries the stereo sink, so a
# name without a side suffix reads better in the sound menu.
LEFT_ALIAS="Hearing aids"
RIGHT_ALIAS="Hearing aids R"
EOF
    echo "Created $CONF_DIR/devices.conf: edit it with your aids' MAC addresses."
fi

# Enable the extension for the next session (GNOME only loads new extensions
# at login).
if [ "$TRAY" = 0 ]; then
    gnome-extensions enable "$UUID"
fi

cat <<EOF

Done. Remaining steps (root):
  1. Edit /etc/bluetooth/main.conf as in bluetooth/main.conf.snippet
  2. sudo mkdir -p /etc/systemd/system/bluetooth.service.d
     sudo cp $HERE/bluetooth/noplugin-vcp.conf /etc/systemd/system/bluetooth.service.d/
  3. sudo systemctl daemon-reload && sudo systemctl restart bluetooth
  4. Optional, lets the script restart bluetoothd by itself as a last resort:
     sed "s/@USER@/$USER/" $HERE/bluetooth/50-hearing-aids-bluetooth.rules \
         | sudo tee /etc/polkit-1/rules.d/50-hearing-aids-bluetooth.rules > /dev/null
EOF
if [ "$TRAY" = 1 ]; then
    cat <<EOF
Then start $BIN_DIR/hearing-aids-tray with your session. For Sway, in
~/.config/sway/config:
  exec $BIN_DIR/hearing-aids-tray
EOF
else
    cat <<EOF
Then log out and back in: the extension loads at login and the service
connects the aids.
EOF
fi
