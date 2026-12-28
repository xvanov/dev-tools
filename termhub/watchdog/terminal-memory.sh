#!/usr/bin/env bash
# Keep one runaway dev server from freezing every terminal (Linux).
#
#   watchdog/terminal-memory.sh corral    # move dev servers into devservers.slice
#   watchdog/terminal-memory.sh relieve   # terminals throttled? stop the biggest dev server
#   watchdog/terminal-memory.sh loop      # corral every 3s (termhub-devservers.service)
#   TERMHUB_TM_DRY_RUN=1 ...              # say what would happen, change nothing
#
# WHY: every terminal lives in termhub-ptyd.service's cgroup and shares its MemoryHigh.
# Above MemoryHigh the kernel does not kill anything, it puts EVERY process in the group
# to sleep. On 2026-12-28 one `next dev` started by an agent grew to 9G: both open agent
# sessions froze, new ones could not start, and /api/health stayed ok throughout, so the
# watchdog saw a healthy termhub.
#
# corral: cgroup v2 does not move memory already charged, so a server must be moved while
# it is still small. That is why this is a 3s loop and not part of the 2min watchdog, and
# why a server that is already big is left for `relieve`.
# relieve: only ever kills a process identified as a dev server. Anything else (a tsc, an
# agent) may be somebody's work, so that is reported and left alone.

set -uo pipefail

DATA_DIR="${TERMHUB_DATA_DIR:-$HOME/.local/termhub}"
WD_DIR="$DATA_DIR/watchdog"
LOG="$WD_DIR/watchdog.log"
UNIT="${TERMHUB_PTYD_UNIT:-termhub-ptyd.service}"
SLICE="devservers.slice"
DRY="${TERMHUB_TM_DRY_RUN:-}"
MOVE_MAX_MB=1500        # bigger than this: too late to move
PRESSURE_MIN=40         # % of the last minute in which everything was stalled

log() {
  local line; line="$(date '+%Y-%m-%d %H:%M:%S') [$1] terminal-memory: $2"
  echo "$line"
  [ -n "$DRY" ] || { mkdir -p "$WD_DIR" && printf '%s\n' "$line" >>"$LOG"; } 2>/dev/null || true
}

cgroup_dir() {
  if [ -n "${TERMHUB_TM_CGROUP:-}" ]; then echo "$TERMHUB_TM_CGROUP"; return; fi
  local g; g="$(systemctl --user show "$UNIT" -p ControlGroup --value 2>/dev/null)"
  [ -n "$g" ] && echo "/sys/fs/cgroup$g"
}

rss_mb() { awk '/^(VmRSS|VmSwap)/{s+=$2} END{print int(s/1024)}' "/proc/$1/status" 2>/dev/null || echo 0; }

# node running `next dev`, a next-server it titled itself, or a vite dev server. The
# executable is checked too: a shell or an agent whose arguments merely mention "next dev"
# is not one.
is_dev_server() {
  local exe cmd
  exe="$(readlink "/proc/$1/exe" 2>/dev/null)" || return 1
  case "${exe##*/}" in node|nodejs|bun|bun.exe) ;; *) return 1 ;; esac
  cmd="$(tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null)"
  [[ $cmd =~ ^next-server ]] && return 0
  [[ $cmd =~ /next\ dev(\ |$) ]] && return 0
  [[ $cmd =~ /vite(\.js)?(\ |$) && ! $cmd =~ /vite(\.js)?\ (build|preview|optimize)(\ |$) ]]
}

dev_servers() {   # pids in the terminals' cgroup, one per line
  local dir="$1" p files=()
  while read -r p; do files+=("/proc/$p/cmdline"); done <"$dir/cgroup.procs"
  [ "${#files[@]}" -gt 0 ] || return 0
  # One cheap grep per round; only the few candidates get a closer look.
  grep -lzE '^next-server|/next$|/vite(\.js)?$' "${files[@]}" 2>/dev/null \
    | while IFS=/ read -r _ _ p _; do is_dev_server "$p" && echo "$p"; done
}

with_children() {
  local p="$1" c
  echo "$p"
  for c in $(cat "/proc/$p"/task/*/children 2>/dev/null); do with_children "$c"; done
}

# A helper the server forked while it was being moved stays behind. Send it after its parent.
stragglers() {
  local dir="$1" p parent scope root
  root="$(systemctl --user show "$SLICE" -p ControlGroup --value 2>/dev/null)"
  [ -n "$root" ] && [ -d "/sys/fs/cgroup$root" ] || return 0
  # shellcheck disable=SC2046
  awk 'FNR==NR {kept[$1]; next} {pid=$1; sub(/^.*\) /, ""); if ($2 in kept) print pid, $2}' \
    <(cat "/sys/fs/cgroup$root"/*/cgroup.procs 2>/dev/null; echo none) \
    $(sed 's|.*|/proc/&/stat|' "$dir/cgroup.procs") 2>/dev/null \
  | while read -r p parent; do
      [ "$(rss_mb "$p")" -le "$MOVE_MAX_MB" ] || continue
      scope="$(sed -n 's|^0::.*/||p' "/proc/$parent/cgroup" 2>/dev/null)"
      case "$scope" in devserver-*.scope) ;; *) continue ;; esac
      if [ -n "$DRY" ]; then log info "would move helper $p into $scope"; continue; fi
      # Written directly: systemd's AttachProcessesToUnit refuses a scope without delegation.
      { echo "$p" >"/sys/fs/cgroup$root/$scope/cgroup.procs"; } 2>/dev/null \
        && log info "moved helper $p into $scope"
    done
}

