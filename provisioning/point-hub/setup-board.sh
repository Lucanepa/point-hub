#!/bin/bash
# One-time setup of a Point Hub board (Pi 5, Raspberry Pi OS Lite 64-bit). Run ON the Pi, as root,
# from a checkout of this repo. Safe to run again. See README.md in this folder for the order.
#
# NOT YET RUN ON THE REAL BOARD. Everything it installs was written before the parts arrived; go
# through README.md's bench list and expect to fix the odd line.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root: sudo $0"; exit 1; }
REPO=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$REPO/provisioning/point-hub"
OWNER=pi
LED=/home/$OWNER/ledbox
BRIDGE=/home/$OWNER/ledbox-bridge
STATE=/data/pointhub
NODE_VERSION=${NODE_VERSION:-22.23.4}

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y python3-pil i2c-tools build-essential curl rsync dnsmasq iptables \
  labwc squeekboard wlr-randr chromium libglib2.0-bin dbus swaybg plymouth util-linux-extra
# The eScoresheet runs natively on the screen. The arm64 .deb is a workflow artifact, not on APT: put
# it in the repo folder before this script, or install it later.
for deb in "$REPO"/openvolley-escoresheet_*_arm64.deb; do
  [ -e "$deb" ] && apt-get install -y "$deb"
done

echo "== time zone"
# The installer leaves Europe/London; the board, OpenVolley's clock and its set start times are Swiss.
timedatectl set-timezone "${BOARD_TZ:-Europe/Zurich}"

echo "== boot config (managed block, replaced on every run)"
CFG=/boot/firmware/config.txt
sed -i '/^# >>> point-hub/,/^# <<< point-hub/d' "$CFG"
cat >> "$CFG" <<'CONF'
# >>> point-hub (provisioning/point-hub/setup-board.sh)
enable_uart=0
# I2C0 on GPIO0/1 for the hub. dtparam=i2c_vc=on is the Pi 4's switch and does nothing on the Pi 5
# (bench, 10 Nov 2026): the Pi 5 needs its own overlay.
dtoverlay=i2c0-pi5
# The onboard RTC has no battery and would be rtc0, the one the kernel sets the time from. Off, so
# the DS3231 is rtc0 (bench, 27 Nov 2026).
dtparam=rtc=off
dtoverlay=i2c-rtc,ds3231,i2c0
gpio=18=op,dh
# No rainbow square: the boot picture is ours (Plymouth, firmware/screen-splash)
disable_splash=1
# <<< point-hub
CONF
# /dev/i2c-N: without i2c-dev the bus is in the kernel but pointhubd cannot open it (mini, 27 Nov 2026).
echo i2c-dev > /etc/modules-load.d/pointhub-i2c.conf
modprobe i2c-dev || true
sed -i 's/ *console=serial0,[0-9]*//' /boot/firmware/cmdline.txt
# A quiet boot behind the Point Hub picture: no kernel text, no cursor, no Raspberry logos.
# shellcheck source=../lib-provision.sh
LP_NAME=setup-board  # lib-provision.sh names its backup dir after it; unset, lp_cmdline_edit aborts the run
. "$REPO/provisioning/lib-provision.sh"
# console=tty3: the kernel's and systemd's own messages (also at power-off, bench 16.11) go to a
# console nobody looks at, not the screen's tty1; ssh is the way in for debugging.
lp_cmdline_edit "console=tty3 quiet splash plymouth.ignore-serial-consoles logo.nologo vt.global_cursor_default=0 loglevel=3 systemd.show_status=false rd.udev.log_level=3" ""
# The screen's mode from the very first picture: the boot picture at the screen's size and 60 Hz,
# the rate the touchscreen runs at (pointhub-screen). The MINIX offers 120 Hz first, so the boot
# came up at 120 and labwc's switch to 60 re-synced the screen ("HDMI" on the MINIX, bench 16.11).
for c in /sys/class/drm/card*-HDMI-A-*; do
  [ "$(cat "$c/status" 2>/dev/null)" = connected ] || continue
  m=$(head -1 "$c/modes" 2>/dev/null); [ -n "$m" ] || continue
  lp_cmdline_edit "video=${c##*/card[0-9]-}:${m}@60" ""
  break
