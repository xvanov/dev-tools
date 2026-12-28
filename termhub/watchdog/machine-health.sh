#!/usr/bin/env bash
# Is this machine about to have a bad day? Run by every watchdog cycle (Linux).
#
#   watchdog/machine-health.sh            # check, alert on what is new
#   watchdog/machine-health.sh --print    # show every reading, alert nobody
#
# Alerts go to the log, the desktop, and a phone when <data dir>/watchdog/alerts.json has
# {"server": "https://ntfy...", "topic": "..."} (the topic is a secret). One alert per
# problem, repeated every 6 h while it lasts. The only repair made here is starting
# disk-janitor, which deletes rebuildable caches only.

set -uo pipefail

DATA_DIR="${TERMHUB_DATA_DIR:-$HOME/.local/termhub}"
WD_DIR="$DATA_DIR/watchdog"; STATE="$WD_DIR/health"
[ -f "$WD_DIR/DISABLED" ] && exit 0
mkdir -p "$STATE"
PRINT=""; [ "${1:-}" = --print ] && PRINT=1
REPEAT=21600

send() {
  notify-send -u critical "$(hostname): $1" "$2" 2>/dev/null
  [ -r "$WD_DIR/alerts.json" ] || return 0
  python3 - "$WD_DIR/alerts.json" "$(hostname): $1" "$2" <<'PY' 2>/dev/null
import json, sys, urllib.request
c = json.load(open(sys.argv[1]))
body = json.dumps({"topic": c["topic"], "title": sys.argv[2], "message": sys.argv[3], "priority": 4}).encode()
urllib.request.urlopen(urllib.request.Request(c["server"], body, {"Content-Type": "application/json"}), timeout=8)
PY
}

# check <key> <is it bad: 0|1> <title> <reading>
check() {
  local f="$STATE/$1" now; now="$(date +%s)"
  if [ -n "$PRINT" ]; then printf '%-4s %-14s %s\n' "$([ "$2" = 1 ] && echo BAD || echo ok)" "$1" "$4"; return 1; fi
  if [ "$2" != 1 ]; then
    [ -f "$f" ] && { rm -f "$f"; printf '%s [ok] machine-health: %s recovered (%s)\n' "$(date '+%F %T')" "$1" "$4" >>"$WD_DIR/watchdog.log"; }
    return 1
  fi
  [ -f "$f" ] && [ $(( now - $(stat -c %Y "$f") )) -lt "$REPEAT" ] && return 1
  touch "$f"
  printf '%s [warn] machine-health: %s: %s\n' "$(date '+%F %T')" "$3" "$4" >>"$WD_DIR/watchdog.log"
  send "$3" "$4"
}
over() { awk -v a="$1" -v b="$2" 'BEGIN{print (a+0 >= b+0) ? 1 : 0}'; }

read -r total avail stotal sfree < <(awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} /^SwapTotal/{s=$2} /^SwapFree/{f=$2} END{print t,a,s,f}' /proc/meminfo)
used=$(( 100 - avail * 100 / total ))
check memory "$(over $used 92)" "memory almost full" "${used}% of RAM in use. Biggest: $(ps -eo rss=,comm= --sort=-rss | head -3 | awk '{printf "%s %dMB  ", $2, $1/1024}')"
[ "$stotal" -gt 0 ] && { sw=$(( 100 - sfree * 100 / stotal )); check swap "$(over $sw 50)" "swap filling up" "${sw}% of swap in use"; }
stall="$(sed -n 's/^full .*avg300=\([0-9.]*\).*/\1/p' /proc/pressure/memory)"
check memory-stall "$(over "$stall" 20)" "machine is stalling on memory" "stalled ${stall}% of the last 5 minutes"
io="$(sed -n 's/^full .*avg300=\([0-9.]*\).*/\1/p' /proc/pressure/io)"
check disk-stall "$(over "$io" 40)" "machine is stalling on disk" "stalled ${io}% of the last 5 minutes"

disk="$(df --output=pcent "$HOME" | tail -1 | tr -dc 0-9)"
check disk "$(over "$disk" 88)" "disk filling up" "${disk}% used (over 88%, caches are cleaned automatically)" \
  && systemctl --user start --no-block disk-janitor.service 2>/dev/null
inodes="$(df --output=ipcent "$HOME" | tail -1 | tr -dc 0-9)"
check inodes "$(over "${inodes:-0}" 88)" "disk is running out of file slots" "${inodes:-0}% of inodes used"

cpu="$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1)"
[ -n "$cpu" ] && check cpu-heat "$(over $(( cpu / 1000 )) 97)" "CPU very hot" "$(( cpu / 1000 ))C"
if gpu="$(timeout 5 nvidia-smi --query-gpu=memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | head -1)" && [ -n "$gpu" ]; then
  IFS=', ' read -r gu gt gc <<<"$gpu"
  check gpu-memory "$(over $(( gu * 100 / gt )) 95)" "GPU memory full" "${gu} of ${gt} MB"
  check gpu-heat "$(over "$gc" 87)" "GPU very hot" "${gc}C"
elif command -v nvidia-smi >/dev/null 2>&1; then
  check gpu-driver 1 "GPU not answering" "nvidia-smi failed or hung"
fi

# Disk wear: hourly is plenty, and it needs root.
if [ -n "$PRINT" ] || [ -z "$(find "$STATE/.smart" -mmin -60 2>/dev/null)" ]; then
  touch "$STATE/.smart"
  for d in /dev/nvme?n1; do
    [ -b "$d" ] || continue
    out="$(sudo -n smartctl -H -A "$d" 2>/dev/null)" || true
    [ -n "$out" ] || continue
    wear="$(sed -n 's/^Percentage Used: *\([0-9]*\)%.*/\1/p' <<<"$out")"
    bad=0; grep -q 'result: PASSED' <<<"$out" || bad=1; [ "${wear:-0}" -ge 90 ] && bad=1
    check "ssd-${d##*/}" $bad "SSD may be failing" "$d: $(sed -n 's/.*test result: //p' <<<"$out"), ${wear:-?}% worn, $(sed -n 's/^Media and Data Integrity Errors: *//p' <<<"$out") media errors"
  done
fi

down=""
for u in termhub termhub-ptyd termhub-devservers pa-worker; do
  systemctl --user is-enabled -q "$u" 2>/dev/null && ! systemctl --user is-active -q "$u" && down="$down $u"
done
for u in docker earlyoom tailscaled; do
  systemctl is-enabled -q "$u" 2>/dev/null && ! systemctl is-active -q "$u" && down="$down $u"
done
check services "$([ -n "$down" ] && echo 1 || echo 0)" "services down" "${down:-all running}"
exit 0