corral() {
  local dir p mb pids cwd
  dir="$(cgroup_dir)"; [ -r "$dir/cgroup.procs" ] || return 0
  stragglers "$dir"
  for p in $(dev_servers "$dir"); do
    # Already moved this round, as another server's child.
    grep -qx "$p" "$dir/cgroup.procs" 2>/dev/null || continue
    mb="$(rss_mb "$p")"
    [ "$mb" -le "$MOVE_MAX_MB" ] || continue
    mapfile -t pids < <(with_children "$p")
    cwd="$(readlink "/proc/$p/cwd" 2>/dev/null)"
    if [ -n "$DRY" ]; then log info "would move ${pids[*]} (${mb}MB, $cwd)"; continue; fi
    if busctl --user --quiet call org.freedesktop.systemd1 /org/freedesktop/systemd1 \
        org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \
        "devserver-$p-$(date +%s).scope" fail 4 \
        PIDs au "${#pids[@]}" "${pids[@]}" \
        Slice s "$SLICE" \
        Description s "dev server in $cwd" \
        CollectMode s inactive-or-failed \
        0 2>/dev/null; then
      log info "moved dev server $p (${mb}MB, $cwd) into $SLICE"
    fi   # else a child exited meanwhile: the next round retries
  done
}

notify() {
  [ -n "$DRY" ] || notify-send -u critical "termhub: terminals out of memory" "$1" 2>/dev/null || true
}

relieve() {
  local dir high cur full p mb big="" big_mb=0 top="" top_mb=0
  dir="$(cgroup_dir)"; [ -r "$dir/memory.high" ] || return 0
  high="$(cat "$dir/memory.high")"; [ "$high" != max ] || return 0
  cur="$(cat "$dir/memory.current")"
  full="$(sed -n 's/^full .*avg60=\([0-9]*\).*/\1/p' "$dir/memory.pressure")"
  [ "$cur" -ge $(( high / 100 * 97 )) ] && [ "${full:-0}" -ge "$PRESSURE_MIN" ] || return 0

  for p in $(dev_servers "$dir"); do
    mb="$(rss_mb "$p")"; [ "$mb" -gt "$big_mb" ] && { big="$p"; big_mb="$mb"; }
  done
  # Under 1G it is not the cause, and stopping it would cost work and fix nothing.
  if [ "$big_mb" -lt 1024 ]; then
    while read -r p; do
      mb="$(rss_mb "$p")"; [ "${mb:-0}" -gt "$top_mb" ] && { top="$p"; top_mb="$mb"; }
    done <"$dir/cgroup.procs"
    p="$(tr '\0' ' ' <"/proc/$top/cmdline" 2>/dev/null | cut -c1-120)"
    log error "terminals are throttled (stalled ${full}% of the last minute) and no dev server is to blame. Biggest: pid $top, ${top_mb}MB, $p. Left alone."
    notify "Everything in termhub is slowed down. Biggest: pid $top, ${top_mb} MB: $p"
    return 0
  fi

  local cwd; cwd="$(readlink "/proc/$big/cwd" 2>/dev/null)"
  log warn "terminals are throttled (stalled ${full}% of the last minute); stopping dev server $big (${big_mb}MB, $cwd)"
  [ -n "$DRY" ] && return 0
  kill -TERM "$big" 2>/dev/null
  for _ in 1 2 3 4 5; do sleep 1; [ -d "/proc/$big" ] || break; done
  # A throttled process rarely gets to run its SIGTERM handler. Re-identify first: the pid
  # may have been reused.
  if is_dev_server "$big"; then kill -KILL "$big" 2>/dev/null; fi
  notify "Stopped a dev server using ${big_mb} MB in $cwd so the terminals can run again."
}

if [ -f "$WD_DIR/DISABLED" ] || [ "${TERMHUB_WATCHDOG_DISABLED:-}" = 1 ]; then
  [ "${1:-}" = loop ] || exit 0
fi

case "${1:-}" in
  corral)  corral ;;
  relieve) relieve ;;
  # A fresh process each round, so a git pull is live without a restart.
  loop)    while :; do bash "${BASH_SOURCE[0]}" corral; sleep 3; done ;;
  *) echo "usage: terminal-memory.sh corral|relieve|loop" >&2; exit 2 ;;
esac