done

echo "== boot picture (firmware/screen-splash)"
rsync -a --delete "$REPO/firmware/screen-splash/plymouth/" /usr/share/plymouth/themes/pointhub/
plymouth-set-default-theme -R pointhub
# The picture stays until the screen is up: the boot reaches its end in ~5 s, long before labwc,
# and Plymouth's own quit there showed the boot text in between (bench 16.11). Plymouth now quits
# only in pointhub-screen.service (ExecStartPre: plymouth quit --retain-splash).
mkdir -p /etc/systemd/system/plymouth-quit.service.d
cat > /etc/systemd/system/plymouth-quit.service.d/pointhub.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/bin/true
EOF
mkdir -p /opt/pointhub/screen-splash
install -m 0644 "$REPO"/firmware/screen-splash/splash.html "$REPO"/firmware/screen-splash/splash-*.png /opt/pointhub/screen-splash/

echo "== Node $NODE_VERSION (arm64)"
if ! /opt/nodejs/bin/node -v 2>/dev/null | grep -qx "v$NODE_VERSION"; then
  T=$(mktemp -d)
  curl -fsSL -o "$T/node.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-arm64.tar.xz"
  curl -fsSL -o "$T/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  want=$(grep " node-v$NODE_VERSION-linux-arm64.tar.xz\$" "$T/SHASUMS256.txt" | cut -d' ' -f1)
  [ "$(sha256sum "$T/node.tar.xz" | cut -d' ' -f1)" = "$want" ] || { echo "Node checksum mismatch"; exit 1; }
  mkdir -p "/opt/nodejs-$NODE_VERSION"
  tar -xJf "$T/node.tar.xz" --strip-components=1 -C "/opt/nodejs-$NODE_VERSION"
  ln -sfn "/opt/nodejs-$NODE_VERSION" /opt/nodejs
  ln -sf /opt/nodejs/bin/node /usr/local/bin/node
  rm -rf "$T"
fi

echo "== hardware service"
mkdir -p /opt/pointhub
install -m 0755 "$REPO/firmware/pointhubd/pointhubd.py" /opt/pointhub/pointhubd.py
install -m 0755 "$HERE/pointhub-screen" /opt/pointhub/pointhub-screen
rsync -a --delete "$HERE/squeekboard/" /opt/pointhub/squeekboard/
install -m 0755 "$HERE/pointhub-backup-stick" /opt/pointhub/pointhub-backup-stick
install -m 0644 "$HERE/99-pointhub-backup-stick.rules" /etc/udev/rules.d/99-pointhub-backup-stick.rules
install -m 0644 "$HERE/90-pointhub-touch-dup.rules" /etc/udev/rules.d/90-pointhub-touch-dup.rules
[ -e /etc/default/pointhubd ] || cat > /etc/default/pointhubd <<'CONF'
# PH_I2C_BUS=0            found by itself; set it only if the probe picks the wrong bus
# PH_BENCH_SUPPLY_W=60    a bench supply instead of a USB-PD charger
# PH_FULL_WHITE_MA=19800  calibration (BUILD.md section 5.5); PH_IDLE_MA, PH_PI_W, PH_TABLET_W
CONF

[ -e /etc/default/pointhub-screen ] || cat > /etc/default/pointhub-screen <<'CONF'
# The MINIX hangs upside down in the flap (ports by the hinge): the picture and the touch are turned.
# 0 on a bench, with the screen the right way up.
POINTHUB_SCREEN_ROTATE=180
CONF

