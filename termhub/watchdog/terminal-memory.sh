#!/usr/bin/env bash
# Keep one runaway process from freezing every terminal (Linux).
#
#   watchdog/terminal-memory.sh corral    # give each session, and each dev server, its own limit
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
# Each session therefore gets its own scope in terminals.slice, with a hard limit and no
# MemoryHigh: a session that runs out loses its biggest process (a tsc, a test run), not the
# agent, and no other session notices.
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
TERMS="terminals.slice"
SESSION_MAX_PCT=22      # of RAM, per session (7G of 32G); terminals.slice caps them together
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

slice_dir() {
  local g; g="$(systemctl --user show "$1" -p ControlGroup --value 2>/dev/null)"
  [ -n "$g" ] && [ -d "/sys/fs/cgroup$g" ] && echo "/sys/fs/cgroup$g"
}

start_scope() {   # name slice description oom-policy max-bytes pids...
  local name="$1" slice="$2" desc="$3" policy="$4" max="$5"; shift 5
  busctl --user --quiet call org.freedesktop.systemd1 /org/freedesktop/systemd1 \
    org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' "$name" fail 7 \
    PIDs au "$#" "$@" Slice s "$slice" Description s "$desc" OOMPolicy s "$policy" \
    MemoryMax t "$max" MemorySwapMax t 1073741824 CollectMode s inactive-or-failed 0 2>/dev/null
}

# A process forked while its parent was being moved stays behind. Send it after its parent:
# out of ptyd's own group into either slice, and out of a session into its dev server's scope.
stragglers() {
  local dir="$1" terms="$2" devs="$3" from p parent cg
  [ -n "$terms$devs" ] || return 0
  # shellcheck disable=SC2086
  awk -v ptyd="$(systemctl --user show "$UNIT" -p MainPID --value)" '
      FNR==1 {f=FILENAME; kind = f ~ /devservers\.slice/ ? "dev" : f ~ /terminals\.slice/ ? "term" : "ptyd"}
      {if ($1 != ptyd) print kind, $1}' \
      "$dir/cgroup.procs" ${terms:+"$terms"/*/cgroup.procs} ${devs:+"$devs"/*/cgroup.procs} 2>/dev/null \
  | awk '{kind[$2]=$1}
      END {for (p in kind) if (kind[p] != "dev") {
        f="/proc/" p "/stat"; if ((getline line < f) <= 0) continue; close(f)
        sub(/^.*\) /, "", line); split(line, a, " "); pk=kind[a[2]]
        if (pk == "dev" || (pk == "term" && kind[p] == "ptyd")) print p, a[2]}}' \
  | while read -r p parent; do
      cg="$(sed -n 's|^0::||p' "/proc/$parent/cgroup" 2>/dev/null)"
      case "$cg" in */devserver-*.scope|*/term-*.scope) ;; *) continue ;; esac
      from="$(rss_mb "$p")"
      if [[ $cg == */devserver-* ]] && [ "$from" -gt "$MOVE_MAX_MB" ]; then continue; fi
      if [ -n "$DRY" ]; then log info "would move helper $p into ${cg##*/}"; continue; fi
      # Written directly: systemd's AttachProcessesToUnit refuses a scope without delegation.
      { echo "$p" >"/sys/fs/cgroup$cg/cgroup.procs"; } 2>/dev/null
    done
}

# Every shell ptyd started that is still in ptyd's own group gets its own scope. Its size does
# not matter here: what it already uses stays charged to ptyd, everything new counts for itself.
isolate_sessions() {
  local dir="$1" main p pids max
  main="$(systemctl --user show "$UNIT" -p MainPID --value 2>/dev/null)"
  [ "${main:-0}" -gt 0 ] || return 0
  max=$(( $(awk '/^MemTotal/{print $2}' /proc/meminfo) * 1024 / 100 * SESSION_MAX_PCT ))
  for p in $(cat "/proc/$main"/task/*/children 2>/dev/null); do
    grep -qx "$p" "$dir/cgroup.procs" 2>/dev/null || continue
    # Only what is still in ptyd's group: its dev server may already have a scope of its own.
    mapfile -t pids < <(with_children "$p" | grep -xFf "$dir/cgroup.procs")
    [ "${#pids[@]}" -gt 0 ] || continue
    if [ -n "$DRY" ]; then log info "would isolate session $p (${#pids[@]} processes)"; continue; fi
    start_scope "term-$p-$(date +%s).scope" "$TERMS" "termhub session (shell $p)" continue "$max" "${pids[@]}"
  done
}

corral() {
  local dir terms devs from p mb pids cwd moved=""
  dir="$(cgroup_dir)"; [ -r "$dir/cgroup.procs" ] || return 0
  # Dev servers first, so that they do not count for their session.
  terms="$(slice_dir "$TERMS")"; devs="$(slice_dir "$SLICE")"
  for from in "$dir" ${terms:+"$terms"/*.scope}; do
    [ -r "$from/cgroup.procs" ] || continue
    for p in $(dev_servers "$from"); do
      # Already moved this round, as another server's child.
      grep -qx "$p" "$from/cgroup.procs" 2>/dev/null || continue
      mb="$(rss_mb "$p")"
      [ "$mb" -le "$MOVE_MAX_MB" ] || continue
      mapfile -t pids < <(with_children "$p")
      cwd="$(readlink "/proc/$p/cwd" 2>/dev/null)"
      if [ -n "$DRY" ]; then log info "would move ${pids[*]} (${mb}MB, $cwd)"; continue; fi
      # If a child exited meanwhile this fails, and the next round retries.
      start_scope "devserver-$p-$(date +%s).scope" "$SLICE" "dev server in $cwd" stop 18446744073709551615 "${pids[@]}" \
        && { moved=1; log info "moved dev server $p (${mb}MB, $cwd) into $SLICE"; }
    done
  done
  [ -n "${TERMHUB_TM_CGROUP:-}" ] && return 0   # test directory: no real sessions in it
  # systemd moves processes a moment after answering; isolating now would take the server
  # back into its session. The next round does it.
  [ -z "$moved" ] || return 0
  isolate_sessions "$dir"
  stragglers "$dir" "$(slice_dir "$TERMS")" "$(slice_dir "$SLICE")"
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
