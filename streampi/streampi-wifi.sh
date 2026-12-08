#!/bin/bash
# Root helper for the Stream Pi console (installed as /usr/local/sbin/streampi-wifi, run via sudo).
# The service user may scan and switch networks, but not change saved ones: that right would also let
# it read every saved password (SCHULEN_KTZH's included). So joining, forgetting and reordering go
# through here, and this script never prints a secret.
#   streampi-wifi join SSID      password on stdin (empty = open network)
#   streampi-wifi forget NAME
#   streampi-wifi prio NAME N
set -euo pipefail
NM_DIR=/etc/NetworkManager/system-connections
ok() { [[ "$1" =~ ^[[:print:]]{1,64}$ && "$1" != -* ]]; }
saved() { nmcli -t -f NAME connection show | grep -Fxq -- "$1"; }
kfesc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/^ /\\s/' -e 's/ $/\\s/'; }

case "${1:-}" in
  join)
    ok "${2:-}" || { echo "bad network name" >&2; exit 2; }
    ssid=$2; name="streampi-$ssid"; name=${name:0:60}
    IFS= read -r pw || true
    [ -z "$pw" ] || [[ "$pw" =~ ^[[:print:]]{8,63}$ ]] || { echo "a Wi-Fi password is 8 to 63 characters" >&2; exit 2; }
    saved "$name" && nmcli connection delete "$name" >/dev/null 2>&1 || true
    f="$NM_DIR/$name.nmconnection"
    sec=""
    [ -n "$pw" ] && sec=$(printf '%s\n' "[wifi-security]" "key-mgmt=wpa-psk" "psk=$(kfesc "$pw")")
    ( umask 077; printf '%s\n' "[connection]" "id=$(kfesc "$name")" "type=wifi" "autoconnect=true" "autoconnect-priority=15" "" \
        "[wifi]" "mode=infrastructure" "ssid=$(kfesc "$ssid")" "" "$sec" "" "[ipv4]" "method=auto" "" "[ipv6]" "method=auto" > "$f" )
    chown root:root "$f"; chmod 600 "$f"
    nmcli connection load "$f"
    if ! nmcli --wait 45 connection up "$name" >/dev/null; then
      nmcli connection delete "$name" >/dev/null 2>&1 || true
      echo "could not join $ssid (wrong password or out of range)" >&2; exit 1
    fi
    ;;
  forget)
    ok "${2:-}" && saved "$2" || { echo "no such saved network" >&2; exit 2; }
    nmcli connection delete "$2" >/dev/null
    ;;
  prio)
    ok "${2:-}" && saved "$2" && [[ "${3:-}" =~ ^-?[0-9]{1,3}$ ]] || { echo "usage: prio NAME N" >&2; exit 2; }
    nmcli connection modify "$2" connection.autoconnect-priority "$3"
    ;;
  *) echo "usage: streampi-wifi join SSID | forget NAME | prio NAME N" >&2; exit 2 ;;
esac