echo "== renderer and LED driver"
install -d -o "$OWNER" -g "$OWNER" "$LED" "$LED/bin" "$LED/www" "$LED/media"
rsync -a --delete --exclude='__pycache__' "$REPO/firmware/openscore/layout/" "$LED/layout/"
# The C0270's authored screens too, without its three-module test screen: the eight-module one above.
for f in "$REPO"/layouts/*_kscw_*.xml "$REPO"/layouts/*_beach_matchscore.xml "$REPO"/layouts/*_basketball_matchscore.xml "$REPO"/layouts/20_openvolley_timeout.xml; do
  case "$f" in *36_kscw_test.xml) continue ;; esac
  install -m 0644 "$f" "$LED/layout/"
done
install -m 0644 "$REPO/firmware/openscore/openscore.py" "$LED/openscore.py"
rsync -a "$REPO/firmware/openscore/fonts/" "$LED/fonts/"
rsync -a "$REPO/firmware/openscore/media/" "$LED/media/"
[ -e "$LED/setting.ini" ] || install -m 0644 "$REPO/firmware/openscore/setting-point-hub.ini" "$LED/setting.ini"
install -m 0755 "$HERE/startled" "$LED/bin/startled"
WORK=$(mktemp -d)
(cd "$REPO/firmware/flushbuffer" && WORK="$WORK" BACKEND=piomatter ./build.sh)
BIN=$(ls "$WORK"/Adafruit_Blinka_Raspberry_Pi5_Piomatter-*/flushBuffer2 2>/dev/null | head -1)
[ -x "$BIN" ] || { echo "flushBuffer2 did not build"; exit 1; }
install -m 0755 "$BIN" "$LED/bin/flushBuffer2"
rm -rf "$WORK"
chown -R "$OWNER:$OWNER" "$LED"

echo "== console and bridge"
rsync -a --delete --exclude='.git' --exclude='node_modules' --exclude='.env' --exclude='settings.json' --exclude='data' \
  "$REPO/" "$BRIDGE/"
[ -e "$BRIDGE/.env" ] || cat > "$BRIDGE/.env" <<CONF
LEDBOX_HOST=127.0.0.1
STATE_DIR=$STATE
CONF
chown -R "$OWNER:$OWNER" "$BRIDGE"
install -m 0644 "$REPO/systemd/ledbox-bridge.service" /etc/systemd/system/ledbox-bridge.service
install -d -o "$OWNER" -g "$OWNER" "$STATE" /data/screen /data/backups /data/backups/openvolley
# A fresh board asks what the screen shows (BUILD.md section 10.1).
# The screen starts by asking: Point Hub or OpenVolley. Only on a new board: the C0270 has no screen.
[ -e "$STATE/settings.json" ] || { echo '{"screenApp":"ask"}' > "$STATE/settings.json"; chown "$OWNER:$OWNER" "$STATE/settings.json"; }

# What the screen's "Load from Wiedisync" needs: the club's board token and a scorer PIN, because the
# roster holds birthdates. Asked once; empty skips it, and OpenVolley then says what is missing.
if [ -t 0 ] && ! grep -q '^LIVE_PUBLISH_TOKEN=' "$BRIDGE/.env"; then
  read -r -s -p "Wiedisync board token (LIVE_PUBLISH_TOKEN, Enter to skip): " token; echo
  [ -z "$token" ] || { umask 077; printf 'LIVE_PUBLISH_TOKEN=%s\n' "$token" >> "$BRIDGE/.env"; }
  chown "$OWNER:$OWNER" "$BRIDGE/.env"; chmod 600 "$BRIDGE/.env"
fi
if [ -t 0 ] && ! grep -q '"scorerPin": *"[0-9]' "$STATE/settings.json"; then
  read -r -s -p "Scorer PIN for this board, 1-8 digits (Enter to skip): " pin; echo
  case "$pin" in
    '') ;;
    *[!0-9]*|?????????*) echo "Not 1-8 digits: set it later in Point Hub, Settings." ;;
    *) PIN="$pin" python3 -c 'import json,os,sys; f=sys.argv[1]; d=json.load(open(f)); d["scorerPin"]=os.environ["PIN"]; json.dump(d,open(f,"w"))' "$STATE/settings.json" ;;
  esac
