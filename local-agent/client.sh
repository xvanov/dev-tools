#!/usr/bin/env bash
# The local coding agent, used from another machine: OpenCode here, the model on the machine that runs it.
#
#   client.sh setup <url>     save the address and the key (read from the terminal or stdin), test them,
#                             and link this script as `local-agent` in ~/.local/bin
#   local-agent status        is the model up
#   local-agent start|stop    start or stop it there, through that machine's termhub
#   local-agent code [--think none|low|high] [dir]   OpenCode in a folder (more arguments go to OpenCode)
#   local-agent uninstall     remove the link, the address and the key
#
# The other machine must share the model first: local-agent share on (README.md, From another machine).
set -euo pipefail

D="${LOCAL_AGENT_DATA:-$HOME/.local/share/local-agent}"
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
LINK="$HOME/.local/bin/local-agent"
die() { echo "local-agent: $*" >&2; exit 1; }
need() { [[ -s $D/url && -s $D/api-key ]] || die "not set up: bash $HERE/client.sh setup <url>"; URL="$(cat "$D/url")"; }
# The key goes to curl through its config on stdin, never on a command line other users can list.
get() { printf 'header = "Authorization: Bearer %s"\n' "$(cat "$D/api-key")" | curl -fsS -m 10 -K - "$URL$1"; }
up() { curl -fsS -m 5 -o /dev/null "$URL/health" 2>/dev/null; }

# start/stop run on the model's machine, through the termhub it publishes on the same name.
remote() {
  local host="${URL#*://}"; host="${host%%[:/]*}"
  curl -fsS -m 300 -H 'Content-Type: application/json' -H 'X-Termhub: 1' "${LOCAL_AGENT_TERMHUB:-https://$host:7000}/api/exec" \
    -d '{"argv":["cmd.exe","/d","/c","%USERPROFILE%\\.local\\bin\\local-agent.cmd '"$1"'"],"timeoutMs":290000}' |
    python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("stdout") or "")+(d.get("stderr") or ""), end=""); sys.exit(0 if d.get("code")==0 else 1)'
}

opencode_bin() {
  if [[ -n ${OPENCODE_BIN:-} ]]; then echo "$OPENCODE_BIN"
  elif [[ -x $HOME/.opencode/bin/opencode ]]; then echo "$HOME/.opencode/bin/opencode"
  else command -v opencode || die 'OpenCode is not installed here (https://opencode.ai)'; fi
}

code() {
  need
  local think=low dir=$PWD; local -a rest=()
  while (($#)); do
    case $1 in
      --think) think="${2:-}"; shift; (($#)) && shift ;;
      --think=*) think="${1#*=}"; shift ;;
      *) rest+=("$1"); shift ;;
    esac
  done
  [[ $think =~ ^(none|low|high)$ ]] || die '--think takes one of: none, low, high'
  if ((${#rest[@]})) && [[ -d ${rest[0]} ]]; then dir="$(cd "${rest[0]}" && pwd)"; rest=("${rest[@]:1}"); fi
  up || { echo "The model is off; starting it on its machine..."; remote start || die "could not start it. On that machine: local-agent start"; }

  local bin major conf; bin="$(opencode_bin)"
  major="$("$bin" --version 2>/dev/null | grep -oE '[0-9]+' | head -1)"
  python3 - "$HERE" "$D" "$URL" "$think" <<'PY'
import json, os, pathlib, sys
here, data, url, think = sys.argv[1:]
c = json.loads(pathlib.Path(here, 'config.json').read_text())
t = pathlib.Path(here, 'opencode.json').read_text()
for k, v in {'__URL__': url, '__ALIAS__': c['alias'], '__KEYFILE__': f'{data}/api-key', '__THINK__': think,
             '"__CONTEXT__"': str(c['context']), '"__OUTPUT__"': str(c['maxOutput'])}.items():
    t = t.replace(k, v)
json.loads(t)
d = pathlib.Path(data, f'opencode-{think}'); d.mkdir(parents=True, exist_ok=True)
(d / 'opencode.json').write_text(t)
# OpenCode remembers the level last picked with Ctrl+T, and that beats the config: write this one there too.
m = pathlib.Path(os.environ.get('XDG_STATE_HOME') or pathlib.Path.home() / '.local/state', 'opencode', 'model.json')
try:
    s = json.loads(m.read_text()) if m.exists() else {'recent': [], 'favorite': []}
    s.setdefault('variant', {})['local/' + c['alias']] = think
    m.parent.mkdir(parents=True, exist_ok=True)
    m.write_text(json.dumps(s, separators=(',', ':')))
except (OSError, ValueError, AttributeError, TypeError) as e:
    print(f'could not set the remembered thinking level ({m}): {e}', file=sys.stderr)
PY
  conf="$D/opencode-$think"
  export OPENCODE_CONFIG="$conf/opencode.json"
  local n; for n in CLAUDE_CODE_SKILLS MODELS_FETCH AUTOUPDATE LSP_DOWNLOAD DEFAULT_PLUGINS; do export "OPENCODE_DISABLE_$n=1"; done
  # OpenCode 2 shares one background server that has its own config, so this asks for a private one, and its
  # window has no --port of its own (termhub adds those two flags for OpenCode 1).
  if ((${major:-1} >= 2)); then
    local -a v2=(--standalone); local i
    for ((i = 0; i < ${#rest[@]}; i++)); do
      case ${rest[i]} in --port|--hostname) i=$((i + 1)) ;; --port=*|--hostname=*) ;; *) v2+=("${rest[i]}") ;; esac
    done
    rest=("${v2[@]}")
  fi
  cd "$dir"
  exec "$bin" "${rest[@]}"
}

case "${1:-help}" in
  setup)
    [[ ${2:-} =~ ^https?://[A-Za-z0-9.:-]+/?$ ]] || die 'usage: client.sh setup https://<machine>.<tailnet>.ts.net:8443'
    URL="${2%/}"; umask 077; mkdir -p "$D" "$(dirname "$LINK")"
    if [[ -t 0 ]]; then read -rsp 'Key (the api-key file on the model machine): ' key; echo; else read -r key; fi
    [[ $key =~ ^[A-Za-z0-9]{20,}$ ]] || die 'that does not look like the key'
    printf '%s' "$URL" > "$D/url"; printf '%s' "$key" > "$D/api-key"; chmod 600 "$D/url" "$D/api-key"
    if [[ -e $LINK && ! -L $LINK ]]; then die "$LINK exists and is not ours"; fi
    chmod +x "$HERE/client.sh" # lost when copied from Windows
    ln -sfn "$HERE/client.sh" "$LINK"
    if get /v1/models >/dev/null; then echo "Ready: local-agent code"; else echo "Saved. The model did not answer at $URL (is it on and shared there?)"; fi ;;
  status) need; if up; then echo "up at $URL"; else echo "off or unreachable: $URL"; exit 1; fi ;;
  start|stop) need; remote "$1" ;;
  code) shift; code "$@" ;;
  uninstall)
    [[ -L $LINK ]] && rm -f "$LINK"
    rm -f "$D/url" "$D/api-key" "$D"/opencode-{none,low,high}/opencode.json; echo 'Removed.' ;;
  *) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
esac