fi

echo "== sudo: only what the appliance calls, nothing else"
cat > /etc/sudoers.d/020_pointhub <<CONF
$OWNER ALL=(root) NOPASSWD: /usr/bin/systemctl restart ledbox-bridge, /usr/bin/systemctl restart pointhub-led, /usr/bin/systemctl reboot, /usr/bin/systemctl poweroff, /usr/bin/date -s *, /usr/sbin/fake-hwclock save
CONF
chmod 0440 /etc/sudoers.d/020_pointhub
visudo -cf /etc/sudoers.d/020_pointhub

echo "== network: built-in radio as wlan1 (client only), cable on eth0"
cat > /etc/systemd/network/10-pointhub-wlan1.link <<'CONF'
[Match]
Driver=brcmfmac
[Link]
Name=wlan1
CONF
nmcli connection delete pointhub-cable 2>/dev/null || true
nmcli connection add type ethernet con-name pointhub-cable ifname eth0 ipv4.method manual \
  ipv4.addresses 192.168.5.1/24 ipv4.never-default yes ipv6.method disabled connection.autoconnect yes
cat > /etc/dnsmasq.d/pointhub-cable.conf <<'CONF'
# The tablet on the DATA cable. No router and no DNS option: it must not route through the board.
interface=eth0
except-interface=wlan1
except-interface=tailscale0
bind-dynamic
port=0
dhcp-range=192.168.5.50,192.168.5.99,255.255.255.0,15m
dhcp-option=3
dhcp-option=6
CONF
systemctl enable dnsmasq

echo "== firewall: OpenVolley's ports on the cable only"
echo 'ETH0_EXTRA_PORTS="5173 8080"' > /etc/default/ledbox-firewall
install -m 0755 "$REPO/provisioning/ledbox-firewall.sh" /usr/local/sbin/ledbox-lan-guard.sh
install -m 0644 "$REPO/provisioning/ledbox-lan-guard.service" /etc/systemd/system/ledbox-lan-guard.service

echo "== control network: the cable never routes to the internet"
# The firewall above drops every forwarded packet; this turns forwarding off in the kernel too and
# checks dnsmasq answers no DNS on the cable (port=0). See lock-control-network.sh.
bash "$REPO/provisioning/lock-control-network.sh" --apply || echo "!! lock-control-network.sh failed — see above"
install -m 0644 "$REPO/provisioning/ledbox-buffer-tmpfs.service" /etc/systemd/system/ledbox-buffer-tmpfs.service
install -m 0755 "$REPO/provisioning/ledbox-buffer-tmpfs.sh" /usr/local/sbin/ledbox-buffer-tmpfs

echo "== services"
for u in pointhubd.service pointhub-led.service pointhub-openscore.service pointhub-screen.service \
         pointhub-screen.path pointhub-screen-restart.service pointhub-shutdown-light.service \
         pointhub-backup-stick@.service pointhub-rtc-retry.service; do
  install -m 0644 "$HERE/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable pointhubd pointhub-led pointhub-openscore ledbox-bridge pointhub-screen pointhub-screen.path \
  pointhub-shutdown-light ledbox-lan-guard ledbox-buffer-tmpfs pointhub-rtc-retry

cat <<DONE

Done. Reboot, then:
  /opt/pointhub/pointhubd.py probe      which small boards answer
  journalctl -u pointhubd -u pointhub-led -u pointhub-openscore -u ledbox-bridge -b
No openvolley-escoresheet_*_arm64.deb in the repo folder? Install it, the start screen offers only Point Hub until then.
Before any hall use: enable-readonly-root.sh, and README.md's security list.
DONE
