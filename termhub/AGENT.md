# termhub — install & troubleshooting (detailed)

Companion to [README.md](./README.md). termhub runs **two processes per machine**: a persistent
**`sessiond`** that owns that machine's terminals (PTYs), and a swappable **`front`** that serves
the web UI and proxies to `sessiond`. This split is what lets updates swap the front without
killing terminals. There is no cross-machine hub — you reach each machine directly at its own URL.

Repo-wide working agreement (commit-and-push every unit of work, commit style): [../CLAUDE.md](../CLAUDE.md).
It matters more here than elsewhere: both updaters deploy by `git pull --ff-only`. They **set
uncommitted work aside** (`git stash`, tracked and untracked) around the pull and put it back on the
new HEAD afterwards, so an edit in progress never blocks the update button. Committing still matters
for the work itself — the stash is a safety net for the updater, not a place to keep work.

## Mental model

```
                         Tailscale Serve  (https://<host>:7000, tailnet IP only)
                                    │
                                    ▼
browser tab ──http+ws──►  front  (UI + proxy, 127.0.0.1:7000)   ◄── http://127.0.0.1:7000
                              │   proxies /api/*, /ws/term/* and /ws/voice to ↓
                              │   (and /pa/* to the PA dashboard, 127.0.0.1:7300 — see *The PA proxy*)
                              ▼
                          sessiond  (127.0.0.1:7010)  ──► ptyd PTYs (127.0.0.1:7020)
```

- Run termhub on every machine you want terminals on.
- Open one browser tab per machine (bookmark each Tailscale URL on your phone). **The tab is
  named after the machine, not after the app** — `setPageTitle()` in `web/app.js` sets
  `document.title` from `/api/sessions`'s `machine` (and the `apple-mobile-web-app-title` meta
  with it, so two machines added to an iOS home screen don't both land as "termhub"). With one
  tab per machine, the app name is the one part that can't tell them apart. `index.html` still
  ships `termhub` as the static title for the moment before the first poll answers.
- A session = one PTY living in **`sessiond`**, with a server-side copy of its screen (a headless
  xterm, `lib/screenMirror.ts`). Browser (re)connections attach to it via the `front` proxy and get
  that screen serialized at the PTY's current size, then live output. See *One PTY, several
  screens* below for why it isn't a raw byte replay, and who decides the size.
- **One port means one thing.** Serve binds only the *tailnet* IP, so the front can hold
  `127.0.0.1:7000` at the same time — `https://<host>:7000/` and `http://127.0.0.1:7000/` are then
  the same server. That's *single-port* mode, the default. See *Port modes* below for the
  blue/green alternative and what it buys.
- **Updates** (`windows/update.ps1`): swap the `front` for the newly pulled one and verify it before
  keeping it. `sessiond` is never touched, so terminals survive. See *Two-tier layout & safe
  updates* below. `test/frontSwap.test.js` proves it (plan Z5): a session prints ticks while its
  front is killed and another started; the reconnect through the new front replays every tick and
  sessiond's pid is unchanged. `test/spareTermhub.js` starts that throwaway two-tier termhub (the
  PA's deploy test uses it too). On Linux the front and sessiond are one process, so an update
  restarts both and drops every view; the shells live in ptyd and survive it.
- For **local dev**, `node server.js` runs both tiers in one process on `:7000`. It **refuses to
  start** when a real deployment is already up, because it would shadow it — see *One process per
  port* below.

## Ports & binding

- Listens on `TERMHUB_PORT` (default 7000), bound to `TERMHUB_BIND` if set, else auto:
  `tailscale ip -4` → any `100.64.0.0/10` interface → `127.0.0.1`. The loopback fallback
  means it never silently exposes itself on a public interface.
- The Windows scripts always pass `TERMHUB_BIND=127.0.0.1` and publish via Serve; the front's own
  port comes from `TERMHUB_FRONT_PORT`, which is the publish port in single-port mode (see
  *Port modes*). `start-http.ps1` is the exception — it binds the tailnet IP directly, no Serve.
- Local dev without Tailscale: `TERMHUB_BIND=127.0.0.1 node server.js`, then open
  `http://127.0.0.1:7000`.
- **The front's runtime** is `TERMHUB_FRONT=node|jarvisd` (environment, else `termhub/.env` or
  the repo's `.env`; `lib/launch.ts`, `node lib/launch.js` prints the plan). `jarvisd` runs the
  same front as `bun ../jarvisd/src/main.ts front` on the Bun `jarvisd/package.json` pins, from
  `jarvisd/.bun/<pin>/` (`node lib/launch.js ensure-bun`; the update scripts run it). Windows
  starts it in place of `node front.js` (`Start-TermhubFront` in `windows/common.ps1`; the pid
  checks accept a bun.exe running `main.ts front`); on Linux `server.js` runs it as a respawned
  child. Without its Bun, or after five exits in a minute on Linux, the Node front serves.

## Manual run / smoke test

Single-process dev (both tiers in one process on :7000):

```bash
npm install
node server.js
# browser → http://<tailscale-ip>:7000
```

On a machine that already runs the real two-tier deployment this exits 3 rather than shadowing it.
Give the dev instance its own ports instead:

```bash
TERMHUB_PORT=7100 TERMHUB_SESSIOND_PORT=7110 node server.js
```

Or the two tiers separately (the production layout):

```bash
node sessiond.js            # 127.0.0.1:7010 — owns the PTYs
TERMHUB_FRONT_PORT=7001 node front.js   # 127.0.0.1:7001 — proxies to sessiond
```

API quick checks (against the front, which proxies to sessiond):

```bash
curl -s http://<host>:7000/api/health | jq   # front up + sessiond reachable
curl -s http://<host>:7000/api/info | jq
curl -s http://<host>:7000/api/sessions | jq
curl -s -X POST http://<host>:7000/api/sessions -H 'X-Termhub: 1' \
  -H 'content-type: application/json' -d '{"cwd":"'"$HOME"'"}' | jq
```

Every request that changes something (any method but GET/HEAD/OPTIONS under `/api/*`) needs
`X-Termhub: 1`, and may not use a form-style `Content-Type` — see *Security notes*. A bare
`curl -X POST` answers `403 missing X-Termhub: 1 header`; `curl -d` without `-H
'content-type: application/json'` answers 415.

HTTP API (served by `sessiond`, proxied by `front`): `GET /api/info`, `GET /api/resources` (RAM/swap/disk/GPU for the sidebar strip, `lib/resources.ts`), `GET /api/sessions/:id/core-four` (`?variant=<hash>` for one captured prompt + tools in full; answers from the saved capture after the session closed; a view carries `memory` (memory files and skills, `lib/coreFour/memory.ts`), a live view carries `harness`, `controls` (each Change field `live`, `restart` or `unsupported`) and `change`, the Change in force), `POST /api/sessions/:id/core-four/control` (one route for both harnesses: a Change `{tier?, model?, effort?, agent?, systemPrompt?, appendPrompt?, maxTokens?, tools?: {name: bool}, permissionMode?, clear?}` (`null` takes a field back to the harness's default; `variant` is read as `effort`) plus `compact?` (`true`, or a focus text for claude), `restart?` (claude, as is) and `force?`; opencode applies it live through its plugin's steer, kept in the archive entry (`coreFourChange`) across a sessiond restart and a restore, permissionMode unsupported; claude restarts the CLI with `--model`/`--effort`/`--agent`/`--system-prompt-file`/`--append-system-prompt-file` (+ `--system-prompt-snapshot off`)/`--disallowedTools`/`--permission-mode` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in the env spec, `--resume` the same conversation, answered 201 with the new session and `replaced`; 409 for a Build run without `force`; a new opencode session starts with `JARVIS_STEER` from its env, else the stack's default tier) — `lib/coreFour/` (facade `index.ts`, harnesses in `harness/`), see README "Core four"; sessiond also serves `/cf/<id>/<upstream>/*`, the pass-through proxy (`lib/coreFour/proxy.ts`; a claude session's `ANTHROPIC_BASE_URL` is `/cf/<id>/anthropic`, and `/cf/<id>/v1/…` with no upstream goes to Anthropic too; an opencode session's OpenRouter provider has `baseURL` `/cf/<id>/openrouter/api/v1`, forwarded to `https://openrouter.ai/api/v1/…`, read with `wire/openai.ts`; headers, Authorization included, are forwarded and never recorded), `POST /cf/<id>/mcp`, the `core_four` tool as a tiny MCP server for a live claude or opencode session (`lib/coreFour/mcp.ts`; JSON-RPC over Streamable HTTP POST with plain JSON answers, protocol versions 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05, the client's echoed; a request with an Origin header is refused; Claude Code gets it by one `--mcp-config "<data>/core-four/<id>.jarvis-mcp.json"` added at spawn and kept exactly once across a restart, as `mcp__jarvis__core_four`; opencode by `mcp.jarvis` in its config, as `jarvis_core_four`), plus `POST /cf/<id>/_record` and `GET /cf/<id>/_steer` for the opencode plugin (it records only calls to providers not in `JARVIS_PROXIED`) (not under `/api/`, so not proxied by the front); `GET /api/sessions/:id/core-four/dump[?part=context|model|system-prompt|tools][&full=1][&reveal=0]` (the four as markdown, `lib/coreFour/render.ts` + `files.ts`) and `GET /api/core-four/dump?harness=claude|opencode&agent_session=<uuid or ses_…>&capture=<session id>&cwd=<dir>[&full=1][&tier=]` (the same for a closed session: Claude's transcript found under `~/.claude/projects/*/<uuid>.jsonl`, opencode's via `opencode export`; `opencode=<ses_…>` is still read as harness=opencode&agent_session=) and `GET /api/model-stack[?session=<opencode id>]` (the tiers with price/context from opencode's registry and `equivalents`, a Claude alias → an opencode provider/model; with a session also every model and agent it offers) — `lib/coreFour/stack.ts`, `GET /api/sessions`
(returns `{sessions, restorable}` — live PTYs plus archived sessions from a previous run),
`POST /api/sessions` (`{cwd?, command?, title?, cols, rows, links?}` — `links` is what the session belongs to, `{card?, run?, job?, step?, story?, external?, pr?}`, ids only, unknown or malformed entries dropped (`lib/sessionLinks.ts`); returned on every session in `GET /api/sessions` and rendered as Plan/Build links under its name in Run), `POST /api/sessions/:id/restore`
(re-open an archived session), `DELETE /api/sessions/:id` (kill a live session and/or forget an
archived one), `PATCH /api/sessions/:id` (`{title?, paused?, links?}` — `links` adds keys, `null` removes one; `paused` opts a session out of
idle tracking without touching its PTY; see *Agent time & idle tracking* below),
`POST /api/sessions/:id/input` (`{data, submit?}` → `{ok, bytes}`; types into a live session
without holding a socket open — `submit:false` fills the prompt without pressing return, so text
written by a model can be staged for a human to read and send), `GET /api/recents`, `GET /api/dirs?path=`,
`GET /api/ping` (sessiond liveness **and identity**: `{ok, sessions, entry, pid, port, machine,
commit, startedAt}` — see *One process per port*). Attachments take a **raw binary body** with the filename in
an URI-encoded `X-File-Name` header: `POST /api/sessions/:id/clipboard-image` →
`{ok, kind:'clipboard'|'file', path?, name?}` (see *Attachments* below) and
`POST /api/sessions/:id/upload-file` → `{ok, kind:'file', path, name}`. Both answer `413` with a
readable `{error}`: from `Content-Length` before reading anything when the client sends one, and
otherwise — a chunked body has no length to check — from a streaming guard that stops buffering at
the cap. Neither destroys the request before replying; doing that used to take the response down
with it and surface through the front's proxy as a misleading
`502 sessiond unreachable: write ECONNRESET`.
`GET /api/info` reports `clipboardImage` (can this host stage a clipboard image?) and
`limits: {imageBytes, fileBytes}` so the UI can refuse an over-cap file before uploading it.
`imageBytes` is the cap that actually applies **on this host**, not a constant — see below.
`POST /api/clipboard-probe` → `{platform, target, staged, verified, error}` stages a 1x1 PNG
and reads it back, which is how you answer *"will a pasted image reach the agent on that
box?"* without sitting at it. It replaces whatever is on that machine's clipboard, hence POST.
`staged` and `verified` fail independently and the difference is the whole diagnosis (see
*Attachments*).
The `front` answers `GET /api/health` itself (front up +
sessiond reachable) for the updater's probe, `GET /api/update/check` (`?force=1` to skip the
60s cache), and `GET /api/secure-url` → `{secureUrl}`, the HTTPS address Tailscale Serve publishes
this front on (`null` when it publishes none — see *Secure context* below) — all three are handled
by the front and never proxied. So is `POST /api/client-log` / `GET /api/client-log[?n=]` (see
*Client log* under the voice layer). So is `GET`/`POST /api/transcribe` (a WAV in, whisper's text
out — see *Recorded speech*). So is `POST /api/exec` — run one argv, no shell, get `{code, stdout, stderr}` (see *Running a command*). `/api/health` returns
`{ok, front, self:{entry,pid,port,commit,sessiondPort}, sessiond}`, with `self` present on the 503
path too; the updater checks `self.pid`/`self.commit` to confirm green is the process it started
running the commit it just pulled. Terminal stream: WebSocket `/ws/term/:id` with JSON
`{type:'input'|'resize'}` up and `{type:'replay'|'output'|'size'|'exit'}` down. `replay` carries
`{data, cols, rows, you, owner, screen}`; `size` is `{cols, rows, owner}`. A `resize` is a claim on
the PTY's size by that socket — see *One PTY, several screens*. `output` frames are **coalesced per
client** (`lib/outputCoalescer.ts`): one frame carries the bytes of a ~12 ms window (first chunk after
a quiet spell goes out at once; flushed early at 64 KB), and `size`/`exit` flush a client's pending
output before they are sent, so order is exactly the PTY's. A browser must not assume one frame per
PTY read. Terminal sockets are **not** permanent: the UI closes a hidden terminal's socket and
reconnects it on show — see *Hidden terminals stop streaming*.

## Two-tier layout & safe updates

`sessiond` (the PTY supervisor) and `front` (the UI + proxy) coordinate through a few files in
the data dir (`%LOCALAPPDATA%\termhub` on Windows, `~/.local/termhub` on Linux):

- `state.json` — `{ sessiondPort, activeFrontPort, publishPort }`: which loopback port Tailscale
  Serve currently targets. Written by `start.ps1` / `update.ps1`, read by both.
- `sessiond.pid`, `front-<port>.pid` — two-line (`PID`\n`PORT`) files each process writes **after
  winning its port bind** and removes on a clean exit; the scripts read them to find/stop the right
  process. They are *bookkeeping*, never authority — see "One process per port" below.
- `sessions.json` — the session archive (`lib/archive.ts`). Mirrors each session's metadata
  (cwd, command, `kind`, and — for shell sessions — the command lines typed in it) so it
  survives a reboot. Written by `sessiond` on create / rename / exit / input, from memory and off
the event loop (coalesced, ~100 ms; flushed on an orderly exit): synchronous writes here took
0.25-1.3 s each on Windows and made every request wait, a session create included
(`test/archiveWrite.test.js`). **Mode 0600**
  (POSIX): typed command lines hold pasted tokens. Each write goes to a 0600 temp file renamed over
  it, and a file left wider by an older termhub is chmod'ed on first touch (`test/archive.test.js`).
- `logs\<tier>.out.log` / `.err.log` — each tier's stdout and stderr, one `.prev.log`
  generation kept (`Get-TermhubLogDir`, `Start-TermhubNode`). Rotated on launch rather than
  appended, because the file a relaunch is about to truncate holds the last words of the
  process that just died. **This did not exist until 2026-07-31**, and its absence is why the
  outage that produced the watchdog has no root cause on record: both tiers were launched
  `-WindowStyle Hidden` with no redirection, node exits *normally* on an uncaught exception
  so there is no WER dump, and nothing reaches the event log. The front's death was
  unknowable, not merely unknown. **A live tier's log reports 0 bytes** — NTFS doesn't
  flush the size into the directory entry while the writer holds the file open — so
  measure these with `Get-Content`, never `Get-ChildItem`/`.Length`. Only the closed
  `.prev.log` has an honest size.

### One process per port (and why a pid file is never the proof)

The port bind is the only authority on "is this tier already running". A pid file goes stale, and
pids get reused, so `lib/state.ts` treats it as a record to be kept honest rather than a lock:

- **Claim after listen.** `startSessiond`/`startFront` write the pid file inside the `listen`
  callback, and only when passed `claimPid: true`. A process that loses the bind never records
  itself.
- **Only the named process may delete it** (`removeOwnPidFile`, and `Remove-OwnedPidFile` on the
  PowerShell side). Both halves matter, because the scripts kill by *port* and the pid file for a
  tier is not guaranteed to describe whoever holds that port.
- **`EADDRINUSE` is a clean, loud refusal** (exit 3), not a stack trace. `sessiond.js` pre-flights
  the port first purely to name who's there.
- **`server.js` refuses to start** when a two-tier sessiond or front is already live. It's the dev
  single-process entrypoint and it binds the publish port *and* a sessiond, so left running it
  becomes the machine's de-facto supervisor.

This is all one bug's worth of scar tissue. The old order was claim-then-bind, and a duplicate
sessiond launch (a leftover `node server.js` already owned 7010) went: write the pid file → fail
the bind → exit → **delete the file it had just overwritten**. The healthy supervisor was left with
no pid file, so the next update read "no sessiond running", launched another duplicate, and the
cycle repeated. Meanwhile `Wait-SessiondUp` was satisfied by *anything* answering `/api/ping`, so
the update declared sessiond healthy and deployed a fresh front on top of a supervisor running
days-old code — a fully updated UI over stale `sessiond` behaviour, which is the hardest possible
symptom to read. Covered by `test/state.test.js`.

So `/api/ping` and `/api/health` now carry **identity**, not just liveness: `entry`
(`sessiond` | `server` | `front`), `pid`, `port`, `commit` (the commit the *process* runs, from
`lib/build.ts`), and `startedAt`. `Confirm-Sessiond` uses it to tell a real supervisor from the
monolith, and to verify the pid answering is the pid it just spawned; `update.ps1` uses it to
confirm green is the process it started, running the commit it just pulled.

### Port modes

`state.json` encodes the mode implicitly: **`activeFrontPort == publishPort` is single-port**,
anything else is blue/green. `start.ps1 -SinglePort` / `-BlueGreen` switches (and stops the other
mode's fronts, which would otherwise keep serving stale code on a port nothing points at).

**Equal ports are ambiguous, though**, and anything that re-binds a front has to know it:
`start-http.ps1` *also* writes `activeFrontPort == publishPort`, because it binds the front to the
tailnet IP itself and turns Serve **off** for that port. Single-port and plain-HTTP are therefore
recorded identically, and only Serve's own config tells them apart — `Test-ServePublished` in
`common.ps1` (`tailscale serve status --json`), which answers `$null` rather than `$false` when it
can't consult Serve at all, because guessing "not published" is the dangerous direction. It also
answers `$null` when the node is not `Running` (logged out, an expired key), since Serve then
reports an empty config. And Serve's config is *lost* on logout, so after a re-login it reads "not
published" on a single-port machine: `restart-front.ps1` therefore treats a front already
listening on `127.0.0.1:<publishPort>` as single-port whatever Serve says, and re-asserts Serve.
Without that, a restart after a re-login stopped the front, failed to bind the tailnet IP and left
no front running (2026-11-13).
The watchdog's `Resolve-TermhubTopology` has no such override, so the same lost config, with
`tailscaled` still listening on `<tailnet-ip>:<publishPort>` ("No serve config", connections reset),
classifies as `serve-holds-http-port` in `http` mode on a healthy single-port machine (2026-11-16,
cause of the loss unknown, node `Running`). The repair is only `tailscale serve --bg
--https=<publishPort> http://127.0.0.1:<publishPort>`; `watchdog/remedies/serve-holds-http-port.ps1`
does that whenever a front answers on loopback, and never turns Serve off on such a machine.
If the node has meanwhile **re-registered as a new node** (2026-11-26, LAP-US101: tailnet IPs
changed `100.126.164.21` → `100.103.204.112`, cause unknown), tailscaled's stale sockets sit on the
*old* address, the new one is empty, and the same loss classifies as `front-bound-wrong-address`.
Serve cannot be re-asserted there: on a new node `tailscale serve --bg` prints "Serve is not enabled
on your tailnet. To enable, visit: …" and **blocks** until someone clicks the link, so anything
unattended must run it under a timeout. `watchdog/remedies/front-bound-wrong-address.ps1` tries it
for 15s, then falls back to `start-http.ps1`, which leaves the box plain-HTTP until a human enables
Serve for the node and re-runs `start.ps1`.
`restart-front.ps1` used to read equal ports as plain-HTTP and so, on the *default* layout, tried to
bind `<tailnet-ip>:7000` — a port `tailscaled` already holds for Serve. It failed the health check
and left no front at all; since `restart-sessiond.ps1` calls it, a deliberate sessiond restart took
the UI down with it, after the terminals had already been ended. Fix: `.\windows\start.ps1`.

`update.ps1` had the mirror-image bug: it read equal ports as single-port *unconditionally*, with no
plain-HTTP branch at all. On a plain-HTTP machine the ⟳ Update button would swap in a new front bound
to `127.0.0.1` (not the tailnet IP) and then force-enable Serve on the publish port — so the front
became reachable only from the box itself while Serve's HTTPS listener took over the tailnet address
the front used to own. A plain `http://` request to that address then hit a TLS endpoint and failed
with "Client sent an HTTP request to an HTTPS server." Both scripts now resolve the same three modes
via `Test-ServePublished`.

| | single-port (default) | blue/green |
|---|---|---|
| front binds | `127.0.0.1:7000` | `127.0.0.1:7001` or `7002` |
| Serve | `:7000 → 127.0.0.1:7000` | `:7000 → 127.0.0.1:700{1,2}` |
| `http://127.0.0.1:7000` | works, same server | **nothing there** |
| update cutover | front swapped in place, ~1–2s of refused connections | atomic Serve re-point, no gap |
| rollback | must *restart* the old version | old front never stopped |

The thing that makes single-port work: **Serve listens on the tailnet IP only**
(`100.x.y.z:7000`, `fd7a:…:7000`), never on loopback. So `:7000 → 127.0.0.1:7000` is two different
sockets, not a loop, and one port number answers everywhere. Verify with
`Get-NetTCPConnection -State Listen -LocalPort 7000` — expect the tailnet addresses owned by
`tailscaled` and `127.0.0.1` owned by `node`.

Either way, a loopback listener on the publish port that **isn't a front** is a squatter.
`Clear-PublishPort` (run first by `start.ps1` and `update.ps1`) decides on identity, not on mode: it
leaves anything reporting `entry: 'front'` alone in both modes, and removes a `node server.js`
monolith in both. Only `node` processes are ever killed.

Identity is settled by **the ports a pid holds, before anything it says about itself**: one process
listening on the publish port *and* the sessiond port is the monolith, whatever it reports. It has
to be, because the monolith passes both of the softer tests — it genuinely runs a front on the
publish port, so `/api/health` answers `entry: 'front'` truthfully, and an earlier update that
believed that answer wrote a `front-<port>.pid` vouching for it. Reading either one first left the
monolith standing while `Confirm-Sessiond` identified the *same pid* as a supervisor-shadowing
squatter and stopped it — one script, two verdicts, on one process.

That kill is also the one that must never happen blind. `update.ps1` is *designed* to run from a
termhub terminal, so its shell is a descendant of sessiond; when sessiond and the publish-port
squatter are the same process, stopping it kills the updater mid-run — nothing pulled, nothing
restarted, no rollback, termhub down until the next logon. So `Clear-PortSquatter` walks the parent
chain (`Get-AncestorPids`, with a `CreationDate` check so a recycled pid isn't mistaken for an
ancestor) and **refuses to stop an ancestor of the running script**, printing the "re-run from a
normal PowerShell window" instruction instead. Compare `restart-sessiond.ps1`, which refuses on
`TERMHUB_SESSION_ID` — a blunter rule that update deliberately can't use, since running from a
termhub terminal is the normal case.

The squatter has a cause worth checking before treating the symptom: on machines installed before
the split, the **`Termhub` scheduled task still runs `node server.js`** and recreates it at every
logon. `install.ps1` registers `start.ps1` correctly — but **only when elevated**, since registering
a scheduled task is an admin operation; run non-elevated it installs the Startup-folder launcher and
leaves the stale task alone, so the squatter survives an install that looked successful.
`Test-TermhubTask` warns on every start/update until someone fixes it from an admin shell (re-run
`install.ps1`, or `Unregister-ScheduledTask -TaskName Termhub -Confirm:$false` and let the Startup
launcher do it). Inspect with `(Get-ScheduledTask Termhub).Actions | Format-List Execute,Arguments`.

### Restarting sessiond on purpose

`windows/restart-sessiond.ps1` is the deliberate counterpart to the safe update. The shells live
in ptyd, so the restart adopts them (same id, output kept) and does not restart ptyd. It still
refuses to run from inside a termhub terminal — `TERMHUB_SESSION_ID` is set in every spawned PTY
(`lib/session.ts`) — because the front restart drops that view. Use it for sessiond-side changes;
`update.ps1` prints a reminder when a pull touched `sessiond.js` or `lib/` while the running
supervisor is still on the old commit. A sessiond that is not yet on ptyd (a process from before
the node-pty retirement) ends its terminals once; they come back as *Restorable*.

### ptyd: the only PTY host (plan 5.1, Exit 5)

The PTYs live in **ptyd**, the Rust terminal host in [`../ptyd`](../ptyd/README.md). sessiond
keeps everything else (screen mirror, voice, idle tracking, uploads, the archive) and drives ptyd
over the same session protocol it serves (`lib/ptydClient.ts`, a `RemotePty`). On start it adopts
the sessions ptyd still has, under the same ids and with the archive's metadata, so a sessiond
restart does not end terminals. `/api/ping` reports `ptyHost: 'ptyd'` (or `'unavailable'` if
`TERMHUB_PTYD` is not 1, which production never leaves that way). `TERMHUB_PTYD_PORT` (7020) and
`TERMHUB_PTYD_BIN` (an installed copy, else `dist/<os>-<arch>/`, else
`../ptyd/target/{release,local,debug}`) say where. With nothing answering, sessiond starts one
detached, logging to `logs/ptyd.out.log`, and exits if it never answers. There is no other host.
Build it with `node scripts/build.js --only ptyd` from the repo root.

Production starts (`node sessiond.js`, `node server.js`) resolve the host in `lib/ptyHost.js`.
Unset and `ptyHost=ptyd` both mean ptyd. `TERMHUB_PTYD=1` (environment, else `termhub/.env` or the
repo's `.env`, `lib/dotenv.ts`) is the same choice and wins over a stored `node-pty`, so a stack
that already set it keeps working. `TERMHUB_PTYD=0` and `ptyHost=node-pty` error; sessiond does
not start. A stored `auto` means ptyd. `node lib/ptyHost.js` shows the decision (and exits 2 on a
refusal); `node lib/ptyHost.js ptyd` is the only write it accepts. `applyToEnv` marks what it
exports (`TERMHUB_PTYD_RESOLVED`), and inside a termhub terminal (`TERMHUB_SESSION_ID`) the
inherited value is skipped, so a script run from one reads the file, not the running sessiond's
choice. ptyd runs as its own long-lived process from an installed copy
(`<dataDir>/bin/ptyd-<hash>`, `node lib/ptyHost.js install`): the `termhub-ptyd` logon task on
Windows (`windows/ptyd.ps1 -Ensure|-Restart|-Remove [-DryRun]`, a `-Run` wrapper under
`conhost --headless`), its own user unit on Linux (`linux/ptyd-unit.sh
--ensure|--restart|--remove [--dry-run]`, `termhub-ptyd.service`). The update scripts keep that
process in place and never restart a running ptyd. The unit sets `OOMPolicy=continue`: every terminal's
processes share its cgroup, and under systemd's default (`stop`) one out-of-memory kill of a
build in any terminal stopped the whole unit and ended every terminal (2026-11-18 and -22). `-Restart` / `--restart` is the only way onto
a new binary, and it ends every terminal in it. The deploy and the rollback (the previous
commit; `TERMHUB_PTYD=0` is not one): [JARVISD.md](../docs/native/JARVISD.md) (*Runbook: jarvisd
front, and ptyd*). Proofs: `test/ptydConformance.test.js` runs one black-box protocol suite
against ptyd and sessiond-on-ptyd (SKIP without a built binary, fail with `PTYD_REQUIRED=1`, as
in CI's ptyd job); `test/ptydBackend.test.js` kills sessiond mid-command and checks the next one
adopts the session without losing output.

### Session persistence (surviving reboots)

PTYs live only in memory (ptyd's), so a machine reboot kills every terminal and the sidebar
comes up empty. `sessiond` mirrors session *metadata* to `sessions.json`; on the next start those
entries (no longer matched by a live PTY) are returned as `restorable` and the sidebar shows a
**Restorable (after restart)** section. The processes themselves can't be resurrected, so
"restore" re-spawns: a `claude` session re-opens as `claude --resume <uuid>
--dangerously-skip-permissions` in its old cwd (the bypass flag only when claude's own arguments
pick no permission mode — a read-only Build run's `--permission-mode` is kept — and placed at the end
of claude's arguments, before any `&&`/`||`/`;`/`|`, so it never reaches the next command), resuming *that exact conversation* — the uuid
termhub pinned with `--session-id` at launch (bare `--resume`, i.e. Claude's cwd-scoped picker, is
only the fallback for a session whose id was never tracked); any other session re-opens as a plain
shell in its old cwd with its recorded command history printed in as a dim, commented block to
re-run by hand.

The restore command is built in `lib/restore.ts`, and its one job is that the command carry
**exactly one** conversation-identity flag. It didn't, for a while, and the bug is worth
remembering because of how it presented: termhub archives the command it actually launched, which
already contains `--session-id <uuid>`, and restore *appended* `--resume <uuid>` to it. Current
Claude CLIs reject that pair outright (`--session-id can only be used with --continue or --resume
if --fork-session is also specified`), so the restored terminal printed one line of usage error and
sat at a bare shell — looking like "restore does nothing", and only on machines whose CLI was new
enough to enforce the rule. `restoreClaudeCommand` now strips every identity flag
(`--session-id`, `--resume`/`-r`, `--continue`/`-c`, `--fork-session`) before adding its own, which
also repairs the already-mangled entries sitting in `sessions.json`. `--fork-session` is
deliberately *not* the fix: forking starts a new conversation id, which detaches the session from
the transcript the model badge and voice layer read. Stripping is confined to the `claude` segment
of the line (up to the first `&&`/`||`/`;`/`|`) so a `-c` belonging to some other command survives.
Covered by `test/restore.test.js`. Killing a live session (✕) or forgetting a restorable one
both `DELETE` it, removing it from the archive (before the kill, so a session mid-kill never
lists as restorable). The client closes optimistically: tab and row go at once, ids in
`state.closing` stay hidden from polls until a list arrives without them, and a failed `DELETE`
puts the row back with an error toast. **This is a `sessiond`-tier change**: restart
`sessiond` once to activate it (which clears the *current* live sessions — but from then on every
session is persisted). Sessions lost to a reboot that happened *before* this was running are gone;
nothing was recorded for them.

Caveat on shell history: it's reassembled from the raw keystroke stream (printable bytes accumulate,
Backspace/Ctrl-C edit, escape sequences are skipped, Enter flushes a line). A command recalled with
the Up-arrow comes back as terminal *output*, not input, so a re-run won't be re-captured — it's a
memory-jogger, not an exact transcript. Only shell-kind sessions record history; Claude/TUI
sessions don't (they restore via `--resume`, and their keystrokes would be noise).

The **⟳ Update** button in the UI is a front-end over this: the front answers
`GET /api/update/check` (it `git fetch`es and reports how far HEAD is behind `@{u}`, plus a
`toolChanged` flag set when a changed file lives under the `termhub/` prefix, and `stale`: each
running part - the front's start commit, the PA's `/healthz` commit - whose files changed between
that commit and HEAD; any stale part makes `available` true), and **Update
now** just opens a normal session whose command is `update.ps1` — so the updater runs inside a
`sessiond`-owned PTY and survives the front swap it triggers, exactly like running it by hand.
The button is **never gated on the check**: every `/api/update/check` answer — including the error
ones (no upstream, failed fetch, not a git tree, a thrown check) — carries `command` and `cwd`, and
the panel enables the button whenever `command` is present (labelled **Re-deploy** when already up
to date). The check is advice; the script decides, and it copes with every one of those cases itself.

`windows/update.ps1`: reclaim the publish port → ensure `sessiond` → `git pull --ff-only` (rollback
ref saved) → `npm install` only if `package*.json` changed → deploy the new `front` → verify →
update the Claude CLI. The deploy step resolves the same three modes as `restart-front.ps1` — via
`Test-ServePublished`, not from `state.json` alone (see *Port modes*):

- **single-port** — stop the front on `<publishPort>`, start the new one on the same port (bound to
  `127.0.0.1`). On failure, `git reset --hard` to the rollback ref and restart the *previous*
  version there, so the machine is left serving something; if even that fails the script says the
  UI is down and names `start.ps1`.
- **plain-HTTP** — the same in-place swap, but bound to the tailnet IP and with Serve never touched.
  Recorded identically to single-port in `state.json`, so this script used to always take the
  single-port branch here: it started the new front on loopback and force-enabled Serve on the
  publish port, which left the front reachable only from the box itself while Serve's HTTPS
  listener took over the tailnet address the front used to own — a plain `http://` request to that
  address then hit a TLS endpoint and failed with "Client sent an HTTP request to an HTTPS server."
  Fixed by giving this branch its own path, mirroring `restart-front.ps1`.
- **blue/green** — start the new front on the alternate of `{7001, 7002}`, then re-point
  `tailscale serve --https=<publishPort>` to it and stop the old one. On failure the new front is
  stopped and the tree reset; the old front never stopped serving.

Verification is the same for both and lives in `Start-VerifiedFront`: `/api/health` reports
`ok`, the proxied `/api/sessions` and static `/` both return 200, **and** `self.pid` matches the
process just spawned while `self.commit` matches the commit just pulled. Health alone would pass a
stale process that happened to own the port. `sessiond` is never restarted, so PTYs (and the terminal
running the updater) survive either path.

The PTY host is ptyd, a separate process, so a routine front update needs **no native rebuild**
and does not touch the terminals. A ptyd binary change is installed beside the running one and
used only on a deliberate `ptyd.ps1 -Restart` / `ptyd-unit.sh --restart`, which ends those
terminals (on Windows with every process started from them: each terminal's tree is in a job
object that dies with ptyd, `ptyd/README.md` *Closing a terminal*; those jobs sit inside one
BelowNormal, 75%-CPU-capped agents job, `PTYD_CPU_CAP_PCT`, *CPU cap* there). A sessiond code change needs `restart-sessiond.ps1` (Windows) or the Linux update's
unit restart; both adopt the terminals ptyd still has.

### The install step throws the lockfile rewrite away

Every `npm install` here is followed by `git checkout -- package-lock.json`, in **all four** scripts
that install deps (`linux/update.sh`'s `discard_lock_churn`, `windows/update.ps1`, and both
installers). This is not cosmetic tidiness — it is what keeps the deploy loop able to run twice.

npm rewrites the lockfile into whatever shape the *local* npm version prefers even when nothing
about the installed tree changed: npm 11.6.2 records `"peer": true` on `@xterm/xterm`, 11.12.1 does
not. Machines on different npm versions therefore dirty that file back and forth forever, and each
side sees a one-line diff that looks worth committing. Committing it is the trap: the commit is a
`package-lock.json` change, so it makes `deps_changed` true on the *other* machine, which runs
`npm install`, which rewrites the file back — and a dirty tree is exactly what the next
`git pull --ff-only` refuses. The update that installed the deps is the one that blocks the update
after it, on a machine you are not looking at.

The lockfile is authoritative and `node_modules` is derived from it, so the rewrite carries no
information worth keeping. Discarding it makes the churn unobservable and the ping-pong impossible,
whatever npm each machine happens to run. If you ever see that diff again, don't commit it.

### A refused `--ff-only` pull heals itself when it safely can

Both updaters treat a refused `git pull --ff-only` as a question rather than a verdict:
`heal_diverged_history` in `linux/update.sh`, and `Repair-DivergedHistory` in `windows/common.ps1`
(in the shared helpers, not in `update.ps1`, so it can be dot-sourced and tested without running an
update). `test/updateHeal.test.js` pins them to the same question.

The failure worth healing is **upstream history rewritten and force-pushed from another machine** —
a rebase, an amend, a corrected author email. Every commit this machine already pulled now has a
patch-identical twin upstream under a different sha, so git reports a divergence and `--ff-only`
refuses, on a checkout that has contributed nothing of its own. That refusal is permanent, and it
is *silent*: a wedged machine also stops being a machine anyone force-pushes from, so nothing
draws attention to it until someone opens a terminal there. It happened here — five commits deep,
rewritten only by author email — and the machine could not have updated itself again.

The question that separates it from the case that must never be healed is
`git log --cherry-pick --right-only <upstream>...HEAD`: local commits whose **patch** appears
nowhere upstream. It compares patch-ids, so it sees straight through the rewritten shas, dates and
author lines that made the two histories look unrelated. Empty means the local lineage is a
duplicate and `git reset --hard <upstream>` loses nothing. Non-empty means real unpushed work, and
the update stops and prints the commits it refused to destroy.

Two other guards, each of which alone stops the reset: a **failed fetch** (an offline machine must be diagnosed as offline, not compared against
a stale upstream ref), and **not actually diverged** — behind-only or ahead-only means the pull
failed for a reason the heal cannot see, and a `git reset --hard` triggered by a flaky connection
is precisely the disaster this must not become. The pre-reset lineage is kept on branch
`termhub-pre-reset`, which is a human's record *and* what keeps the rollback ref a referenced
object for the restart phase that may still need it.

`bash linux/update.sh --heal` runs the check alone, without updating anything — the hand tool for a
wedged machine, and how the tests reach the logic.

**Both halves are tested by execution, not by reading.** The whole question is what git actually
reports for a rewritten upstream, which no assertion about a script's text can answer, so
`test/updateHeal.test.js` (Linux) and `test/repairHistory.test.ps1` (Windows) each build real
repositories: a genuinely rewritten upstream, unpushed work, a dirty tree, behind-only. Each fixture
first asserts that it *is* diverged — an amend landing in the same second as the original produces
an identical sha, and the resulting fixture tests nothing at all.

The PowerShell test runs natively on Windows, and on a Linux box through a container:

```bash
docker build -t termhub-pstest - <<'EOF'
FROM mcr.microsoft.com/powershell:latest
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
EOF
docker run --rm -v "$PWD:/repo:ro" termhub-pstest pwsh -NoProfile -File /repo/test/repairHistory.test.ps1
```

### Uncommitted work is stashed, not a blocker

The updater used to refuse any update on a dirty tree (`git pull --ff-only` refuses it, and the heal
refused to reset it), so the Update button failed for as long as an edit was in progress. Now
`Save-LocalChanges` stashes the tree (`git stash push --include-untracked`) right after the fetch,
and `Restore-LocalChanges` pops it once HEAD is settled and before anything runs from the tree, so
the new front serves the same working copy the old one did. Two details matter:

- A rollback goes through `Reset-TreeTo`, never a bare `git reset --hard`, which silently destroys
  every uncommitted edit to a tracked file. Any dirty tree is stashed first and re-applied on the
  rolled-back commit.
- A restore that conflicts leaves the stash in the list (git keeps it on a conflicted pop) and the
  update reports it and stops — it never drops work to make a run succeed. Resolve with
  `git status` and `git stash pop`, or read it with `git stash show -p`.

Tested by execution in `test/repairHistory.test.ps1`: dirty plus rewritten upstream heals and restores,
a clean tree stashes nothing, a conflicting restore keeps the stash, and a rollback keeps the edit.

### Native git output is not an error under Windows PowerShell 5.1

`update.ps1` runs under Windows PowerShell 5.1 with `$ErrorActionPreference = 'Stop'`. In that
combination, any line a native command writes to stderr becomes a terminating `NativeCommandError`
the moment it is redirected (`2>&1`, `2>$null`) or piped. git writes its refusal to stderr
(`fatal: Not possible to fast-forward`, `hint: Diverging branches …`), so `$pull = & git pull --ff-only 2>&1`
died on that line before the heal ever ran — the update button showed a red exception and did nothing.
Every native call in the updater now goes through `Invoke-Git` / `Invoke-Native` (`windows/common.ps1`),
which run the command at `Continue`, keep stdout and stderr apart, and return `Code`, `Stdout`, `Text`.
Parse `.Stdout`, not `.Text`, when the output is a sha, a count or JSON. Don't add `2>&1` to a native call
in the updater.

Two PowerShell hazards are worth knowing, because both were hit while writing this. A function
returns **everything that reached the pipeline**, so one un-suppressed `git` line inside
`Repair-DivergedHistory` would turn a refusal into a truthy "success" — which is why `update.ps1`
re-asks git whether HEAD equals `@{u}` instead of trusting the return value, and why the test
asserts the return is a bare `[bool]`. And functions **shadow native commands** (name resolution
prefers them, case-insensitively), so a test helper called `Git` calling `& git` calls *itself*,
forever; the fixtures resolve the executable through `Get-Command git -CommandType Application`.

### The Claude Code CLI is a pinned dependency

termhub uses Claude Code through surfaces that are not a public API: it pins a conversation with
`--session-id`, resumes it with `--resume` (above), and reads the transcript at
`~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` for the model badge, spoken announcements, and turn
summaries. A CLI change to any of those breaks termhub silently — the restore bug above worked fine
on a machine with an older CLI and failed on an up-to-date one, which is the worst possible way to
learn that the coupling exists. So the version is treated as a dependency:

- **The pin** lives in `package.json` under `termhub.claudeCli` (`minVersion`, `verifiedVersion`) so
  a bump is a reviewable one-line diff. `lib/claudeCli.ts` finds the CLI, reads `claude --version`,
  and compares numerically (a string compare would rank `2.1.220` *below* `2.1.3` and nag about a
  perfectly current CLI). Lookup order: `TERMHUB_CLAUDE_BIN`, `claude` on `PATH`, then the
  installers' known locations — the front can run from a systemd `--user` service whose `PATH`
  lacks `~/.local/bin`, where the native installer puts the launcher.
- **Reporting**: `GET /api/update/check` carries a `claudeCli` block on every path (including its
  error paths). The ⟳ Update button shows its dot for an unmet pin as well as a behind-checkout, and
  the update panel gets a Claude CLI line plus an **Update Claude** button that runs `claude update`
  in a visible terminal. A CLI that can't be *found* is reported as an error, never as "too old" —
  a `PATH` quirk must not train the user to ignore the warning.
- **Updating**: both platform updaters now update the CLI too, so a machine can't drift by updating
  only termhub — the last step of `update.ps1`, step 3 of `linux/update.sh`. Non-fatal in both
  (`|| true` / a yellow warning): an offline or rate-limited `claude update` must not roll back a
  good termhub update. Running `claude` sessions keep the build they started with; the new one
  applies to sessions started after.

**To bump the pin**: exercise the new CLI first — launch a claude session, restart `sessiond`,
restore it, and confirm the conversation comes back *and* the model badge and 🔊 announcements still
resolve. Then set both `minVersion` and `verifiedVersion` in the same commit.

## Cursor agent sessions (`kind: 'cursor'`)

A command whose first token is Cursor's CLI (`agent`, `cursor-agent`, with `.exe`/`.cmd`/`.ps1`
or a path) is a `cursor` session, handled like a Claude one through its on-disk transcript rather
than over HTTP:

- **Session id.** On start, termhub runs `agent create-chat` (sync, `lib/cursorModel.ts`) and
  launches with `--resume <uuid> --trust`, so the conversation is pinned the way `--session-id`
  pins Claude's. If `create-chat` fails the session still starts and the transcript is found by cwd.
- **Transcript.** `~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`, where the slug is
  the cwd with `:`, `\` and `/` turned into `-`. `lib/transcriptRead.ts` picks the Claude or Cursor
  reader by kind, so the model badge, idle tracking and 🔊 announcements share one code path.
- **Restore.** `restoreCursorCommand` (`lib/restore.ts`) strips any old `--resume`/`--continue`,
  injects `--resume <id>` and keeps `--trust`.
- **Remote ingest.** The front serves `GET /api/cursor/transcripts` and `/api/cursor/transcript`
  read-only for the personal assistant (`lib/cursorTranscripts.ts`), beside the Claude ones.

## opencode talks over HTTP, not over its transcript

termhub launches every opencode session with `--port <n> --hostname 127.0.0.1` spliced in right
after the executable token (`injectAfterOpencodeExe`), because **opencode's TUI serves the same API
`opencode serve` does — for that running instance**. `lib/opencodeApi.ts` is the client. That one
flag is what buys parity with Claude Code, and on three of four counts it is a better deal than the
Claude side gets:

| | Claude Code | opencode |
|---|---|---|
| which conversation is this? | pin `--session-id` at launch and hope it isn't forked away | every event carries `sessionID` |
| which model? | parse the newest transcript JSONL | `session.model`, live |
| is a turn finished? | infer from `stop_reason` | `session.idle` |
| **is it asking me something?** | **unknowable** — see the voice layer below | `question.asked`, *with the question text and its options* |

The last row is the one that matters. The voice layer's ugliest compromise is that a Claude session
parked on a question writes nothing to its transcript until you answer, so termhub has to guess from
12 s of PTY silence and can never say *what* is being asked. opencode publishes the question, its
header and its options the moment it asks, so `_pollOpencode` has no heuristic in it at all.

**Ports.** `freePort()` binds one, reads it, and lets go. There is an unavoidable race between that
and opencode's own bind — opencode has no "bind any port and tell me which" mode we can read back —
but the window is milliseconds and the failure is loud and recoverable: the TUI exits, the PTY shows
why, and the session degrades to the old subprocess path. A user who supplies their own `--port` is
honoured, not overridden. A **restore strips the old pair** (`stripOpencodeServerFlags`): that port
belonged to a process that is gone, and re-binding it would either fail or, worse, adopt whatever
took it over. Covered by `test/restore.test.js`.

**Identity, in three escalating steps**, because each is wrong on its own:

1. `--session <id>` in the command line, read at construction. This is what restore builds and what
   a user resuming by hand types, and reading it is free and exact — not reading it left a restored
   opencode with no model badge until the user happened to type something.
2. Otherwise a *seed* from `GET /session`, filtered to this cwd and to sessions created since we
   launched. The date guard is what stops us adopting an **older** conversation that happens to live
   in the same directory. Note `GET /api/session/active` reads like the obvious answer and is a
   trap — measured against 1.18.15 it returns `{"data":{}}` even with a conversation open and even
   when the TUI was launched with `--session <id>`. It's asked first anyway, cheaply, in case a
   later version starts populating it; nothing depends on it.
3. Then the event stream **names** the session, and that supersedes both. Seeding stops the moment
   an event has spoken: once we've been told, guessing from a directory listing can only make it
   worse.

**The model badge no longer shells out.** `_opencodeModel()` returns straight from a cache the event
stream keeps current, so a model switch shows up immediately instead of within 10 s, and the 1.4 s
`opencode export` subprocess is gone from the hot path. `lib/opencodeModel.ts` stays as the fallback
for a session with no port — one launched by an older build, or one whose TUI never opened its API.

**The event stream is the lifecycle.** `subscribe()` reconnects with the same backoff shape the
browser's sockets use and for the same reason: the TUI can be restarted under us, and a feed that
gave up once would leave that session permanently silent with no sign of why. It is closed on PTY
exit *and* on `kill()` — otherwise it would retry a dead port every few seconds for the life of
`sessiond`.

**Verified against opencode 1.18.15.** This is a coupling to surfaces that are not a stable public
API — `--port` on the TUI, `GET /session`, `GET /event`'s type strings, `question.asked`'s shape —
exactly like the Claude CLI pin above. When it breaks it will break silently and degrade to the
subprocess path, so if the model badge on an opencode session starts lagging by 10 s again, that is
the symptom: the API attach failed and nothing said so.

### Arming 🔊 is no longer "is it claude"

`Session.canSpeak()` is the single answer — `claude`, `cursor`, or an `opencode` termhub gave a port to — and
it is reported in `GET /api/sessions` as `canSpeak`. `VoiceHub.canArm` delegates to it, and the
browser reads the field rather than re-deriving the rule from `kind`, where it would drift. An
opencode session started by an older build genuinely cannot be armed, and the 🔊 tooltip says so
rather than leaving an inert toggle to be discovered.

`_pollOpencode` is the counterpart to `_readTranscript`, and is markedly duller: no mtime poll, no
`stop_reason` interpretation, no PTY-silence heuristic. It waits for `session._opencodeIdleAt` (set
by `session.idle`, cleared by `session.status`), reads the turn once, and dedupes on the message id.
An armed-but-idle opencode session costs nothing — the HTTP read happens once per turn, not once per
tick. A question is announced **verbatim**, never summarised: paraphrasing away the options is
exactly the wrong thing to do to a question.

One thing that had to be asked for explicitly: **attaching to a session that is already idle**. The
Claude path gets this free (its mtime cache starts at `-1`, so the first poll after arming always
reads), but nothing fires an event at a TUI that is simply sitting there. So once the API is ready
we check for a finished turn and seed `_opencodeIdleAt` from it — otherwise arming 🔊 on a restored
session stayed silent until the user prompted again.

## Staying up (`watchdog/`)

Nothing used to restart a tier that died. The `Termhub` scheduled task fires **at logon and never
again**, so on 2026-07-31 a `front` that exited some hours after being started left termhub down
until it was noticed by hand — `sessiond` was untouched the whole time, holding four live PTYs
behind a port with nothing listening on it. `watchdog/` is the supervisor that was missing.
Full docs: [watchdog/README.md](./watchdog/README.md), remedy contract:
[watchdog/remedies/README.md](./watchdog/remedies/README.md).

The cycle: probe → stand down if a deploy is running → confirm 3× over ~15s → run
`remedies\<signature>.ps1` if one exists → otherwise escalate to `claude -p`, which fixes the
outage **and writes that remedy**, then commits it.

`Invoke-Remedy` passes the six topology arguments to a remedy through `Start-Process
-ArgumentList`, and that cmdlet **rejects the entire list if any element is an empty string** on
PowerShell 5.1. `$TailnetIp` is empty exactly when tailscaled can't be asked — the whole premise of
`tailnet-ip-unavailable` — so a remedy for that signature could never be spawned at all: the
watchdog logged a *spawn* error and escalated, which reads like "the remedy failed" rather than
"the remedy never ran". It now sends a literal `""` token, which the child's `-File` parser binds
back to an empty string. Any argument that can legitimately be empty needs the same treatment.

### Two implementations, because there are two deployments

`watchdog.ps1` and `watchdog.sh` share the *design* — signature → remedy → escalation, the
budget, the kill switch — and almost no code, because what they watch is not the same thing.
Windows has two tiers and can replace the broken one; **Linux is a single `server.js` under a
systemd `--user` unit** (front and sessiond in one process; the PTYs are in `termhub-ptyd.service`).

That has one consequence worth stating loudly, because it inverts a Windows assumption: on Linux
**restarting termhub drops every live view** (the shells survive in ptyd, but the user loses the
screen mid-work). So the Linux watchdog only restarts when
nothing is being served anyway (`service-inactive`, `service-failed`) and *escalates* a service
that is up but unhealthy or unbound, where the Windows watchdog would happily swap the front.
Killing the user's running work to clear a health blip is not a repair. Linux also already has
`Restart=on-failure`, so the watchdog's remit there is what systemd can't fix: a unit stopped,
disabled, or given up on after `StartLimitBurst`; a port held by a stranger; a process alive but
not listening.

The Linux probe checks **every address termhub could be on** — `TERMHUB_BIND`, loopback, the
tailnet IP, and anything `ss` reports listening — and that is not defensive padding. With no
`TERMHUB_BIND`, `server.js` binds the **tailnet IP** and only falls back to loopback if there
isn't one, so a loopback-only probe reports `not-listening` on a perfectly healthy default
install and escalates it. The same bug in `linux/update.sh` would have been worse: its
post-restart health check would have failed and **rolled back a good update**. Any new code that
asks "is termhub up?" on Linux must check the set, not a guess.

### The ⟳ Update button installs the watchdog (and why that was hard)

`lib/update.ts:updateCommand()` is composed by the **running** front, so it always encodes the
*old* build's idea of how to update. An inline command therefore can never carry a change to the
update procedure itself. Windows always delegated to `windows/update.ps1`; Linux was an inline
`git pull && claude update && systemctl --user restart termhub`, which is exactly why no new step
could ever reach a Linux machine. Both now delegate to a script in the repo, so the pull brings
the procedure with it. `test/update.test.js` guards this, including the absence of the old inline
tells — if `git pull` reappears in that string, self-application is broken again.

`linux/update.sh` is shaped by one constraint: the updater runs **inside a termhub PTY**, and on
Linux the restart cuts that terminal's view mid-script (the shell survives in ptyd, but this
process, which drives the script's output, is gone). Anything sequenced after the restart never happens.
So the watchdog step comes *before* it (also asserted by the test), and the restart is handed to a
**detached `--finish` re-exec** which is the only thing left alive to verify the new build and
`git reset --hard` back if it never becomes healthy. The old inline command had the same ordering
constraint and no way to verify anything at all.

**"Detached" has to mean out of the cgroup, and `setsid` does not do that.** termhub is a systemd
`--user` service with the default `KillMode=control-group`, so `systemctl --user restart termhub`
SIGTERMs *every process in the unit's cgroup* — and the updater's PTY is a child of `server.js`,
inside it. A forked child inherits the cgroup; `setsid` gives it a new session and process group and
moves it nowhere. So the original `setsid`/`nohup` hand-off put the verify-and-rollback phase into
the exact cgroup it was about to ask systemd to kill, and it died on its own `systemctl restart`
line. systemd still completed the restart — it is the manager doing the work, not the killed
client — so **an update that worked looked perfect, and an update that broke the build silently lost
its rollback, its health check and its log output.** The safety net failed only when it was needed,
which is the worst shape a bug can have.

**And a transient unit does not inherit the caller's environment.** `systemd-run --user` starts the
unit from the *user manager's* environment, so every `TERMHUB_*` override set in the shell running
the update arrives unset on the other side — measured with a variable exported immediately before
the call. The finish phase is the half that restarts the service and decides whether to roll back,
so this was not cosmetic: `TERMHUB_SERVICE` lost means restarting the **default** service rather
than the one being updated, `TERMHUB_PORT`/`TERMHUB_BIND` lost means health-checking the wrong
address and rolling back a perfectly good build, and `TERMHUB_DATA_DIR` lost means logging somewhere
other than the path the script just printed — an update that appears to vanish without a trace. The
hand-off now forwards each of those with `--setenv`, and only when set, so an unset variable keeps
its default instead of being pinned to an empty string. The array is expanded as
`${FINISH_ENV[@]+"${FINISH_ENV[@]}"}`: under `set -u`, bash before 4.4 aborts on a plain
`"${arr[@]}"` when the array is empty, which is the *common* case.

The phase now goes to `systemd-run --user --unit=termhub-update-<stamp> --collect`, a transient unit
of its own that is out of termhub's cgroup and so out of reach of the kill; `setsid` remains as the
fallback for a termhub that isn't under such a unit at all (a hand-started `server.js`, a
container), where it is genuinely sufficient. Measured both ways with an isolated transient unit:
the `setsid` child kept `/user.slice/…/<unit>.service` and died with it, while the `systemd-run`
phase outlived the stop it had itself triggered. `test/update.test.js` pins the hand-off to
`systemd-run` rather than to `setsid`, because anchoring on `setsid` is exactly what would let this
regress unnoticed.

The first click on a machine still running the old inline command can't know about any of this —
but it ends in `systemctl --user restart termhub`, which starts the **new** code. So
`lib/watchdogSetup.ts` installs the watchdog from termhub's own startup: Linux only, 5 s after
listen, non-fatal, silent unless it changed something, skipped for a dev instance on a non-7000
port, and opt-out via `TERMHUB_NO_WATCHDOG_SETUP=1`. It is deliberately **not** enabled on Windows:
`update.ps1` restarts the front itself, so the new front would race the updater over one
`Register-ScheduledTask`, and a non-elevated front could only mint an Interactive task where an
elevated install would have given S4U.

### Installing and keeping the task honest (Windows)

The task definition lives in `watchdog\lib\task.ps1`, not in the installer, because **three**
callers register it: `install-watchdog.ps1` (explicit), `windows\install.ps1` (a new machine is
supervised from the start) and `windows\update.ps1` (a machine that *updates into* a build with a
watchdog shouldn't need a second install step). A second copy of that logic would be a second
thing to drift.

**The watchdog needs no restart to pick up its own updates.** The task's action is
`powershell -File watchdog.ps1` — a fresh process per cycle, read off disk each time — so a pull
is live on the next tick with nothing resident holding the old code. This is the opposite of the
`front`, and the reason there is no `restart-watchdog.ps1` to write. What *can* go stale is the
task **definition**, which is what `Confirm-WatchdogTask` repairs: absent, disabled, or pointing
at a checkout that has moved.

Two judgement calls in there, both about not being hostile on a routine update:

- **It never reconciles the interval.** Somebody who ran `-IntervalMinutes 5` meant it, and having
  every update quietly reset that is worse than a machine polling at a cadence you chose.
- **It never downgrades the principal.** An elevated install registers **S4U** (runs with nobody
  logged on); `update.ps1` normally runs non-elevated from a termhub terminal and can only offer
  **Interactive**. So when a re-point is needed but the existing task is S4U and the shell isn't
  elevated, it leaves the task alone and names `install-watchdog.ps1` instead. Silently trading
  "watched while logged off" for "watched while logged on" during an unrelated update is exactly
  the kind of regression nobody would notice until a reboot.
  The exception is a **domain/Entra account** (`Test-WatchdogCanUseS4U`): S4U needs a domain
  controller on every run, so off-network it never runs at all (`0x8007051F`). Such an account
  always gets Interactive, and `Confirm-WatchdogTask` moves an existing S4U task to Interactive as
  a repair. Registration is verified by the principal that landed, not just presence, because a
  non-elevated overwrite of an admin-created task fails "Access is denied" without throwing.

`Confirm-WatchdogTask` never throws, and `update.ps1` calls it *after* the front is already
serving: failing to register a scheduled task must never roll back a good deploy.

**The remedy library is the point, and the signature is the mechanism.** Every failure is
reduced to one of a small set of coarse slugs naming the *shape* of the failure — which tier is
missing, who holds the port — and that slug is its remedy's filename. Coarse is deliberate: a
signature carrying a pid, a port or an error string would mint a fresh one every outage and the
library would never accumulate. So each kind of failure costs one escalation and is mechanical
after that. Measured on the fault it was built for: 54 s from `Stop-Process` on the front to a
verified-healthy front, with no model in the loop.

Load-bearing constraints, each of which is a way this could go wrong rather than a preference:

- **Never restart `sessiond` to fix a `front` problem.** It holds every terminal as an
  in-memory PTY, so restarting it destroys the user's running work to repair a process that
  isn't the one that failed. Only `both-down` and `sessiond-down-front-up` may start one, and
  the escalation prompt states the rule *with the reason* — "restart the service" is the obvious
  wrong move for a model that has just been told a service is down.
- **`/api/health` returning 503 is not the same as nothing listening.** `Get-JsonEndpoint`
  folds both to `$null`; the watchdog's own `Get-HttpProbe` keeps them apart, because a front
  that is alive and cannot reach `sessiond` is the one case where replacing the front is exactly
  wrong.
- **Stand down during a deploy.** `update.ps1` and `restart-front.ps1` leave the port empty for
  ~1–2 s in single-port and plain-HTTP mode. A watchdog racing the updater for that socket is
  worse than the gap it was fixing, so a deploy script running is a reason to do nothing, and
  every outage is confirmed three times first.
- **`publish-port-squatted` has no remedy on purpose.** Killing an unidentified process to free
  a port is a worse bug than the outage — the same judgement `Clear-PortSquatter` already makes.
- **Escalations are budgeted** (≥10 min apart, ≤3/h, ≤8/day) and logged to `escalations.json`
  before and after. Past the budget it says termhub is down and needs a human, which is honest;
  a failure a model can't fix must not become a model running every two minutes forever.
- **The task uses `MultipleInstances IgnoreNew`.** An escalation can hold it for minutes, and a
  2-minute trigger would otherwise stack watchdogs all repairing the same outage at once.

Three Windows/PowerShell traps this cost, all of which fail *silently*:

- **`$L` and `$l` are the same variable.** PowerShell identifiers are case-insensitive, so a
  `List[string]` called `$L` is replaced by the first `foreach ($l in …)`, and the next `.Add()`
  hits `Hashtable.Add` and complains about argument counts.
- **`Start-Process -PassThru` yields a `$null` `ExitCode`** unless `.Handle` is touched while
  the process is still alive. `Start-TermhubNode` now does, which also un-blanks
  `Start-VerifiedFront`'s "the front exited with code …" — a diagnostic that printed no code on
  precisely the failure it exists to explain.
- **`"$env:USERDOMAIN\$env:USERNAME"` is not a valid principal** off a domain: `USERDOMAIN` is
  the literal `WORKGROUP`, which maps to no SID, and `Register-ScheduledTask` fails with "No
  mapping between account names and security IDs was done" — *without* tripping
  `-ErrorAction Stop`, so the installer's first version printed "registered" over a failed
  registration. Use `[Security.Principal.WindowsIdentity]::GetCurrent().Name`, and **verify the
  task exists afterwards** rather than trusting that no error surfaced. A machine that believes
  it is watched and isn't is the worst way for a watchdog to be wrong.

## Spoken announcements (the voice layer)

Opt in per session (`POST /api/sessions/:id/voice`, or *Enable voice*, which arms the active
session — the sidebar's 🔊 toggle was removed to keep rows to title/rename/close); when an armed Claude session stops and is
waiting on you, the browser speaks a short summary of what it said. Everything runs locally.

**Where the signal comes from.** Not the terminal — reading a TUI's repainted screen is
hopeless. `lib/voiceHub.ts` tails Claude Code's own conversation transcript
(`~/.claude/projects/<encoded cwd>/<session-uuid>.jsonl`), the same file the model badge reads,
located by the shared `resolveTranscript()` in `lib/claudeModel.ts`. Sessions termhub launched
have `--session-id <uuid>` spliced in, so their transcript path is known exactly; a
hand-launched `claude` falls back to the newest transcript in that cwd.

**A pinned id is not permanent.** Claude Code creates the transcript for the `--session-id` we
passed and may then move the conversation to a fresh uuid (a `/clear`, or an internal resume),
leaving our file as a stub holding user/attachment entries and no assistant turn. Existence alone
therefore can't settle it: a session in that state showed no model badge and got no spoken
announcements, because voiceHub was tailing a file that would never change again. So a pinned
transcript wins while it holds a real assistant turn; if it holds none *and* a newer transcript
exists in that cwd, the conversation has moved and the newer file wins. A turnless pinned file that
is still the newest is just young — a session that launched seconds ago looks identical — and is
kept, since adopting an older conversation's transcript is the worse error.

**`<synthetic>` is not a model.** Claude Code files its own notices — spend-limit warnings,
`[Request interrupted by user]` — as `assistant` entries whose model is the literal `<synthetic>`.
They're the newest assistant entry right after any interrupt, so `readLastModel()` skips
angle-bracket placeholders and keeps walking back to the last real turn; otherwise the badge reads
`<synthetic>` until the next real response.

**What counts as "waiting"** (`lib/claudeTranscript.ts`): the last real turn is an *assistant*
turn whose `stop_reason` is `end_turn`, `stop_sequence` or `null`, and which has something
speakable. A `tool_use` stop is mid-work and is **not** announced. `thinking` blocks never make
it into the spoken text.

One assistant response is written as **several** transcript entries — thinking, then text, then
each `tool_use` — all sharing one `requestId` and one `stop_reason`. `readLastTurn` therefore
reassembles the whole response by walking back over same-`requestId` entries instead of reading
the last line, because the last line on its own is regularly empty.

Subagent turns are skipped via `isSidechain`, but note what actually protects us: that flag is
set on **0 of 73,701** entries here. Subagent conversations are filed under
`<session-uuid>/subagents/`, and they stay out because `findActiveTranscript` lists one
directory *non-recursively*. Those files are full of `stop_reason: null` entries that would all
read as "waiting", so **do not make that readdir recursive**; the flag check is only the belt.

**Questions are invisible to the transcript.** When Claude stops on an `AskUserQuestion`, an
`ExitPlanMode` or a permission prompt, it writes **nothing** until you answer: measured here,
all 98 asking-tool entries in 680 transcripts were flushed together with their answer, a median
194 s (max 16 h) after the question was created, and a live session sitting on the picker
produced zero new transcript lines. So the moment you most need to be told is the moment there
is nothing on disk to read, and by the time there is, you've already answered. The transcript
path cannot fix this at any level of cleverness.

What can: the PTY. Claude's TUI animates a spinner continuously while it works, so a terminal
silent for `BLOCKED_MS` (12 s) is not working — and if the conversation's last recorded turn
isn't a finished assistant turn either, Claude is parked on something interactive. The hub then
sends a `waiting` whose summary says the session is asking something, with a `turnUuid` of
`<uuid>:blocked` so it can't collide with a real turn announcement. It cannot say *what* is
being asked; that text exists only on screen. This is a heuristic and the one part of the voice
layer that isn't derived from a recorded fact — measured behaviour: fires 15.4 s after the
question appears, and zero false positives over a 60 s idle following a normal turn.

**Not being chatty.** The hub polls every second, but only looks at armed, alive,
`kind: claude` sessions; skips any whose transcript mtime hasn't moved; and skips any whose PTY
produced output in the last 1.5 s (still streaming — the transcript's tail can be a partial
entry that looks finished). A turn is announced **once**, keyed on the transcript entry's uuid,
and that bookkeeping lives in `sessiond`, so browser reloads and front swaps can't re-trigger
it. If the user replies while a summary is still being generated, the announcement is dropped.
`busy` is driven off the PTY rather than the transcript, so it fires the moment you start
typing — seconds before a new turn is recorded — which is what lets the browser cancel a
queued announcement.

**Summarising** (`lib/summarize.ts`). Turns under ~240 characters are spoken as-is after
markdown flattening: they need no summary, and handed something that short `claude -p` tends
to answer it rather than condense it. Longer turns go to `claude -p --model haiku` on stdin
(~4 s, free on the subscription, no API key), run detached with piped stdio in
`$TMPDIR/termhub-summarize` — its own directory, so the summarizer's conversations can't be
mistaken for "the active transcript in /tmp" by the cwd fallback above. Claude Code's inherited
`CLAUDE*`/`AI_AGENT` env vars are stripped first. Any failure or a 25 s timeout falls back to a
local markdown-stripping reduction; it never throws. Each run leaves transcripts of its own
behind, so all but the newest 10 are deleted after every call.

**Speech** (`lib/tts.ts`) — two engines behind one door, chosen by `TERMHUB_TTS_ENGINE` and
defaulting to whichever is installed, kokoro first. Neither being present is not an error:
`available()` goes false, `/api/tts` 503s, and the UI already handles that. An engine named
explicitly but not installed silently yields to the other one, because a robotic announcement
beats no announcement.

*kokoro* is the good one and the default. It runs through a **resident python worker**
(`lib/kokoro_helper.py`): spawning a fresh interpreter per announcement pays the model load
every time, and that load is most of the cost. Measured on this box, same 11.9 s clip:

| | latency |
|---|---|
| fresh python per request | 2944–3273 ms (median 3153) |
| warm worker | 2015–2101 ms (median 2032) |
| piper, same text | 1025–1091 ms |
| LRU cache hit | 6 ms |

Model load alone is 0.73 s; the worker turns that from per-clip into once. The wire format is
deliberately dumb — one JSON request per line on stdin, and a JSON header line plus exactly
`bytes` raw bytes of WAV back on stdout — so the node side needs a framing loop and no parser.
The worker holds **~745 MB** resident, so it is evicted after `TERMHUB_TTS_IDLE_MS` (10 min)
of nothing to say, killed on process exit, and respawned lazily. Deliberately *not* `unref`'d:
unref'ing the pipes lets node exit with a synthesis in flight, and a promise that never settles
is worse than a resident worker. A worker that dies mid-request is retried once; one that fails
at *import* time (`fatal`) demotes kokoro for five minutes and the in-flight request finishes
on piper. Both the death-before-`ready` case and a worker that never reports `ready` settle the
startup promise — an early version hung forever when `TERMHUB_KOKORO_PYTHON` pointed at
`/bin/false`.

Voices: kokoro's are enumerated from the worker's own `ready` frame once it has run, and from a
static English list before that — `/api/voice/status` is polled, and loading a 325 MB graph to
list names is not an option. Only the `a*`/`b*` (American/British) voices are offered; the model
has Japanese and Chinese ones too, but everything termhub speaks is English.

*piper* is unchanged: `piper -m <voice>.onnx -f -` — the `-f -` matters, with no `-f` piper 1.6
writes a timestamped file into the cwd instead of streaming to stdout. Voice models come from
`TERMHUB_TTS_VOICE_DIR` (default `~/.claude/piper-voices`); files under 4 KB are skipped because
partially-downloaded stubs crash piper. onnxruntime GPU warnings on stderr are drained and
ignored (both engines emit them).

Shared by both: a 30 s timeout with the child killed — for kokoro that means killing the *worker*,
since an ONNX run in progress can't be cancelled — and an LRU keyed on sha1(engine + voice + text)
so re-reads are free. `TERMHUB_TTS_VOICE` selects within the *active* engine and is ignored when
it names something that engine doesn't have; this is what stops `~/.claude/tts-voice.txt`
(a piper model name) from being handed to kokoro as a voice id.

**Bounded child processes** (`lib/limit.ts`). Both subprocess paths are reachable by any
tailnet peer through the front's generic `/api/*` proxy, in the process that owns the PTYs, so
concurrency is capped rather than merely typical: **2** concurrent `piper` (queue 8) and **2**
concurrent `claude -p` (queue 6). Past the queue depth callers get a 503 with `Retry-After` —
a late announcement is worthless anyway. `/voice/summary` additionally *coalesces*: concurrent
requests for the same turn await one summarize instead of forking one each, and the result is
cached per turn uuid. Without these, 10 concurrent `/api/tts` spawned 10 pipers and 6
concurrent `/voice/summary` spawned 6 haiku processes.

Measured on the dev box: kokoro ~2.0 s through the warm worker (piper ~1.0 s) for a 12 s clip,
`claude -p --model haiku` ~3.8 s. End to
end, from the finished turn appearing in the transcript to `waiting` reaching a browser:
**~1.7–2.2 s** for a short turn (poll tick + quiet window) and **~7 s** for one that goes
through haiku. Every child is spawned asynchronously, and with the caps in place 10 concurrent
`/api/tts` plus 6 concurrent `/voice/summary` left `/api/ping` round-trips at a worst case of
**9 ms** (median 1 ms) — versus 148 ms before the caps existed. That figure is a property of
the caps, not of the load: without them the fan-out is unbounded and so is the latency.

### In the browser (`web/app.js`)

One `/ws/voice` socket per page, not per session — the speaker and the microphone belong to
the browser, not to a terminal. It reconnects with the same backoff shape as the terminal
socket, minus the ten-attempt cap: a terminal socket gives up because its session can genuinely
be gone, whereas the voice feed should still be retrying when the laptop wakes up.

**The unlock tap.** Safari will not play audio, and iOS will not warm the speech engine, outside
a user gesture — so the first armed session raises an amber **Enable voice** strip. That one tap
does three things synchronously: resumes an `AudioContext` and plays a silent buffer through it,
plays 60 ms of generated silence through the single `<audio>` element every announcement will
reuse, and fires one throwaway `SpeechRecognition`. That last one matters: on the user's iPhone
the *first* `start()` of a page load cost **3.05 s** and every one after it ~10 ms, so the cost
is spent in the tap rather than mid-conversation. Until it happens, announcements arrive as text.

**The loop.** `waiting` → chime → `/api/tts` → play → open mic → transcribe → read back
"sending: …" → 3 s undo window → `text + '\r'` down that session's existing terminal socket.
Announcements are queued, never overlapped, and `busy` (or disarming) drops a session's unspoken
one. A `waiting` for a session already in the queue replaces it rather than queueing twice.
Arming several idle sessions at once makes the server announce each one's last turn immediately,
so past two queued announcements the rest collapse into "3 more sessions are waiting: …".

**Things that are easy to get wrong here**, all learned from a real-device probe:

- `onerror: 'aborted'` and `'no-speech'` are the *normal* rhythm of the loop — they fire whenever
  a recogniser is stopped or hears nothing. They must re-arm, not tear down. Only `not-allowed`
  / `service-not-allowed` is terminal; anything else backs off and retries five times.
- `continuous` is ignored on iOS. Each recognition is exactly one utterance, so the loop re-arms
  on every `onend` (250 ms later, to let iOS hand the mic back).
- The undo window is matched against **interim** results. The final transcript lands ~1.9 s after
  the last word, which is most of a 3 s window, so waiting for it would make "stop" useless.
- **Never open the mic while audio is playing.** The user is on Bluetooth headphones, where the
  mic flips iOS to the mono HFP route. `speak()` closes the recogniser before it starts, and the
  undo countdown only begins once the read-back clip has finished — which is also why tapping
  Cancel works during the read-back but saying "stop" doesn't quite yet.
- The chime is load-bearing, not decoration. Announcing takes ~7.5 s whenever the summariser
  model runs, and seven seconds of dead air reads as broken. It's an oscillator on the unlocked
  context, fired synchronously the instant the event lands — ahead of the `/api/tts` round-trip
  and independent of the queue.
- The mic closes after 45 s of silence, enforced both on `onend` and by a watchdog timer (a
  recogniser that never ends would otherwise sit on the microphone forever). A toast says so.
- **Name the error, and show it even when the strip is gone.** Every real `onerror` code maps to a
  cause and a fix in `web/speechErrors.js` (pure, `test/speechErrors.test.js`), with the raw code
  in brackets. `service-not-allowed` is *not* a site permission — on iOS it is Dictation/Siri off
  (and, in the home-screen app, historically speech recognition being unavailable there) — and it
  used to share "microphone blocked for this site" with `not-allowed`. The message goes in a
  **toast**, not only `voice.status`: when nothing is armed the voice strip hides the moment
  `rec.want` drops, so before this a terminal error, or five `network`/`audio-capture` failures in
  a row, left the 🎤 tap doing visibly nothing (reproduced on an emulated iPhone with a stubbed
  recogniser). `language-not-supported` switches the recogniser to `en-US` once instead of
  retrying a language that cannot work; the wake word and commands are English anyway.
- **No warm-up recogniser when 🎤 itself is the unlock tap.** `enableVoice({warm:false})` from
  `onMicKey`: the real recogniser starts in the same tick, and two started back to back race — in
  Chromium the second silently ends the first (no `onstart`, no `onerror`), and the warm-up's
  delayed `abort()` then lands on what is by then the real one's engine. The *Enable voice* button
  still warms up, because nothing follows it immediately.
- `hello` reports who is *armed*, not who is *waiting*, and the server never re-announces a turn.
  So on every connect the page asks `/api/sessions/:id/voice/summary` for each armed session —
  without it, reloading (or iOS discarding the tab) while Claude waits means permanent silence.
- A summary can come back empty (a reply that was only a code block flattens to `""`, and
  `/api/tts` rejects that with a 400). It falls back to "<title> is waiting on you."

### Client log (`lib/clientLog.ts`)

A phone has no console, so the page reports its own failures: `clientLog(event, fields)` in
`web/app.js` posts speech-recognition error codes (`speech-error`, with `attempt`), a recogniser
`start()` that throws, a 🎤 tap that cannot work here (`mic-unavailable`: insecure origin or no
Web Speech), and uncaught exceptions/rejections. Each line also carries the origin, `secure`,
`standalone` (home-screen app), `navigator.language`, visibility and the User-Agent — the facts
that decide which mobile failure it was. The front appends them to `<data dir>/client-log.jsonl`
(rolls to `.1` past 512 KB) and serves the tail at `GET /api/client-log?n=50`. Bounded because any
tailnet page can write to it: 8 KB body, 24 clipped fields, 60 lines/minute across all clients,
and the usual CSRF guard on the POST. The page caps itself at 40 posts per load. Fire and forget:
an old front without the route 404s it and nothing else happens.

### Recorded speech (`/api/transcribe`, `lib/transcribe.ts`, `web/voiceCapture.js`)

On a phone the browser's `SpeechRecognition` fails in too many ways termhub can't fix (Dictation
off, the home-screen app, the phone's language, Android's beep on every `start()`, no route to
Apple's or Google's service). So when the machine can transcribe, 🎤 records the audio itself and
the machine turns it into text; Web Speech is the fallback, not the default.

**The page** (`web/voiceCapture.js`, UMD, pure half tested by `test/voiceCapture.test.js`):
getUserMedia (`echoCancellation`, `noiseSuppression`, `autoGainControl`, mono) → an AudioWorklet
(`web/micWorklet.js`, 1024-sample batches) or a ScriptProcessor where there is none → a streaming
box-filter resampler to 16 kHz (the fractional position carries across chunks, so 44.1 kHz does
not drift) → an energy VAD (the PA's `talk.core.js` one: adaptive floor, `endMs` 700 by default,
clamped 400–1500, `localStorage['termhub.vadEndMs']`) → a 16-bit mono WAV per utterance →
`POST /api/transcribe` → the same decisions a recogniser's *final* result gets (`onHeard` in
`app.js`: pending confirmation, then a wake-word command, then dictation). The capture runs on
`voice.ctx`, the AudioContext the tap already created and resumed **synchronously**; getUserMedia
needs no gesture. The file is deliberately free of termhub so the PA's `/talk` page can load
`/voiceCapture.js` from the same origin instead of keeping its copy.

- **Hold = push-to-talk, tap = hands-free.** `pointerdown` opens the mic at once, recording into a
  manual buffer, so a hold loses nothing to the 300 ms wait. Release after `HOLD_MS` → flush, close
  the mic, transcribe and **send immediately** (a release after silence sends nothing — whisper
  turns silence into "Thank you."). Release sooner → a tap: the buffer is dropped and the same open
  mic turns hands-free, where each VAD end is one upload and the draft goes after
  `SEND_SILENCE_MS` exactly as with Web Speech (a VAD `start` freezes the pending send). The
  click that follows a handled press is swallowed. `#mic-key` has `touch-action: none` and no
  callout, or iOS turns a hold into a text-selection menu.
- **Order.** Uploads go out at once; results are applied in the order spoken (`stt.chain`). A
  deliberate stop (`off`, `taken`) bumps `stt.gen` and late results are dropped.
- **Backgrounding.** `visibilitychange` → hidden releases the mic (a held press is ended and
  sent); visible again → a toast and the strip say *tap 🎤 to resume*. Never reopened without a
  tap — iOS often refuses capture outside a gesture. A mic that delivers no frames for 2.5 s
  (a context still suspended, a capture iOS took away silently) is closed and logged
  (`mic-no-frames`); a track that ends (a call, Siri) is `mic-ended`.
- **Screen Wake Lock** is held while the mic is open and released with it.
- **One tab holds the mic.** `BroadcastChannel('voice-mic')`, message `{type:'claim', owner, app}`:
  opening the mic (either engine) claims it, and every other holder stops and toasts. The PA's talk
  page should post the same claim when it opens its stream (same origin under `/pa/`).
- **Fallback.** `GET /api/transcribe` at load decides; unknown counts as yes. A `503` (no whisper
  here or on a peer) or `404` (an old front) flips to Web Speech with a toast naming the reason,
  and re-asks after a minute. getUserMedia `NotAllowedError` / `NotFoundError` reuse the
  `speechErrors.js` wording for `not-allowed` / `audio-capture`, with the DOM error name.
  `localStorage['termhub.voiceEngine'] = 'browser'` prefers Web Speech outright.
- **Insecure origin**: neither engine exists there; the toast carries the `/api/secure-url`
  address as a link.

**The server** (`lib/transcribe.ts`, front-only, `test/transcribe.test.js` with a fake whisper
speaking the real TCP protocol and a fake peer):

    GET  /api/transcribe[?local=1] -> {available, backend:'local'|'peer'|null, local:{available,host,port}, peer, reason}
    POST /api/transcribe  audio/wav -> 200 {text, ms, backend[, peer]}
                                       400 not a WAV · 413 > 4 MB · 415 not audio/wav · 429 > 40/min
                                       502 whisper said ERROR · 503 {reason:'no-backend'|'busy'} · 504 timeout

Backend, first that works: **(1) local** — voice-dictation's `transcribe_server.py` at
`TERMHUB_TRANSCRIBE_HOST:PORT` (default `127.0.0.1:47821`, falling back to voice-dictation's own
`TRANSCRIBE_HOST/PORT`). Its protocol is *a path*: the WAV is written to a `0600` temp file, the
absolute path sent, half-closed, the text read to EOF, the file removed — so it must run on the same
machine. Reachability is a bare connect (the server answers an empty request with nothing),
cached 10 s, and a local server that vanishes mid-request is re-checked once before trying a peer.
**(2) peer** — a configured peer (`lib/peers.ts` list only, never a URL from the request; narrowed by
`TERMHUB_TRANSCRIBE_PEER`, `off` disables) whose `GET /api/transcribe?local=1` says it has a local
whisper (cached 60 s). The WAV is POSTed there as a program (no Origin, `X-Termhub: 1`,
`audio/wav`, TLS verified against the ts.net name) with `X-Termhub-Transcribe-Hop: 1`, which makes
the peer answer from its local backend only — two machines pointed at each other cannot loop.
**(3) none** — 503 with the reason. Guarded like every mutating route (X-Termhub, non-simple
Content-Type, Host/Origin), plus a RIFF/WAVE check before anything is written, 40 uploads/min
across clients, and 2 in flight with 4 queued (overflow is `503 busy`). `TERMHUB_TRANSCRIBE=off`
turns it all off. Client-log events: `mic-open-failed`, `mic-ended`, `mic-no-frames`,
`transcribe-failed`.

`test/mobile/voice.e2e.js` drives the whole flow on an emulated iPhone (Chromium, fake media
device playing a generated tone burst, a fake whisper) against a throwaway termhub on 7280/7290:
push-to-talk, hands-free, backgrounding, another tab's claim, the 503 fallback, the insecure-origin
link. It is Chromium, not iOS: it proves the logic and the API surface, not Safari's audio session.

### Voice commands (`web/voiceCommands.js` + the command section of `web/app.js`)

An utterance that **begins** with the wake word drives termhub and never reaches the agent;
everything else is dictation, unchanged. Parsing is a separate, pure file precisely so it can be
tested off the browser — `npm test` (`test/voiceCommands.test.js`, no framework, no deps).

**The wake word is `Sputnik`, and that choice is the design.** The first attempt was `termhub`,
which is the worst possible wake word: the recogniser has never heard it, so it guesses, and
differently every time — `term hub`, `turn hub`, `thermo`, `term up`. Catching that needs fuzzy
matching, and fuzzy matching on a seven-letter target is what starts eating ordinary speech.
`Sputnik` is a proper noun already in iOS's vocabulary and in nobody's engineering dictation, so
it is matched **exactly**, against a short curated list of plausible mishearings (`sputnick`,
`spudnik`, `sput nik`, `spot nick`). There is no edit-distance fallback on the wake word on
purpose; with a word this distinctive it buys nothing and costs false positives. Add observed
mishearings to `KNOWN_VARIANTS`; don't reach for fuzziness instead. Change the word itself with
`TERMHUB_WAKE_WORD` — it arrives on the `hello` frame and drives `VoiceCommands.configure()`;
the default and its variants live in exactly one place.

Of the two failure modes only one is expensive, and the whole matcher is biased accordingly:

| | cost |
|---|---|
| **miss** | the user says it again — annoying, visible, recoverable |
| **false fire** | an instruction meant for Claude is swallowed and silently never sent |

Three rules enforce that bias:
1. **Prefix-anchored.** "we launched Sputnik in 1957" is text.
2. **Two tiers.** Clean variants are *strong* and wake termhub even when what follows is
   gibberish (which is then acknowledged and dropped — a half-heard command must never be typed
   at the agent). Variants that could be real speech (`spot nick`) are *weak* and wake it only
   when a recognised command follows.
3. **A leading function word disqualifies the match.** Nobody says "the Sputnik".

**Commands fire on FINAL transcripts only; the send timer is frozen on the INTERIM.** This
asymmetry is the one non-obvious decision here. The send window is 4 s and iOS returns a final
~1.9 s after the last word, so saying "Sputnik, send it" a beat after finishing a sentence can
let the timer expire mid-command — the draft goes, and the command then applies to nothing. So
an interim that opens with the wake word clears the pending timer and sets `voice.commandHold`;
the final either runs a command or falls through to dictation, which re-arms the timer from now.
Acting early on a bad guess is unrecoverable; *pausing* early on a bad guess costs one utterance
of delay. `commandHold` also has a recovery path in `onend`: an utterance that freezes the timer
and then dies without ever producing a final would otherwise strand the draft forever. An
explicit "Sputnik wait" deliberately does *not* set the flag, so that same `onend` can't undo it.

**Destructive commands ask.** `close` (kills the session) and `stop` (sends Escape twice —
Claude Code's cancel — leaving the session alive) name the target out loud and wait for a spoken
yes. `isAffirmative()` is deliberately ungenerous: the cost of a missed yes is saying it again,
the cost of a generous one is a dead Claude session. While a confirmation is open the next final
is consumed as the answer regardless of wake word, `pumpQueue()` refuses to talk over the
question, and `onBusy` won't close the mic under it. It times out after 15 s.

`stop` being an interrupt rather than a kill is a judgement call worth knowing about: if the
user meant "close it" they can say so next, whereas the reverse mistake can't be undone.

**Everything is acknowledged** — a couple of spoken words, or `sendBlip()` for the trivial ones
(*wait*, *scratch that*, *mute*) where speaking would cost more time than the command saved. A
command that silently succeeded is indistinguishable from one that was never heard. `speak()`
takes `{force}` so an acknowledgement, "read that again" and a confirmation question still speak
while announcements are muted. `ackCommand()` must re-open the mic afterwards, because `speak()`
closes it (the echo guard) — and must drain a `waiting` that landed *during* the acknowledgement,
or `pumpQueue()`'s "already playing" guard silently loses it. Both were bugs found by driving the
UI, not by reading it.

Session and directory names are matched loosely (`matchSession()`, which *is* edit-distance based
— unlike the wake word, a title genuinely is mangled), and two close candidates produce a spoken
question rather than a guess. Spoken acknowledgements run titles through `speakableTitle()`: an
untitled claude session takes its name from its whole command line including the spliced-in
`--session-id <uuid>`, and reading forty characters of hex at somebody is not an acknowledgement.

**Typing into an agent prompt and actually submitting it.** `sendInput(t, text + '\r')` does
**not** work, and fails silently in a way short test strings won't show you. Claude Code's TUI
treats a large input burst as a *paste*, so a `\r` inside the same burst lands as a newline in
the prompt box and the text just sits there. Measured against a live `claude` session on this
machine:

| what was sent | result |
|---|---|
| 35 chars + `\r`, one write | submits — which is why this is easy to dismiss |
| 96 chars + `\r`, one write | **not submitted**, still in the box 10 s later |
| 111 chars, then `\r` as a second write in the same tick | **not submitted** — the two writes coalesce into one PTY read |
| 111 chars, then `\r` after **20 ms** | submits |
| …after 50 / 100 / 200 / 400 ms | submits |

So the fix is not a delay so much as making the `\r` arrive in its own PTY read; 20 ms was
already enough to break the coalescing. `typeAndSubmit()` in `web/app.js` uses **200 ms**, 10×
the measured floor. Note which way the risk runs: the hazard is the two writes being *coalesced*,
which network latency (phone → Tailscale → front → sessiond) makes less likely rather than more,
and the 200 ms is applied in the browser so it is a floor on the separation before the second
write is even sent. Ordering is guaranteed regardless — both go down the same WebSocket.

**Secure context.** `SpeechRecognition` and getUserMedia are only exposed to a secure origin, so on the plain
`http://<tailnet-ip>:7000` URL there is no microphone. Playback works there and is left enabled;
voice *input* is disabled with the HTTPS address to switch to shown (a tappable link in the 🎤
toast), and 🎤 falls back to the same text box a browser without speech recognition gets. This is the same constraint
`navigator.clipboard` has (see `execCopyFallback`) — which is why "paste doesn't work on my phone"
and "the mic stopped working" are usually one bug reported twice.

**That address must come from the server, and used not to.** It was built in the browser as
`` `https://${location.hostname}:7443` ``, which is wrong in both halves on the *only* origin that
ever displays it. On plain HTTP `location.hostname` is the raw tailnet IP, and Serve's certificate
covers the MagicDNS name and nothing else, so the URL could not connect — the phone got a dead
address and termhub looked broken rather than unconfigured. The port was equally a guess: it is
whatever `tailscale serve --https=<port>` was given, and it is routinely *not* the front's own port
(this checkout's Linux box publishes `:7443` in front of a front on `:7000`, while the Windows
single-port layout publishes `:7000` in front of `:7000`).

`lib/serveUrl.ts` reads both halves off Serve's own config instead. `tailscale serve status --json`
keys its `Web` map by exactly the `"<magicdns-host>:<port>"` string needed, so the answer is read
off the key rather than reassembled; the match is made on the handler's proxy **port**, host
deliberately ignored, because Serve targets `127.0.0.1` in the Windows layout and the tailnet IP
where the front binds it directly and both are the same front. It answers `null` — never a
constructed guess — when Serve doesn't publish this front or can't be consulted, and the UI then
says the machine has no HTTPS address instead of naming one. The spawn is cached 60 s; the *status*
is cached rather than the resolved URL, so asking about a second port can't be handed the first
port's address. `test/serveUrl.test.js` pins this against real captured output from all three
layouts.

### Voice API

| Method | Path | Body | Response |
|---|---|---|---|
| `GET` | `/api/voice/status` | — | `{tts:{available,engine,voice,voices:[{id,label}]}, wakeWord, summarizer:{available}, sessions:[{id,armed}]}` — `engine` is `'kokoro'`/`'piper'`/`null`; `wakeWord` is `null` unless `TERMHUB_WAKE_WORD` overrides the client default |
| `POST` | `/api/sessions/:id/voice` | `{armed}` | `{ok:true, armed}`; 404 unknown session, 400 arming one whose `canSpeak` is false |
| `GET` | `/api/sessions/:id/voice/summary[?full=1]` | — | `{summary, turnUuid, waiting}` — on demand ("read that again"); empty when `canSpeak` is false, or when the agent hasn't spoken yet. Reads a Claude transcript or opencode's API depending on the session's kind, so the two can never disagree about which message "the last one" is. `?full=1` adds `{text, truncated}`, the assistant's verbatim last turn capped at 3200 chars ("read the last message in full"). Opt-in because the reconnect catch-up hits this route per armed session and doesn't want kilobytes of transcript |
| `POST` | `/api/tts` | `{text, voice?}` | `audio/wav`, `Cache-Control: no-store`; 400 empty/over 4000 chars, 503 if no engine is available or too busy. `voice` must be an id from `voices()` for the active engine — anything with a path separator (piper) or outside `[a-z]{2}_[a-z]+` (kokoro) is refused |

`GET /api/sessions` gains `voiceArmed` and `canSpeak` per session — `canSpeak` is the single answer to "could this session ever announce?" (`Session.canSpeak()`: a `claude`, or an `opencode` termhub gave an API port to), so the browser never re-derives it from `kind`.

`WS /ws/voice` is a page-wide feed (not per session). Server → client:
`{type:'hello', tts:{available,engine,voice,voices}, wakeWord, sessions:[{id,title,armed}]}` on connect, then
`{type:'waiting', sessionId, title, turnUuid, summary}`, `{type:'busy', sessionId}`,
`{type:'armed', sessionId, armed}` and `{type:'session-state', sessionId, state, reason}` (every idle-hub
state change, `working` / `waiting` / `limited`, and `exited`, for any agent session, armed or not:
the page redraws its sidebar on it instead of waiting for its 2 s poll; `lib/idleHub.ts`
`forwardSessionStates`). The page also flips the row's `needs-you` class (gray wash, `styles.css`)
on `waiting`/`limited` straight from that message (`setAgentState` in `web/app.js`, one class
toggle, no fetch), seeded and corrected by the 5 s `/api/idle` snapshot; shells have no state, so
they never tint. Client → server: `{type:'ping'}` → `{type:'pong'}`.
Arming goes over REST, not the socket, so it survives a dropped connection.

**When it stays silent.** No speech engine at all, no `claude` CLI, no transcript, a session whose
`canSpeak` is false (a shell, or an opencode with no API port), or a mid-tool-call turn — all of
these degrade to silence, never to an error. A turn whose text flattens to nothing (a reply that is
only a code block) is announced as such rather than as an empty summary, which the browser couldn't
play. The summariser is shared: an opencode turn goes through the same `claude -p --model haiku`
path a Claude turn does, so **`claude` is still the summariser even for an opencode session** — its
absence costs both of them the summary and falls back to the local markdown reduction.

Claude writes no transcript at all when it thinks it's a child of another Claude session, and
warns about that in its own banner. `lib/session.ts` strips the inherited `CLAUDE_CODE_*`
identity from every PTY termhub spawns, so this can't be caused by how termhub itself was
started; it only shows up for a `claude` launched some other way.

## Agent time & idle tracking (`lib/idleHub.ts`)

Classifies every agent session once a second as working / waiting / limited and logs the
stretches as episodes. Two numbers come out of the same log:

- **Agent time — the headline.** Sum of `ms` over `working` episodes, per session, so
  concurrent agents add up (two at once accrue 2×). Needs no new recording: `working` episodes
  were always logged, so the figure reaches back over the whole log. It replaced idle share as the
  headline because idle was the wrong thing to lead with — a session left open overnight logs
  hours of `waiting` that say nothing about how much got done (this machine: 66 h of agent time
  against 741 h "idle" when the switch was made).
- **Idle time** — how long an agent session sat waiting on the human. Still drives the pushes.

Runs in `sessiond`, once a second, over every `claude`/`opencode` session — armed or not,
attached or not, browser open or not. A tracker in the front would stop counting the moment the tab
closed, which is exactly the case worth catching.

```
lib/idleState.ts  (pure)      classify one session -> working | waiting | limited
lib/idleHub.ts    (sessiond)  episode bookkeeping + escalating push
lib/idleStore.ts               <data dir>/idle/YYYY-MM-DD.jsonl, append-only
lib/notify.ts                  ntfy POST, best-effort
```

**The signals are the voice layer's, reused rather than re-derived.** `isWaitingForInput()` for a
finished Claude turn, the same 12 s PTY-silence rule for a session parked on a question (the
transcript is empty until you answer — see the voice layer above for the measurement), and
opencode's `session.idle` / `question.asked`, which need no heuristic at all. The one thing added
here is `isLimitNotice()` in `lib/claudeTranscript.ts`.

**`limited` exists because a spend limit passes every "the turn finished" test there is.** Claude
Code files its own notices as ordinary `assistant` entries with `model: "<synthetic>"` and
`stop_reason: "stop_sequence"` (`You've hit your org's monthly spend limit · run /usage-credits…`),
so structurally they are indistinguishable from an answer waiting on a reply. Counting them would
charge the user idle minutes for the one pause they cannot fix, so the limit check runs **first**,
gets its own state, and stops the clock. The narrow text test matters: the other common synthetic
entry is `[Request interrupted by user]`, which is a real wait.

**Shells are not tracked.** A shell at its prompt is a tool waiting for you by design; counting it
would make every day look terrible and tell you nothing actionable.

**Pause (`PATCH {paused}`; the sidebar's ⏸ was removed) is the same exclusion, opted into by the user instead of built into the
kind.** `PATCH /api/sessions/:id {paused: true}` sets `session.paused`, and `isTracked()`
(`lib/idleState.ts`) refuses a paused session exactly like it refuses a shell. The one thing that
takes care beyond flipping the flag: a session paused mid-`waiting` must not leave its episode
frozen open, counting nothing further but also never closing — `_tick()`'s cleanup loop (the same
one that closes a dead session's episode) treats "alive but no longer tracked" the same as "gone",
minus the exit push, so pausing flushes the in-flight stretch and unpausing starts a clean one from
that moment rather than resuming the old clock. Deliberately not persisted to the archive or
`sessions.json`: it is a live-monitoring toggle with nothing to mean for a session that isn't
currently running, so a restored session always comes back unpaused.

Agent-time details:

- **Agent time is only as good as turn-end detection, and that needs the transcript.** A
  session whose transcript can't be resolved classifies on PTY silence alone (reason `prompt`
  on every waiting episode is the tell), so every repaint of an idle claude — statusline,
  notification, a resize — logged ~12 s of `working`. The cause found on LAP-US101 was a
  drive-less cwd (`\repos\dev-tools\`, typed on a phone and kept by recents): valid for the
  shell, but `projectDirFor()` encoded it as `-repos-dev-tools-` while claude filed under
  `C--repos-dev-tools`. `resolveCwd()` now `path.resolve`s every cwd.
- **`working` needs positive evidence of a turn in flight; PTY output alone never counts.**
  Claude: the newest transcript entry is your prompt / a tool_result, or an assistant entry
  stopping on a non-asking `tool_use`. No transcript yet (a freshly opened claude printing its
  banner) is `waiting`/`prompt`, and so is a local slash command (`<command-name>/model…`,
  which no model request follows). Current Claude Code writes an explicit `stop_reason` on every
  assistant entry, so `end_turn` is a fact a repaint can't overrule; only `stop_reason: null`
  (older builds' mid-stream fragments) still lets fresh output mean "streaming". opencode:
  `_opencodeBusy`, set by `session.status` (busy) / `step.started`, cleared by `session.idle`
  or a `session.status` of `idle`. The old rule was "working until we see session.idle", so an
  opencode nobody had prompted — or whose API never connected — counted as working indefinitely.
- **`allTime` is cached per day file.** `/api/idle` (polled every 5 s by every open sidebar)
  carries `allTime`, which is a sum over every day file. `idleStore.daySummary()` caches each
  day's rollup keyed on the mtime+size of that file **and the previous day's** (readDay clips
  from it), so a poll re-reads only what changed. Today comes from the live rollup (with open
  episodes), never the file, so it isn't counted twice.
- **Per-session agent time is `activeBase` + `activeSince`**, from `decorate()` — banked
  work from finished stretches plus the start of the one in progress. The sidebar no longer
  renders it (rows are title/rename/close only); it stays in `/api/sessions` for API consumers. Banked time lives in `_worked`, separate from
  `_state`, because ⏸ deletes the `_state` entry and must not zero the clock; it is dropped when
  the session leaves the map. It counts from when this sessiond started tracking the session.

Load-bearing details:

- **Episodes are checkpointed every 5 min.** An open episode lives in memory, so an unexpected
  `sessiond` death would otherwise lose the whole stretch. Continuations carry `cont: true`, and
  `rollup()` excludes them from the **handoff** count — without that, one terminal forgotten for
  half an hour reports six handoffs and flatters the exact number it exists to expose.
- **Episodes are filed by their START day** and `readDay()` also scans the previous day and clips.
  Filing by start keeps the writer a pure append; a writer that split at midnight would need a
  timezone-aware clock it has no other use for.
- **Today's rollup folds in the open in-memory episodes** (`idle.openEpisodes()`). Without that the
  header freezes whenever nothing changes state, which on an idle day is the whole day.
- **Looking at a session suppresses the push, not the clock.** The browser beats
  `POST /api/idle/focus` every 15 s while visible; idle is idle whether or not you're staring at
  it, but a phone that buzzes about the window already on screen trains you to ignore the channel.
- **The notification slot is claimed before the async send**, so a failed post doesn't retry every
  tick and a slow one can't fire twice.
- **The deep link is read off Serve's config**, never constructed — `secureUrlForPort()` against
  `state.json`'s `publishPort`, cached 5 min because it spawns `tailscale`. No address published =
  no `Click` header, and the push still goes.
- **The badge's clock is not in `uiSignature()`.** `idleState` is, `idleMs` isn't:
  `tickIdleBadges()` writes elapsed text in place, because rebuilding the sidebar once a second is
  precisely the churn that signature exists to prevent.
- **An exit push fires only when the PTY itself ends**, and the discriminator is
  `session.lastInputAt` — *your keystrokes*, not PTY output. Typing `/exit` makes the terminal
  chatter exactly like a crash and returns 0 exactly like a clean finish, so neither the output nor
  the exit code can separate "I closed this" from "this died on me". Anything that ended within
  10 s of you typing is treated as yours and stays silent; pressing ✕ (which removes the session
  from the map before it dies) never announces at all.
- **The commoner failure is that the AGENT dies and the shell lives**, and this does not fire for
  it: termhub launches the agent through a shell, so a crashed `claude` drops you back to a prompt
  with the PTY — and the session — still alive. Measured here: killing `claude.exe` left
  `alive: true`; killing the shell produced the exit push. Detecting the first case would mean
  walking the PTY's process tree on every tick (a CIM query per session on Windows) or scraping the
  screen, and neither is worth it, because **the idle push already covers it**: a session whose
  agent is gone stops producing output, is classified `waiting`, and buzzes you at two minutes.
  You then look and see a shell prompt. Don't "fix" this by adding a process walk.
- **`notify.json` is read with the BOM stripped.** PowerShell 5.1's `Out-File -Encoding utf8`
  writes one, `JSON.parse` throws on it, and the failure mode is silent — notifications simply
  never arrive on a machine that looks configured.

**This is a `sessiond`-tier change**: it takes a `restart-sessiond.ps1` (which ends every live
terminal) to activate on a machine already running. The UI half rides the ordinary front swap.

### Several machines (`lib/peers.ts`) — read across, merge in the browser

The fleet is symmetric: every machine measures its own PTYs (only it can), keeps its own log, and
answers for itself. There is no hub and no central store. The dashboard reads the others and
shows them side by side **and summed**: the first card in the strip is **all machines** (today's
and all-time agent time over every machine that answered), and selecting it (`/dashboard#all`)
points every panel at a client-side merge — `fleetApi()` in `web/dashboard.js` fetches each
machine's history through the peer proxy and adds it up. The no-combined-number rule this section
used to state was right for idle share (a blended ratio hides which box was slow) and wrong for
agent time, which is a plain sum and the number the user asked to see globally.

- **Merged session ids are namespaced** `<host|local>:<id>` — ids are per supervisor — and keep
  `rawId`/`host` so a row still links to (or reopens on) the machine it ran on.
- **Fleet peak parallelism is exact for the selected day** (re-swept over the merged episodes) but
  an upper bound on the calendar's day rows, which only have each machine's own peak.
- **An offline machine is missing from the sum, not zero** — the card shows `reporting/total`.

- **The peer list is explicit, and that is measured.** The obvious design — enumerate the tailnet
  and probe everything — was run against the real tailnet here: 14 peers, 4 running termhub, the
  rest colleagues' laptops and an iPhone. On every dashboard load that is ten 2.5 s timeouts to
  re-learn something that changes once a year. So `scan()` is an explicit action that writes
  `peers.json`, and page load only probes what's in it.
- **Probe https:7000, https:7443 AND http:7000.** The first scan of this fleet found *one* machine
  because it tried https only; two more were answering plain HTTP on 7000 (`start-http.ps1` binds
  the tailnet IP itself and turns Serve off) and surfaced as `ECONNRESET` and `EPROTO` — a TLS
  handshake against a server that speaks none. All three forms are live deployments here.
- **Peer data is proxied by the front, not fetched by the browser.** Same origin (no CORS to
  configure on four machines) and it works from a phone that can reach this box. **Only configured
  peers are reachable through it** — the target URL comes from `peers.json`, never from the
  request. A `?url=` parameter there would turn the front into a general-purpose tailnet fetcher,
  which is a much bigger thing than a dashboard.
- **A `.ts.net` name the system resolver can't find is resolved from `tailscale status`**
  (`lookup()` in `lib/peers.ts`, cached 60 s). A machine with `--accept-dns=false` (LAP-US101,
  next to a corporate VPN) gets NXDOMAIN for every MagicDNS name, and the whole strip read
  offline while every peer answered on its tailnet IP. Only the address is substituted; the
  request keeps the name, so TLS still verifies against the ts.net certificate.
- **TLS verification stays on.** `ts.net` certificates are publicly trusted; a peer that fails
  verification is one we should not be reading numbers from.
- **Three peer states, and the middle one needed saying**: offline; online but running a build with
  no tracking (*"no data — update termhub on that machine"*); online with data. Showing the middle
  case as `0m` would read as "no agent ever ran there", which may be the opposite of true.
- Viewing a peer, the session rows link to *that machine's* termhub rather than offering
  **reopen** — the session belongs to its supervisor, and reopening from here would either do
  nothing or spawn it on the wrong box.

### The dashboard (`web/dashboard.*`, served at `/dashboard`)

A second page, not a panel in the hub: it is a reading surface, and the terminal UI is a working
one. `front.js` maps the extensionless `/dashboard` to `dashboard.html` (`PAGES`), so the URL is
worth typing and worth putting in a notification.

It reads `GET /api/idle/history` (every recorded day, rolled up) and
`GET /api/idle/history?day=…&episodes=1` — the raw episodes are **opt-in** because the calendar
and the tiles only want the rollup, and a busy day is a few hundred rows.

- **Agent time is the headline** (ring centre, calendar heat, trend, project bars, session sort).
  The ring's *fill* is still `1 − idle share`, so the idle signal is visible without leading.
  The idle-share streak was removed with the switch; the line under the verdict is now the
  all-time agent time for the selection (machine or fleet).
- **Episodes store the readable session name**, resolved by `label()` at write time — an untitled
  agent session's `title` is its whole command line including the spliced-in `--session-id
  <uuid>`, which identifies nothing to a human reading back a Tuesday (and blew the width of a
  phone notification before it was fixed there too).
- **"Go back to that session" is `POST /api/idle/reopen`, and deliberately not
  `/api/sessions/:id/restore`.** That route reads `sessions.json`, which drops an entry the moment
  the session is killed or restored on top of — so it can only reach back as far as the current
  archive, days rather than weeks, and a calendar you can't act on is decoration. The idle log
  keeps `cwd`, `command` and `agentSessionId` per episode, so `idleStore.findSession()` can answer
  for any session still in the log (bounded to 120 day-files; the answer is nearly always in the
  day you clicked). The archive still wins when it has the entry — it's richer (shell history) and
  going through it keeps the archive consistent. A session with no recorded conversation id
  reopens in the right directory as a *fresh* conversation, and both the response (`resumed:
  false`) and the button's tooltip say so rather than implying the history came back.
- **Reopening mints a new session id**, so the page hands off to `/#session=<new id>`, not the old
  one.
- **The trend and the calendar are drawn from agent time.** Neither judges a day by idle any more;
  idle per handoff and the idle tile carry that.

## The PA proxy (`/pa/*` → the personal assistant)

The personal assistant (`../personal-assistant/`) serves its dashboard on loopback only,
`http://127.0.0.1:7300`, which a phone can't reach. The front reverse-proxies `/pa/*` to it
(`lib/paProxy.ts`), so the PA is one tap away from any termhub tab, phone included, without
publishing a second port through Serve.

- **`TERMHUB_PA_URL`** picks the target; unset means `http://127.0.0.1:7300`, **the empty string
  disables it** (`/pa/*` then answers 404 `{error: 'PA proxy disabled …'}`), and an unparseable
  value disables it too rather than guessing. Read once, when the front starts — changing it takes
  a front restart, not a sessiond one.
- **The `/pa` prefix is stripped**: `/pa/api/state?x` reaches the PA as `/api/state?x`. The PA's
  page uses relative URLs (`api/...`) so it works under the prefix, which is why **`/pa` redirects
  to `/pa/`** — without the trailing slash `api/state` would resolve to termhub's `/api/state`. A
  path-absolute `Location` from the PA is rewritten to stay under `/pa/`.
- **`Host` is rewritten to the target's `host:port`.** The PA dashboard refuses any non-loopback
  Host — its guard against DNS rebinding — and that check has to keep working for direct access.
  Rewriting here is the right side to fix it on: the front *is* a loopback client of the PA.
- **Every other header passes through, `X-PA` included.** The PA refuses a POST without `X-PA: 1`;
  that guard still holds through termhub because the front answers no CORS preflight, so a page on
  another origin can't attach a custom header to a request at this origin either.
- **The PA's own Host check is the front's job here.** Rewriting `Host` to loopback means the PA
  can no longer see a DNS-rebound name, so the front checks `Host` (and a present `Origin`) on
  every `/pa` and `/pa/*` request *before* proxying it — the same rule as `/api/*`, see *Security
  notes*. `X-Termhub` is not required on `/pa/*`; `X-PA` already does that job.
- **Down is fast and readable.** Connection refused (the normal "PA isn't running") answers at once;
  a port that accepts nothing hits a 5 s connect timeout. Either way: **502**, as a small "PA not
  running" HTML page for a browser navigation (`Accept: text/html`) and JSON `{error}` for anything
  else. There is deliberately **no response timeout** — some PA actions run a model for minutes,
  and a proxy that cuts them off turns a slow answer into a lost one.
- No websockets: the PA dashboard doesn't use any, and the upgrade handler still only accepts
  `/ws/term/*` and `/ws/voice`.

**Trust model.** termhub has no authentication: anyone who can reach the front on the tailnet
already gets full shells on the machine as the user — and from a shell, `curl 127.0.0.1:7300`
reaches the PA anyway. So exposing the PA dashboard through the front gives nobody a capability
they didn't already have; it only saves a step. The converse is the point to remember: **the PA's
loopback-only binding is not what protects it from the tailnet — termhub's reachability is the
boundary**, the same boundary that protects the shells (see *Security notes*). Anything that would
widen who can reach termhub (`TERMHUB_BIND=0.0.0.0`, Funnel instead of Serve) widens who can reach
the PA by the same amount. If the PA ever needs a stricter boundary than termhub's, set
`TERMHUB_PA_URL=` on that machine.

**In the hub, the PA is reached only through the shared navigation** (Ask, Plan, Build, Map: see *One look with the PA* below). The hub used to carry its own `PA ↗` / `PA chat`
buttons; the navigation made them redundant and they are gone. The PA chat session is still a termhub session
like any other, and the PA's Talk page still opens it through `POST /pa/api/chat/open`.

The PA side documents its half (relative URLs, `POST /api/chat/open`) in
`personal-assistant/AGENT.md`. Covered by `test/paProxy.test.js` (fake PA on an ephemeral port).

## One look with the PA (`web/theme.css`, `web/nav.js`) and the focus view

termhub is layer 3 of four that read as one assistant: the PA's voice page (`/pa/talk`), its
dashboard (`/pa/`), this hub, and one session full-window. All four load the same design system
and the same layer switcher.

- **`web/theme.css` and `web/nav.js` are copies.** The canonical files are
  `../personal-assistant/src/dashboard/theme.css` and `nav.js`; termhub keeps copies so it looks
  and works the same where the PA isn't installed. `test/theme.test.js` (runs in `npm test` like every other test file)
  fails when a copy drifts, and `npm run sync-theme` copies the canonical ones over. Edit the PA's
  copy, never this one. The test skips when `../personal-assistant` is absent.
- **`styles.css` keeps its own variable names** (`--bg`, `--bg-2`, `--fg`, `--accent`, …) as
  aliases onto the tokens, so no rule had to change shape. Colours live only in theme.css; light
  and dark follow the OS until the switcher's toggle pins one (`<html data-theme>`, localStorage
  `jarvis.theme`). **The terminal is always dark**: `#terminals` and xterm's background, text and
  cursor come from the plain `--term-*` tokens (`themeToken()` at the top of `app.js`), because
  Claude Code and opencode pick their colours for a dark background.
- **No header bar.** nav.js puts a small » toggle in the top-left corner of every page and the
  navigation (`Ask · Plan · Build · Run · Meter · Map`, names in one array, `DESTS`; ids keep the
  older names) at the top of the page's panel (`[data-jside-nav]` here). termhub's index is
  Run (`data-layer="termhub"`, also served at `/run`); `/dashboard` (also `/meter`) is Meter, the
  agent-time page (`data-layer="agenttime"`), which
  has no panel of its own, so nav.js gives it one with the navigation only.
- **Switching does not load a page.** The page you opened is the shell; nav.js opens every other
  destination in a kept-alive iframe over it (`.jx-frames`; hidden ones use `visibility`, so a
  terminal under them never resizes) and switches by show/hide. On termhub every frame is
  same-origin (the PA through `/pa/`). The front sends `Content-Security-Policy: frame-ancestors
  'self' <PA origin>` on its HTML (`frameAncestors()` in `front.js`), so only termhub itself and
  the PA's own pages (whose shell hosts Run and Meter cross-origin on loopback) can
  frame it. Inside a frame termhub's API calls are still same-origin to termhub, so the CSRF and
  Origin guards are unchanged. The URL is the shell's plus `?jx=<id>`; Back/Forward walk it.
- **The sidebar is the settings panel** (`#sidebar[data-jside]`): closed by default, opened by the
  corner toggle. nav.js owns the state
  (`<html data-settings="open|closed">`, localStorage `jarvis.settings.sessions`, remembered on
  wide screens only) and fires `jarvis:settings` on each change. On a desktop CSS alone slides
  the sidebar (`--sidebar-w` = theme.css `--jside-w`) and hides the key bar while it is closed;
  `app.js` only refits the terminal. On a phone the same toggle opens the drawer:
  `openDrawer()`/`closeDrawer()` and the `jarvis:settings` listener keep `body.drawer-open` and
  nav.js's state in step, whichever side moved first (toggle, ☰, swipe, scrim, a picked session).
  **On a phone the drawer has a second door, ☰ at the left of the key bar** (`#menu-key`, phone
  only): the key bar is pinned to the visual viewport, while the » toggle and the drawer are
  `position: fixed` to the layout viewport, which iOS pans away while the keyboard is up ("I can't
  open the sidebar on my iPhone"). `syncViewportHeight()` also sets `--vvtop` (the pan) so the toggle
  and drawer follow what is visible, puts a pan iOS leaves behind after the keyboard closes back to
  0, and opening the drawer blurs the terminal so the keyboard drops.
  **Alt+1..6** switches from anywhere; the listener is capture-phase on `window` (in a frame it
  forwards to the shell), so it fires before xterm's textarea and the terminal never sees those
  keys. Ask, Plan, Build and Map are the PA's (`/pa/talk`, `/pa/`, `/pa/factory`, `/pa/architecture`):
  nav.js asks `GET /pa/api/chat/session` on load and on tab focus, and dims them (`is-off`) when
  that fails: no PA, no working buttons.
- **`/?focus=<id>`** is a deep link into Sessions, not a layer of its own: `body.focus` hides the
  corner toggle, sidebar, drawer and the desktop key bar, so what is left is the terminal (plus the key bar
  on a phone, which you can't type a Claude prompt without). `openDeepLink()` opens the session from
  `?focus=` as it does from `#session=`; the query is not cleared, so a reload stays focused. The
  switcher becomes a small tab in the top-right corner showing only "Run" (whose link goes
  back to the hub with that session open), opening on hover, keyboard focus or a tap, and always
  drawn in night colours since a terminal is under it. Links to one session (the PA's cards, a
  factory run) use `/?focus=<id>#session=<id>`; the hash makes an older front still open it.

## Claude transcripts, read-only (`lib/transcripts.ts`)

The personal assistant ingests your Claude Code sessions as evidence of work done. Its own
machine's it reads from disk; a run dispatched to *another* machine leaves its transcript on that
machine, and termhub is the one thing reachable there. So the **front** serves the files under
`~/.claude/projects/` and nothing else. The front, not sessiond: an update swaps only the front
and never restarts sessiond, so a route there would reach a machine only once every terminal on it
was killed.

| Method | Path | Response |
|---|---|---|
| `GET` | `/api/claude/transcripts?since=<ms>&limit=<n>` | `{machine, transcripts:[{id, project, file, mtimeMs, size}]}`, newest first. `since` is exclusive; `limit` defaults to 100, capped at 500 |
| `GET` | `/api/claude/transcript?id=<project>/<file>.jsonl` | the file verbatim, `application/x-ndjson`, `X-Transcript-Mtime`; 400 a malformed id, 403 a path that resolves outside the projects directory, 404 none, 413 over 64 MB |

- **Read-only, and only that directory.** There is no write route. An id is exactly two segments
  matched against narrow patterns (`[A-Za-z0-9._-]`, the file ending `.jsonl`), *and* the real
  path is resolved and must still be inside the real projects directory, so a project folder that
  is a junction or symlink to somewhere else is refused rather than followed.
- **Top level of each project only.** Subagent conversations (`<session>/subagents/*.jsonl`) are
  not listed, for the same reason `lib/claudeTranscript.ts` never recurses: nobody typed into them.
- **No snapshot.** A live session can append while the file streams; the reader already tolerates a
  half-written last line, and `Content-Length` is the size at the moment of the request.
- It is a GET under `/api/*`, so the front proxies it like everything else, and an older termhub
  answers 404 `not found` — which the PA reports as "termhub on X is too old", fixed by updating
  that machine.

Covered by `test/transcripts.test.js` (temp directory; traversal, absolute paths, junction escape).

## Running a command (`POST /api/exec`, `lib/exec.ts`)

Until this existed the only way to make a machine do something through termhub was to open a
session and **type at a shell**, then guess from the screen whether it worked. The personal
assistant set up dispatched runs on other machines that way, and a typed `git worktree add` that
had failed looked exactly like one still running. `/api/exec` runs one command and answers with
its outcome:

```
POST /api/exec
Content-Type: application/json
X-Termhub: 1
{"argv":["git","-C","/home/k/repos/x","status","--porcelain"], "cwd":"/home/k", "timeoutMs":60000,
 "maxOutputBytes":1048576, "stdin":"…optional…", "env":{"GIT_TERMINAL_PROMPT":"0"}}

200 {"code":0, "signal":null, "stdout":"…", "stderr":"", "timedOut":false,
     "truncated":{"stdout":false,"stderr":false}, "durationMs":41}
```

- **argv is an array and never reaches a shell** (`spawn(argv[0], argv.slice(1), {shell:false})`).
  Nothing in it is expanded, globbed or split. A caller that wants a shell names one in `argv[0]`
  (`["sh","-c","…","sh","$1-value"]`, `["powershell","-NoProfile","-Command","…"]`) and owns
  the quoting. On Windows that includes `.cmd`/`.bat` files, which Node refuses to spawn without a
  shell since the 2024 batch-file fix — run the `.exe`, or `cmd.exe /d /c` on purpose.
- **cwd** must be an absolute path to an existing directory; omitted, it is the home directory.
- **timeoutMs** defaults to 60 s and is clamped to 30 min. On expiry the **process group** is
  killed (POSIX: the child is spawned `detached` so it leads a group, then `kill(-pid, SIGKILL)`;
  Windows: `taskkill /T /F`), so a `git` waiting on an `ssh` child doesn't outlive its deadline.
  The answer is then `{code:null, timedOut:true, error:"timed out after …"}`. A client that hangs
  up kills the run too.
- **Output** is capped per stream (`maxOutputBytes`, default 1 MB, at most 16 MB); past the cap it is
  drained and dropped and `truncated.<stream>` is `true`. Decoded as UTF-8.
- **stdin** is an optional string written and then closed — how a caller writes a file (or feeds a
  brief) without putting its content on a command line. With no `stdin`, stdin is closed at once,
  so a program that prompts (git asking for credentials) reads EOF rather than hanging.
- **env** is merged over the front's own environment; names must be `[A-Za-z_][A-Za-z0-9_]*`.
- A program that doesn't exist, or a cwd that isn't a directory, is still a **200** with
  `code:null` and `error` (`ENOENT: spawn … ENOENT`). Non-2xx means the request itself was refused:
  400 malformed body, 403/415 the guard below, 405 not a POST, 413 body over 4 MB, 429 more than 8
  already running.
- The front logs one line per run — the program's basename, cwd, outcome and duration. Never argv
  or output: either can hold anything.

**Front, not sessiond**, for the reason transcripts are: an update swaps the front and never
restarts sessiond, so a sessiond route would reach a machine only once every terminal there was
killed. Nothing here needs to outlive a front — a run is bounded and its caller is waiting on the
response. The cost: a front swapped mid-run kills that run (an `exit` hook kills the groups it
started), and the caller sees a dropped connection. A run that has to survive updates is a
session, not an exec.

**The guard (`lib/requestGuard.ts`).** It adds no capability — anyone who can reach termhub can
open a shell and run the same thing. What it must not add is a way in for a *browser* that is
being steered by someone who can't reach termhub. Every state-changing route has the general
form of this guard (see *Security notes*); this route is the strict form, because only programs
call it:

| Threat | Check |
|---|---|
| CSRF — a page on another origin POSTs here from your browser | `Content-Type: application/json` **and** `X-Termhub: 1` are required, and either one forces a CORS preflight. termhub answers no preflight (`OPTIONS` gets a 405 with no CORS headers). A foreign `Origin` (including `null`) is refused outright |
| DNS rebinding — a page re-points its own name at your tailnet IP and becomes same-origin | `Host` must name this machine, by exact match: loopback, any IP literal (rebinding needs a name), this machine's hostname or `TERMHUB_MACHINE` (full or first label), this machine's **own** MagicDNS name (`tailscale status --json` → `Self.DNSName`, learned at startup and re-checked, rate-limited, when an unknown `.ts.net` name arrives), or a name in `TERMHUB_ALLOWED_HOSTS`. Any other `*.ts.net` name is refused — a suffix match let every MagicDNS/Funnel name, other tailnets included, through |

Reaching termhub by some other DNS name (a custom tailnet domain, a `/etc/hosts` alias) answers
403 `Host "…" is not this machine` — on every `/api/*`, `/pa/*` and websocket request, not only
this one, so the UI loads but cannot list sessions — until that name is added to
`TERMHUB_ALLOWED_HOSTS` (set it for both tiers).

**The body is read before a slot is taken.** The body is capped at 4 MB (413, as soon as it is
crossed) and must arrive within 10 s (`BODY_TIMEOUT_MS`, 408); both close the connection. Only a
fully read, valid body takes one of the `MAX_CONCURRENT` (8) slots, so clients that open requests
and never finish their bodies cannot lock the route for everyone with 429s.

Covered by `test/exec.test.js` (through a real front: argv verbatim with shell metacharacters,
exit code/stderr/stdin/env, missing program, output cap, a grandchild killed with its group on
timeout, every refusal, stalled bodies holding no slot and getting 408). An older termhub answers **404** on the route, which the personal
assistant reports as "termhub on X is too old — update it".

## Restarting the machine (⏻, `/api/machine/power`, `lib/machinePower.ts`)

The ⏻ button at the right of the sidebar footer opens a panel. You type the machine's name to
confirm (the server checks it too), then pick:

- **Restart**: `systemctl --no-ask-password reboot`, and `sudo -n systemctl reboot` if that is
  refused, each given 20 s. If systemctl **hangs**, that is the wedged-box case, so it goes
  straight to force. If systemd accepts and the machine is still up 2 minutes later, it also
  forces it.
- **Force restart**: Alt+SysRq **S** (sync), **U** (remount read-only), **B** (reboot), typed
  as key events into every keyboard whose handlers include `sysrq` (`/proc/bus/input/devices`).
  The `input` group may write to `/dev/input/event*`, and the kernel's sysrq handler acts on
  injected events like real keys. So it needs no root and no sudo, and it doesn't depend on
  systemd or a filesystem write. `kernel.sysrq` must be `1` or include bit 128; Ubuntu's
  default is 176. As root it writes `/proc/sysrq-trigger` instead. The last resort is `sudo -n`
  writing the trigger, last because sudo itself can hang (below).

`GET /api/machine/power` reports what the force path can use: the mask, the keyboards and
whether they're writable, root. It also returns `last`, the steps of the latest attempt. The
panel shows both, and after a restart request it polls `/api/version` until the machine goes
quiet and answers again, then reloads. One attempt at a time (409). Windows uses
`shutdown /r /t 5`, or `/r /f /t 0` when forced. Other platforms get 501. The route is in
the front because the front is the tier most likely to still answer.

**Why (2026-12-02):** a kernel Oops in ext4's extent cache, reached through kswapd memory
reclaim on the unofficial mainline 6.12.63 kernel, left k-911-x17 half alive for 3 hours:

- Tasks died holding locks, and the network lock (rtnl) got stuck.
- sshd, `sudo` (it lists network interfaces), Docker/runc, NetworkManager and
  `systemctl reboot` all hung in D state.
- termhub's shells still worked, and Alt+SysRq typed through `/dev/input/event4` rebooted it.

Setup a machine needs for the force path: `usermod -aG input <termhub user>`, then log in
again.

Covered by `test/machinePower.test.js`, which runs against a fake system and never reboots:
the input_event encoding, keyboard selection, mask handling, the escalation order (a hung
systemctl goes straight to keys), the Windows commands, one attempt at a time, and every
refusal the route gives.

## Versioning & tagging

The version shown under the **⟳ Update** button (and in the update panel) is `git describe
--tags --always --dirty`, computed by `lib/update.ts` and returned in `/api/update/check` as
`version`. So a release is just an annotated tag:

```bash
# bump package.json "version" to match, commit, then tag that commit:
git tag -a v0.3.0 -m "termhub v0.3.0"
git push --follow-tags        # or: git push && git push --tags
```

On a tagged commit the UI shows `v0.3.0`; commits past the tag show `v0.3.0-<n>-g<sha>`, and an
uncommitted tree shows a `-dirty` suffix — so the displayed string always tells you exactly what
that machine is running. Use `vMAJOR.MINOR.PATCH` (semver): patch for fixes, minor for additive
features, major for breaking changes. Keep `package.json`'s `version` in step with the latest tag.

## Linux service management

```bash
systemctl --user status termhub
systemctl --user restart termhub         # drops every view; the shells survive in ptyd
journalctl --user -u termhub -f          # live logs

# the watchdog (see "Staying up" above)
systemctl --user list-timers termhub-watchdog.timer
systemctl --user start termhub-watchdog.service    # run one cycle now
journalctl --user -u termhub-watchdog -n 50
bash watchdog/watchdog.sh --probe                 # full diagnosis, changes nothing
bash watchdog/watchdog.sh --test-claude           # is escalation armed?
bash watchdog/install-watchdog.sh --ensure        # repair the timer install

# edit env (port / bind / machine name):
systemctl --user edit termhub            # add: [Service]\nEnvironment=TERMHUB_BIND=100.x.y.z
systemctl --user daemon-reload && systemctl --user restart termhub
```

Keep it running after logout (servers/headless): `sudo loginctl enable-linger "$USER"`.

The installer also auto-removes units from the older two-process layout
(`termhub-agent.service` / `termhub-hub.service`) if they exist.

## Windows task management

The `Termhub` scheduled task runs `windows\start.ps1` at logon, which ensures `sessiond` is up,
starts the active `front`, and (re-)publishes it via Tailscale Serve. It's idempotent — re-running
`start.ps1` reuses a live `sessiond`/`front` instead of restarting it. On a **plain-HTTP** machine
the task runs `start-http.ps1 -Port <port>` instead, which is equally correct — `Test-TermhubTask`
accepts either, and used to warn about the second one on every start and update while pointing at
"fixes" that would have moved the machine to single-port mode.

**Verify that's what the task actually does** — a machine installed before the two-tier split has a
task that still runs `node server.js`, which squats the publish port and shadows `sessiond` at every
logon (see "The publish port belongs to Tailscale Serve"). `Test-TermhubTask` warns about it on
every start/update; `install.ps1` fixes it.

```powershell
Get-ScheduledTask Termhub | Get-ScheduledTaskInfo
(Get-ScheduledTask Termhub).Actions | Format-List Execute,Arguments  # start.ps1 or start-http.ps1
Start-ScheduledTask Termhub              # = run start.ps1 (boots both tiers, idempotent)
Stop-ScheduledTask  Termhub
.\windows\update.ps1                     # safe blue-green update (run from any terminal)
.\windows\start.ps1                      # bring tiers up / re-publish by hand
.\windows\restart-front.ps1              # reload front.js / web assets; terminals survive
.\windows\restart-sessiond.ps1           # adopts the terminals ptyd holds; for sessiond-side changes
```

Stopping the task does **not** stop the running `node` processes (they're detached); kill them by
pid (see `sessiond.pid` / `front-<port>.pid` in the data dir) or by command line. To see errors,
read `logs\<tier>.{out,err}.log` in the data dir, or run `node sessiond.js` / `node front.js` in a
console manually. The installer removes old `TermhubAgent` / `TermhubHub` tasks if present.

The Windows installer binds termhub to loopback (`TERMHUB_BIND=127.0.0.1`, set via `setx`) and
publishes it with Tailscale Serve. Manage the published endpoint with:

```powershell
tailscale serve status
tailscale serve --https=7000 off        # stop publishing
```

Non-admin installs use a hidden Startup-folder launcher instead of a task; the installer writes
it with the absolute project path baked in (a path resolved relative to the .vbs breaks once the
file is copied into the Startup folder).

## ptyd build prerequisites

ptyd is a Rust binary (`node scripts/build.js --only ptyd` from the repo root, or
`cargo build --release` in `ptyd/`). The installers and update scripts build and install it
(`windows/ptyd.ps1 -Ensure`, `linux/ptyd-unit.sh --ensure`) and do not restart a copy that is
already answering.

- **Linux:** a C toolchain for cargo's linker (`build-essential` or the distro equivalent) and
  rustup.
- **Windows:** **Visual Studio Build Tools** with the *Desktop development with C++* workload
  (cargo's linker) and rustup. cargo is at `%USERPROFILE%\.cargo\bin`; the update looks on PATH.

node-pty was the previous host and is retired (Exit 5). Its Windows build workarounds
(`GetCommitHash.bat`, Spectre `MSB8040`) are history; nothing in this tree compiles that addon.

## One PTY, several screens

The same session is routinely open on a laptop and a phone at once, and a PTY has exactly one size.
It used to be set by whichever browser fitted last: every refit pushed a resize, so opening the
phone shrank the PTY to ~54 columns while the laptop went on drawing 160 (it never re-sent its
size, because its own pane hadn't changed), and Claude Code / vim / opencode — which position
everything absolutely — came out mangled on whichever screen didn't match. Measured with a
two-browser Playwright run before the fix: phone opens → PTY 54×39, laptop still rendering 162×53,
and clicking the laptop changed nothing.

**One screen owns the size: the one last used** (tmux's `window-size latest`). "Used" is opening
or switching to the session, a pointerdown on the terminal, typing (any `sendInput` within 1.5 s of
a real gesture — key bar, Paste and 🎤 included), the window gaining focus, or the tab becoming
visible (phone unlocked). Only the owner sends `resize`. `sessiond` (`Session.resize(cols, rows,
by)`) records the claimant and broadcasts `{type:'size', cols, rows, owner}` to every socket; a
same-size claim moves ownership without touching the PTY. Everyone else renders at the owner's
size — shrinking the font (to a 5px floor) when it's bigger than their pane — with a **Fit here**
pill bottom-left that claims it for this screen. When the owner's socket closes, `sessiond`
broadcasts `owner: null` and whichever screen is in front takes the size straight back.

Two things a passive screen does differently, both measured:

- **It drops to xterm's DOM renderer.** Told to change font size, the WebGL renderer kept painting
  the old glyph size into the resized canvas (blank in one run, a blurry 3× crop in the next); the
  DOM renderer was right every time. WebGL comes back on claim — and `claim()` restores the
  owner's font and renderer *before* measuring, because cell width differs between the two and
  measuring the passive one sized the PTY ~10% narrow (144 instead of 162 columns).
- **It doesn't answer terminal queries.** xterm emits its replies (cursor position, device
  attributes) through `onData`; with another screen owning the size, those are dropped unless a
  real gesture just happened, so the app hears one answer, from the screen it's drawing for.

**Attach is a snapshot, not a replay.** Raw bytes were produced at whatever size the PTY had at the
time, so replaying a laptop's Claude session into a phone put characters in the wrong places, and
nothing on the receiving end could know which bytes belonged to which width. `lib/screenMirror.ts`
feeds the same stream into an `@xterm/headless` terminal that lives through every resize as it
happens (resizes are queued *into* the write stream, so earlier output is parsed at the old width),
and `@xterm/addon-serialize` turns it into one screen at the current size — also far less for a
phone to parse than up to 2 MB of redraws. `Session.attach()` queues live output for a socket until
its snapshot is sent, so nothing is lost or doubled in between (`test/screen.test.js`). Known
limitation (addon-serialize 0.13): a wrapped row that *starts* with never-written cells is
serialized as a cursor-forward from the pending-wrap position, which lands on the wrong row. It
needs a cursor-positioned gap exactly on a wrap boundary after a shrink, and the TUI repaints on the
resize anyway.

**This is a `sessiond`-tier change** for the snapshot and the `size` broadcast: they arrive with the
next `sessiond` restart (reboot, or `restart-sessiond.ps1`). Until then the new browser code runs
in `legacy` mode against the old `sessiond` — no `you` in the replay — and still claims on every
interaction above, so switching devices and touching the screen fixes the size; it just can't tell
the *other* screen to follow until that one is touched too. If `@xterm/headless` is missing on a
host, the mirror falls back to the old raw ring buffer (`screen: 'raw'` in the replay) rather than
taking `sessiond` down.

## Hidden terminals stop streaming (and output is coalesced)

Measured: output arrives as ~100-byte reads, 1000+ messages/s under load, and with five or six
Claude Code sessions open the browser's main thread (one `term.write()` per message, per terminal,
shown or not) was the bottleneck. Three changes, in `web/app.js` unless noted:

- **Detach hidden terminals.** There is one terminal pane on screen at a time (no split layout), so
  *visible* = the active terminal in a page whose `document.visibilityState` is `visible`
  (`web/termVisibility.js`). Anything else is detached **15 s** after it stops being visible
  (`HIDDEN_DETACH_MS`; a quick tab flip never closes anything): `detachSocket()` closes the WebSocket
  (code 1000), sets `t.detached`, and clears `replayed`/`isOwner`/`owner`/`clientId`. Showing it
  (`setActive`, `visibilitychange`, `claim`, input, voice) calls `attachSocket()`, which reconnects and
  is repainted by the normal `replay` snapshot; the snapshot is written as `ESC c` + data so a reattach
  swaps stale screen for new in one parse (no blank frame). Cost: scrollback beyond what sessiond's
  mirror keeps is gone after a reattach, and the xterm instance keeps its stale picture until the
  snapshot lands (a few ms). Sidebar working/waiting/idle state is unaffected: it is fed by the
  `/api/sessions` and `/api/idle` polls and the `/ws/voice` feed, never by the terminal socket.
- **Size ownership across a detach.** Closing the socket frees the size exactly as closing a tab does
  (`Session.attach().detach` broadcasts `owner: null`); coming back to the front queues a claim
  (`wantClaim`) that runs when the snapshot lands. A detached terminal never claims on its own: `claim()`
  only reattaches when the terminal is in front.
- **Input and voice reattach on demand.** `sendInput()` on a detached (or still-connecting) terminal
  queues the data in `t.pendingInput`, reattaches, and flushes on `onopen`; `ensureTerminal()` (voice
  replies to a session that isn't open or is detached) does the same, and the next hide timer then
  detaches it again. Late events from a socket that has been detached or replaced are ignored
  (`t.ws !== ws`).
- **WebGL only for the terminal in front.** `useGpu(t, true)` is a no-op unless `t` is the active
  terminal; `setActive` and `detachSocket` call `useGpu(t, false)`, so hidden terminals release their GPU
  context at once and `claim()` → `clearPassive()` takes one back on show. Scrollback is 5000 lines
  (was 10000).
- **Server-side coalescing.** `Session._broadcast` pushes `output` through a per-client
  `OutputCoalescer` and sends every other message type via `sendOther()` (flush first). A client that
  is not yet `ready` (snapshot not sent) still gets its raw ordered `queue`, so replay semantics are
  untouched. `test/outputCoalescer.test.js` pins the timing on a fake clock. **This is a
  `sessiond`-tier change**: it arrives with the next sessiond restart; an old sessiond still works with
  the new browser (just uncoalesced).

### Perf overlay

`?perf=1` in the URL, or **Ctrl+Alt+Shift+P** to toggle (`web/termPerf.js`). Per terminal, over the
last second: output chars/s and messages/s received, average and max `term.write` completion time
(includes queueing behind earlier writes), and its state (`front`, `live`, `detached`, `conn`); page-wide,
`longtask` count and ms (per second and total). Nothing runs while it is off: `app.js` checks
`TermPerf.on` before touching it and the module creates no timer, observer or DOM until enabled.
Safari has no `longtask` entries, so that line stays 0 there.

## Mobile notes

### Measuring it instead of guessing (`test/mobile/`)

Every mobile bug here arrived as prose — "scrolling is weird", "the input bar disappears" — and a
guess costs a round-trip to a real phone to disprove. `test/mobile/probe.js` drives the *real* UI in
a phone-shaped browser and prints geometry, scroll state, renderer and reachability; full docs and
the honest list of what it cannot see are in [test/mobile/README.md](./test/mobile/README.md).
Playwright is deliberately **not** a dependency (termhub ships to phones and Windows boxes);
`TERMHUB_PLAYWRIGHT=<path>` points at one installed anywhere.

It settled two things no amount of reading would have:

- **With the WebGL renderer there is no text in the DOM.** `.xterm-screen` holds two `<canvas>`
  elements and nothing else, `.xterm-viewport` scrolls an empty `.xterm-scroll-area` spacer, and
  `user-select` is `none` on both. So native long-press selection cannot ever work in place, on any
  browser — "I can't copy from the terminal on my phone" is structural, not a CSS oversight.
- **Claude Code looks like a full-screen TUI and is not one.** Measured against a live session, it
  stays on the **normal buffer** and **explicitly disables** mouse tracking (`?1000l ?1002l ?1003l
  ?1006l`); opencode does the opposite (`?1049h`, `?1003h`, `?1006h`). So the wheel-forwarding path
  termhub built for full-screen apps was never active in a Claude session, which is how "scrolling
  is broken in Claude" and "scrolling is fine in vim" were both true.

| | alternate screen | mouse tracking | a drag must |
|---|---|---|---|
| **Claude Code** | no — normal buffer | none | scroll xterm's own scrollback |
| **opencode** | yes (`?1049h`) | `?1003h` + `?1006h` | be forwarded as SGR wheel |
| plain shell | no | none | scroll xterm's own scrollback |

`window.__termhub` at the end of `web/app.js` is the handle it drives the page through — the same
instinct as `?voicedebug=1`, which exists because a phone has no console.

- The on-screen key bar sends real escape sequences: `Esc` (`\x1b`), `Tab` (`\t`), arrows
  (`\x1b[A/B/C/D`), `^C` (`\x03`). The sticky **Ctrl** key arms a modifier applied to the next
  letter you type (e.g. `Ctrl` then `d` → `\x04`).
- Inputs use a 16px font so iOS Safari doesn't zoom on focus.
- The terminal refits on focus, `orientationchange`, and `visualViewport` resize (soft
  keyboard show/hide) — if this screen owns the size; otherwise it re-shrinks to fit (see
  *One PTY, several screens*).
- The voice strip sits directly above the key bar so the undo window's **Cancel** button lands
  under your thumb — the only reason to look at that strip in a hurry is to stop a send.
- The voice strip is a pop-up, not a permanent bar: it shows while something is live (listening,
  speaking, a draft, a confirmation, transcribing) or while a line or non-resting status is fresh,
  and `scheduleLineFade()` clears that after 6–20 s (a third of a second per word). An armed
  session alone no longer keeps it up, so "N sessions armed — audio is locked" only appears when
  an announcement actually arrives before the tap. "No speech synthesis on this machine" is a
  one-off toast.
- Add the tab to your home screen for an app-like, full-screen experience. The icon is an inline
  SVG data URI (`rel=icon` plus `apple-touch-icon`) rather than a file: it costs no extra
  request, can't 404 behind the front's static handler, and needs nothing added to the deploy.
  Without one the browser draws its generic globe.
  `/manifest.webmanifest` is built by the front per request (`manifest()` in `front.js`) so it can
  carry the machine's name — a static file would put several identical "termhub" icons on an
  Android home screen, the problem `setPageTitle()` already solves for tabs. It is what makes
  Android's *Add to Home screen* open standalone (no URL bar); `/icon.svg` is its icon. iOS reads the
  `apple-mobile-web-app-*` metas instead. `theme-color` and the `black` status-bar style keep the
  browser chrome dark; `black-translucent` would draw the page under the status bar.
- **Swipe in from the left edge** (first 24px) to open the session drawer, swipe it left to close
  (`wireDrawerSwipe` in `app.js`). Capture-phase listeners, because the terminal's touch-scroll
  handler stops propagation; a gesture that turns out vertical is let go as a scroll. In a Safari
  *tab* iOS's own back-swipe owns the edge; as a home-screen app nothing else claims it.

### The key bar: keys scroll, tools don't

`#keybar-keys` (Esc, Ctrl, Tab, arrows, ^C) scrolls sideways, with a faded right edge so it reads
as a row that continues rather than a row that ends. `#keybar-tools` (**⌨ Copy Paste 🎤 📎**) is
pinned and never scrolls, because each of those is the *only* way to do its job on iOS and a
control you have to go looking for is no fix for the thing it does.

**⌨ used to be the last child of the scrolling group**, i.e. off the right-hand edge of every
phone — the one control whose whole purpose is "give me the keyboard back". That is what "the text
input bar isn't there and I can't scroll to it" was. `probe.js` checks reachability by clipping
against every scrollable ancestor, not just the window, so this specific mistake can't come back
quietly; it currently reports the arrows and `^C` as unreachable, which is true and intended.

The tools are deliberately compact (34px, 12px text): five of them at full key width leaves the
scroller too narrow to show even `Esc`, and the arrows are what you cycle a Claude Code prompt with.

### Copy: a sheet, because there is nothing to select

**With the WebGL renderer the terminal has no text in the DOM at all** — `.xterm-screen` holds two
`<canvas>` elements, `.xterm-viewport` scrolls an empty `.xterm-scroll-area` spacer, and
`user-select` is `none` on both. A long-press has nothing to grab and never will, and xterm's own
selection is driven by *mouse* events a phone doesn't produce. So "I can't copy anything out of the
terminal on my phone" was structural, not a missing gesture.

The **Copy** key renders the buffer into a `<pre>` — real text, `user-select: text`,
`-webkit-touch-callout: default` — and hands the phone back its own native selection, handles and
Copy menu. Works identically on every browser and either renderer. Screen / All-scrollback toggle,
plus **Copy all** and **Copy selection** for when you don't want to drag handles at all. Wrapped
rows are re-joined into one logical line (`line.isWrapped`), because a copied line carrying the
terminal's wrap points pastes as ragged nonsense anywhere else. It opens scrolled to the newest
output — and note the ordering in `openCopySheet()`: unhide *before* filling, since a `display:none`
element has `scrollHeight` 0 and the scroll-to-newest silently does nothing.

### Paste is not typing

`pasteInto()` does two things `sendInput()` did not, and both are required:

- **Newlines become `\r`.** A terminal's Enter is CR; the `\n` off the clipboard reaches some
  programs as nothing at all.
- **Bracketed paste when the app asked for it** (mode 2004 — Claude Code and opencode both enable
  it). Without the `ESC [200~ … ESC [201~` wrapper every newline in a pasted block reads as a
  *separate Enter*, so pasting a five-line stack trace into Claude Code submitted five prompts, the
  first of them one line long. That is the whole of "I can't paste into the chat from my phone": it
  pasted, and then immediately sent, in pieces.

We need our own copy of what xterm does for a native paste because the Paste key bypasses xterm
entirely — Safari won't surface its long-press Paste menu over xterm's hidden textarea, which is why
the key exists at all.

### Scrolling: one gesture, three meanings

See the table under *Measuring it instead of guessing* above. `scrollMode()` re-reads the regime per
gesture (never cached — a session changes regime the moment you open or quit an editor) and the
touch handler owns the drag in **all three**, including the normal buffer where xterm's own touch
scrolling used to be left alone.

That last part is the fix for "only the bottom half scrolls, the top half stays static". xterm
scrolls by letting the browser scroll `.xterm-viewport` (an empty spacer) and repainting the canvas
from a `scroll` handler. On iOS the spacer is scrolled by the **compositor** while the canvas
repaints on the **main thread**, so during a flick the two run apart and you get a screen that is
part new and part stale. Driving `term.scrollLines()` straight from the `touchmove` puts the scroll
position and the repaint in the same frame, where they cannot disagree. `touch-action: none` on
`.term-pane` is what stops the browser also scrolling underneath us; pinch-zoom is already off via
the viewport meta, so nothing else is lost.

**↓ Latest** appears whenever `viewportY < baseY` on the normal buffer. "I can't get to the very
bottom of the session" is its own bug, and on a phone the answer cannot be "flick repeatedly and
hope".

A tap on the terminal now calls `focusTerminal()` explicitly. It has to: we `stopPropagation()` the
touchstart and `preventDefault()` any move, which between them stop iOS ever synthesising the click
that would have focused xterm's hidden textarea — so the keyboard came up on the browser's own tap
handling and was taken away again the moment our handlers ran, which is exactly the reported "it
appears for a second and then disappears". It focuses on the next frame (so our own relayout can't
undo it) and pins the view to the bottom, so what you're about to type into is on screen.

## Attachments (📎, paste, drag-drop)

All three routes end in the same place: `sendAttachment()` in `web/app.js`, which uploads with
`XMLHttpRequest` (the only browser API that reports upload progress — a phone pushing a photo
over cellular needs to see *something*) and reports through a DOM toast rather than by writing
into the terminal, which a full-screen TUI would repaint over within a frame.

**Images** go to `POST /api/sessions/:id/clipboard-image`, and `sessiond` decides what actually
happens to them:

- Host has a clipboard **and the image is provably on it** → reply `{kind:'clipboard'}`, and the
  client fires the agent's clipboard-image hotkey (`Alt+V` on native Windows Claude Code,
  `Ctrl+V` otherwise).
- The terminal must see that same clipboard. ptyd spawns every terminal and can have started at boot,
  before the desktop session, with no `DISPLAY`: the image went onto `:0` and Claude Code's Ctrl+V,
  with no display to ask, did nothing at all (the notice still said "image copied to clipboard"). So
  every terminal is started with sessiond's display variables (`lib/clipboard.ts` `displayEnv`:
  `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_SESSION_TYPE`), and a terminal this sessiond did not
  start that way (`session.sharesClipboard` false: adopted after a sessiond restart) gets the file route.
- Anything else → saved under `<data dir>/attachments/`, reply `{kind:'file', path}`, and the
  client pastes the path in (bracketed, as a native drag-drop does: Claude Code turns a pasted image path into
  `[Image #1]`, where typed it stayed as long wrapped text). Both agents read an image given a path, so this route always works;
  it is the honest answer, not a degraded one.

**"Provably" is the whole of it.** This path worked on the machine the browser was sitting at and
failed on every other one, for a reason that hid it completely: locally the user had *just copied
the image to that machine's clipboard themselves* in order to paste it into the browser, so the
agent found an image whether or not termhub staged one. Only on a remote host is the staging the
sole source of the image — and there, four separate ways of exiting 0 with nothing usable on the
clipboard were live at once:

| What exited 0 | What the agent saw |
| --- | --- |
| `xsel` (was the third-choice Linux tool) — it cannot type a selection at all | `xclip -t image/png -o` reads back nothing. Removed; a display with only `xsel` now counts as *no clipboard* |
| a JPEG staged as `image/jpeg` on Linux, or coerced `«class PNGf»` on macOS | the agent asks for `image/png` **by name**, with no fallback, and saves the zero bytes it gets. `clipboardTarget(mime)` now refuses any non-PNG off Windows (Windows decodes the file itself, so it keeps taking anything) |
| `Clipboard::SetImage` from PowerShell — measured here, **1 write in 6** left the clipboard empty | `ContainsImage()` false → *"No image found in clipboard"*. Now `SetDataObject($img, $true, 10, 100)` (OLE retry loop + a flush that outlives the process), in a loop that confirms `ContainsImage()` before exiting |
| `pwsh` staging where Claude Code reads with `powershell` | a different clipboard client; not dependably visible. `lib/clipboard.ts` prefers Windows PowerShell 5.1 — the reverse of `lib/shell.ts`, on purpose, because matching the reader is the point |

So `stageClipboardImage()` writes, then **reads the clipboard back with the agent's own
predicate** (`ContainsImage()` on Windows, the `TARGETS` list on Linux, `clipboard info` on
macOS), and retries the pair up to three times. Even after the Windows fix ~1 staging in 30 still
read back empty from another process — the clipboard is a contended global and anything watching
it (clipboard history, a clipboard manager, an RDP clipboard channel) can take it between our
write and the agent's read. One-in-thirty is invisible in testing and infuriating in use.

`clipboardTarget()` still refuses up front where it can: Linux needs `DISPLAY`/`WAYLAND_DISPLAY`
*and* `wl-copy`/`xclip`. Checking for the tool alone is not enough — a headless Linux box very
often has `xclip` installed, where it can only ever exit 1 with *Can't open display*.

`POST /api/clipboard-probe` is the same round trip on a 1x1 PNG, deliberately **unretried**, so a
box that is merely flaky is distinguishable from one that can never work:

```bash
curl -sk -X POST -H 'X-Termhub: 1' https://<host>:7000/api/clipboard-probe
# {"platform":"win32","target":{"available":true,"tool":"powershell"},
#  "staged":true,"verified":true,"error":null}
```

`staged:false` is a missing tool, a missing display, or a write that threw. `staged:true` with
`verified:false` is the dangerous one this whole design exists to catch: a clipboard the agent
cannot see.

Attachments live in the data dir, not the session cwd, because the cwd is usually a git checkout;
anything there older than a week is pruned, at most hourly and never synchronously (this process
owns every live PTY — a `readdirSync` + `statSync` sweep of a few thousand entries stalls all
terminal I/O for milliseconds). **Everything else** goes to
`POST /api/sessions/:id/upload-file`, which saves into the session's cwd — that *is* the point
for a file the agent is meant to work on.

Three rules hold on both paths, and each exists because breaking it was tried:

- `sanitizeFileName` — a filename never escapes its directory, and never becomes an NTFS
  alternate data stream.
- `writeUnique` — the name is claimed by an **exclusive-create write** (`flag: 'wx'`) that
  retries on `EEXIST`. A look-then-write (`existsSync`, then an awaited `writeFile`) yields the
  event loop in between, so concurrent uploads of the same name both win the check and the second
  overwrites the first while both clients are told `{ok:true}` with the same path. Measured on the
  old code: 12 simultaneous uploads named `race.png` lost 3 payloads. It is the *common* case, not
  an exotic one — a multi-file pick uploads everything at once, and iOS hands back the same
  `image.jpg` for every photo in a selection.
- `safeForNotice` — anything client-supplied is stripped of C0/C1 controls and length-capped
  before it reaches `session.notice()`. Notices go to the live terminal *and* the replay buffer,
  so an `X-File-Name` carrying `ESC [2J` cleared the user's screen on every reconnect for the
  life of the session.

The image cap is **`MAX_CLIPBOARD_IMAGE_BYTES` only where there is a clipboard**. That 15 MB
number exists because the bytes get inflated onto an OS clipboard; where the image is instead
written to disk it is just a file and takes the 100 MB file cap. Recent iPhones shoot 15-25 MB
photos, so the old flat 15 MB refused a whiteboard photo on the one kind of host where the
constraint doesn't apply. `/api/info` publishes the *effective* number so the client's pre-flight
check can't drift from the server's.

A clipboard image has no name of its own, so the client stamps it
`pasted-image-<local timestamp>.<ext>`; `sessiond` does the same if the header is missing. That
stamp is only second-resolution, which is exactly why `writeUnique` has to be correct.

A paste that carries **both** a file and non-empty `text/plain` is left to xterm: rich text with
an inline image is the common shape, and taking the image would silently swallow the text the
user actually meant to paste.

## Troubleshooting matrix

| Symptom | Likely cause | Fix |
|---|---|---|
| The whole UI is gone, terminals were fine an hour ago | The `front` died and nothing restarted it — the `Termhub` task runs at logon only | What `watchdog/` exists to fix; install it (`.\watchdog\install-watchdog.ps1`). By hand: `.\watchdog\watchdog.ps1 -Probe` to see the signature, then `.\windows\start-http.ps1` (plain-HTTP) or `.\windows\restart-front.ps1`. `sessiond` keeps the PTYs the whole time, so nothing is lost |
| A tier died and there is no reason recorded anywhere | Its output went nowhere | Fixed: both tiers write `%LOCALAPPDATA%\termhub\logs\<tier>.{out,err}.log`, with the previous generation in `.prev.log` — the crash you're chasing is usually in `.prev`. Nothing from before 2026-07-31 was captured |
| **Both** tiers gone at once, both `.err.log`s empty, and the machine never rebooted | Not two crashes — one kill. Something stopped them together: `windows\install.ps1` (it force-stops every `server.js`/`sessiond.js`/`front.js` before rebuilding), a scheduled task being *stopped* (Task Scheduler kills the whole process tree, including tiers a remedy started), or a manual kill | `remedies\both-down.ps1` repairs it in one pass — it runs the machine's own boot script, so `Confirm-Sessiond` reuses a live sessiond and only starts one because this signature means there is none. Check `(Get-CimInstance Win32_OperatingSystem).LastBootUpTime` before believing the signature's "a reboot" wording. Note `Test-TermhubMaintenance` does **not** count `install.ps1` as a deploy, so the watchdog does not stand down for one |
| `sessiond.err.log` has an `AttachConsole failed` stack trace, but termhub is fine | A sessiond from before the node-pty retirement. That addon's `conpty_console_list_agent.js` was forked as its own process and its stderr was inherited into sessiond's log. This commit does not load node-pty | A new trace of that shape means the running sessiond has not been restarted onto this commit. On a current sessiond, ignore a leftover line from the previous process's log. Confirm with `curl localhost:7010/api/ping`: `ptyHost` is `ptyd` |
| `sessiond-down-front-up`, but sessiond's pid is alive and still holds `127.0.0.1:7010`; `/api/ping` times out, the process uses no CPU, and 7010 piles up `CLOSE_WAIT` sockets | sessiond is **hung**, not gone: its event loop stopped (2026-11-06, during a PTY spawn, when `node_modules` had been gutted and node-pty's worker could not drain ConPTY). That addon is retired. `Confirm-Sessiond` alone still can't fix a hung holder, because a new sessiond loses the bind (`EADDRINUSE`) | `remedies\sessiond-down-front-up.ps1` identifies the holder (node, named by `sessiond.pid`, not the monolith, not an ancestor), re-probes it, stops it, and runs `Confirm-Sessiond`. Terminals that were in ptyd are still there. The remedy refuses to stop the holder unless `ws` loads, because a successor could not start. In that case, from a normal PowerShell: `npm ci`, then `.\windows\start.ps1` |
| A remedy fails `Stop-Process … Access is denied` on a termhub tier whose `Path`/`CommandLine` reads blank | The tier was started from an **elevated** shell and runs at High integrity. The watchdog task runs `RunLevel Limited`, so no remedy can ever stop it, and nothing unattended should try to get around that | A human: stop the pid(s) from an elevated PowerShell, then restart the tiers from a **normal** one (`.\windows\start.ps1`, or `start-http.ps1` in plain-HTTP mode). Don't run `restart-sessiond.ps1`/`restart-front.ps1` elevated, because that leaves tiers the watchdog cannot manage |
| Bound to `127.0.0.1`, unreachable from other devices | No Tailscale IP detected | `tailscale status` — a **running** `tailscaled` is not the same as a logged-in node, and it keeps its old tailnet sockets open after a logout, so "Logged out." is easy to miss. Fix the login first, then set `TERMHUB_BIND` to the tailnet IP (or re-run `.\windows\start-http.ps1`, which does it) |
| The watchdog reports `tailnet-ip-unavailable` but termhub works on `http://127.0.0.1:7000` | Plain-HTTP mode has no address to bind the front to — and that check runs *before* anything is probed | Not necessarily an outage at all: it means `tailscale ip -4` answered nothing. `tailscale status` names the cause. First check whether the node is logged out at all. On Windows without "Run unattended" (`tailscale debug prefs` → `ForceDaemon:false`), tailscaled only keeps the profile loaded while a client from the user's session is connected, normally the tray app `tailscale-ipn.exe`. If the tray app has exited, every CLI call loads the profile and drops it again, so the node shows `NoState`/`NeedsLogin` and "logged out … fetch control key: context canceled" while `LoggedOut` is still `false`. Neither `up` nor a service restart clears that. `tailscale up --unattended` does (2026-11-02, LAP-US101). tailscaled's own log is at `%ProgramData%\Tailscale\Logs\tailscale-service-*.txt` (elevated read), and the line to look for is `client disconnected … disconnecting Tailscale`. A **real** logout (`LoggedOut:true`, or a fresh auth URL even with unattended on) needs a human (`tailscale login`). The usual cause on LAP-US101 is a **node key expiry**, which the tailscaled log shows as `nodeKeyExpired=true`. It comes to light whenever tailscaled re-registers, for example after a Tailscale auto-update restarts it (2026-11-03, 2026-11-10, again 2026-11-12). The log needs an elevated read and the watchdog task usually isn't elevated. Without elevation, check the Application event log for an `MsiInstaller` event 11707 "Product: Tailscale" just before the outage while `LoggedOut` is still `false`, which the remedy now reports as a likely expiry. Keys there have expired about daily, so the lasting fix is "Disable key expiry" for the machine in the Tailscale admin console; `Stopped` is fixed by `tailscale up`; a **PATH** without `C:\Program Files\Tailscale` invents the whole thing, because the watchdog's task PATH is not the interactive one. `remedies\tailnet-ip-unavailable.ps1` handles all but the first (re-stating the profile's non-default flags, e.g. `--accept-dns=false`, when `up` refuses a bare retry), and keeps a loopback front up meanwhile. The remedy turns on unattended mode for the no-tray-client case. A backend wedged in `NoState`/"starting" with unattended mode already on gets one `up` and one service restart; if that doesn't clear it, a human has to look at `tailscaled` itself |
| Can't reach `:7000` from phone (loads forever) | Windows firewall drops raw ports on the Tailscale interface | Use Tailscale Serve (Windows installer does this): bind loopback + `tailscale serve --bg --https=7000 http://127.0.0.1:7000`, then open `https://<host>.<tailnet>.ts.net:7000/` |
| Can't reach `:7000` from phone | Tailnet ACL or firewall | Confirm both devices are on the tailnet and ACLs allow the port |
| Terminal opens but no output | WebSocket blocked | Ensure nothing between browser and server strips WebSocket upgrades |
| Input ignored after sleep/wake | WebSocket dropped; reconnecting | Output replays on reconnect (incl. across a front update). "Session no longer available" means the shell itself is gone (a reboot, or ptyd restarted; a sessiond restart adopts the shells ptyd holds) — restore it from the sidebar's **Restorable** section, or open a new terminal |
| Sidebar empty after a reboot | `sessiond` (and its PTYs) died with the machine | Sessions created while the persistence build was running reappear under **Restorable (after restart)** — restore re-opens Claude with `--resume` or a shell with its command history. Sessions from before the build was deployed weren't recorded |
| Restoring a Claude session opens a bare shell, no conversation | The restore command carried two conversation-identity flags — Claude printed a usage error and exited | Fixed in `lib/restore.ts` (strips `--session-id`/`--continue`/`--fork-session` before adding `--resume`); the fix also repairs entries already mangled in `sessions.json`. Scroll the restored terminal up to see the actual CLI error. Machines on an older CLI never hit this, which is why it looked platform-specific |
| Restore works on one machine, not another | The two machines run different Claude CLI versions | Open ⟳ **Update** — the panel reports the installed CLI against termhub's pin (`termhub.claudeCli` in `package.json`) and offers **Update Claude**. Verify from a terminal with `claude --version` |
| Wrong size / wrapping | Another screen (laptop/phone) owns the size — the **Fit here** pill shows | Tap the terminal or **Fit here**; any use of a screen claims the size. Without the pill on a long-running host, `sessiond` predates size ownership: touching the screen still fixes it, and a `sessiond` restart brings the pill |
| Pasted image lands as a file path instead of in the agent's prompt | The host has no usable clipboard, or the staging didn't read back | `curl -X POST -H 'X-Termhub: 1' /api/clipboard-probe` says which. Expected on a headless Linux box, and for a JPEG anywhere but Windows. The path works — both Claude Code and opencode read an image given one. To get the clipboard route instead, run a session with a real display and paste a PNG |
| Attaching an image to a session on a **remote** machine does nothing: Claude Code says *"No image found in clipboard"* (Windows) or nothing at all (Linux), while termhub's toast said `image pasted` | termhub trusted a clipboard write that exited 0 without the image landing — see *Attachments*. It could only ever be seen on a remote host, because locally the user's own clipboard already held the image | Fixed: staging is read back before the paste hotkey is fired, and falls back to a file path when it isn't there. **The fix is in `sessiond`, which `update.ps1` deliberately never restarts** — after updating, restart sessiond (the update prints a sessiond-drift warning when this matters), then confirm with `curl -X POST -H 'X-Termhub: 1' /api/clipboard-probe` |
| 📎 upload does nothing on a phone | File over the cap (100 MB, or 15 MB for an image on a host with a real clipboard — `curl /api/info` shows the effective `limits`) | The red notice above the key bar says so; tap it to dismiss, shrink the file. A silent failure instead means the connection dropped — the notice says that too |
| Pasted an image and got text instead | The paste carried `text/plain` too (rich text with an inline image), and text wins | Deliberate — taking the image would swallow the text. Use 📎 for the image |
| Model badge blank, and 🔊 never speaks, on one tab | The pinned `--session-id` transcript is a stub the conversation forked away from | Both symptoms share a cause: `resolveTranscript()` had settled on a file Claude Code stopped writing. Compare `curl localhost:7010/api/sessions` (the session's `command` names the pinned uuid) against `ls -t ~/.claude/projects/<encoded cwd>/` — a *different* uuid holding the recent bytes confirms it. Now self-corrects once the newer transcript exists |
| Model badge reads `<synthetic>` | Last assistant entry is a Claude Code notice, not a turn | A spend-limit or interrupt notice is written as an assistant entry with model `<synthetic>`. `grep -c '"model":"<synthetic>"' <transcript>` — and read the notice text, since a spend limit also means that session is not running |
| 🔊 armed but never speaks | Nothing to read turns out of | Only a session whose `canSpeak` is true can be armed (the endpoint 400s otherwise) — a `claude`, a `cursor`, or an `opencode` termhub launched with its `--port`. If Claude's banner says transcript saving is off, it was launched as a child of another Claude session — termhub's own PTYs are scrubbed of that, so it came from elsewhere |
| 🔊 is greyed out on an opencode session | It has no API port | Only sessions termhub launched with `--port` can announce, and one opened by an older build has none. Close and reopen it; `curl localhost:7010/api/sessions` shows the `command` it actually ran. The tooltip says this too |
| An opencode model badge lags ~10s behind a model switch | The API attach failed and it fell back to the subprocess path | Expected only for a portless session. Otherwise the badge is driven by the event stream and is immediate — a lagging badge means `lib/opencodeApi.ts` couldn't reach the TUI, which also means no 🔊. Check the port in the session's `command` answers `/global/health` |
| Told "asking you something" but nothing is | PTY-idle heuristic misfired | A claude terminal silent for 12 s with no finished turn recorded is assumed to be on a prompt. A session wedged some other way looks the same; the announcement is generic by design because the question is never written to the transcript |
| 🔊 reports speech unavailable | Neither engine usable | `curl localhost:7010/api/voice/status` — `tts.engine` names the winner. kokoro needs `TERMHUB_KOKORO_PYTHON` to import `kokoro_onnx` + `soundfile` and the two model files under `TERMHUB_KOKORO_DIR`; piper needs the binary on `PATH` and `<voice>.onnx` + `.onnx.json` in `TERMHUB_TTS_VOICE_DIR` (files under 4 KB are treated as broken stubs and skipped) |
| Announcements sound robotic | Fell back to piper | `tts.engine` says `piper`. A kokoro worker that fails at import demotes the engine for 5 minutes; run `TERMHUB_KOKORO_PYTHON -c 'import kokoro_onnx'` by hand to see why |
| A voice command did nothing | Wake word missed, or wasn't at the start | Commands fire on finals only and only utterance-initial. A parsed-but-unknown command says "didn't catch that" and is dropped. `npm test` covers the matcher; add real mishearings to `KNOWN_VARIANTS` in `web/voiceCommands.js` |
| A dictated sentence vanished | A false wake-word fire would do this | It shouldn't — `npm test` asserts against a near-miss list. If you find one, add it to `NEAR_MISSES` and tighten the variants; do not add fuzzy matching |
| Armed, but the strip stays amber and nothing plays | Browsers won't play audio before a user gesture | Tap **Enable voice**. Once per page load; the toggles turn from amber to blue |
| 🎤 says "transcribing on the machine isn't available" | No whisper here and no peer with one | `curl -s localhost:7000/api/transcribe` names why. Start voice-dictation's server on this machine (`systemctl --user status voice-dictation` / the `VoiceDictationServer` task, port 47821), or put a machine that has one in the peer list (`TERMHUB_PEERS` / **+ find machines**). Until then 🎤 uses the browser's recogniser |
| 🎤 does nothing but open a text box | No `SpeechRecognition` and no getUserMedia, or an insecure origin | Speech recognition needs a secure context — use the machine's MagicDNS HTTPS address, not `http://<tailnet-ip>:7000`. The strip names it, read from Serve (`curl -s http://<host>:7000/api/secure-url`); if that says `null`, Serve isn't publishing this front. Desktop Firefox has no Web Speech at all; the text box is the fallback |
| 🎤 names an HTTPS address that won't connect | Pre-fix client, or a cert/name mismatch | Old builds fabricated `https://<location.hostname>:7443/`, which can't work from the tailnet IP — Serve's cert covers only the MagicDNS name. Update the front. If a *current* build's address fails, the phone can't resolve MagicDNS: enable it in the Tailscale app |
| Can't select or copy anything out of the terminal on a phone | There is no text in the DOM to select | Structural, not a missing gesture: the WebGL renderer draws into a `<canvas>` and `user-select` is `none`. Use the **Copy** key in the pinned tool group — it renders the buffer as real selectable text (Screen / All scrollback, plus Copy all) |
| Pasting several lines into Claude Code sent several prompts | Raw newlines, no bracketed paste | Fixed in `pasteInto()`: newlines become `\r` and the block is wrapped in `ESC [200~ … ESC [201~` when the app enables mode 2004. Without the wrapper each newline is a separate Enter |
| Scrolling a Claude session on a phone tears — part of the screen updates, part doesn't | iOS scrolls xterm's spacer on the compositor while the canvas repaints on the main thread | Fixed: the touch handler drives `term.scrollLines()` itself so scroll and repaint share a frame, and `touch-action: none` stops the browser scrolling underneath. Claude Code is on the **normal** buffer with mouse tracking **off**, which is why the full-screen-app wheel path never applied to it |
| Can't get to the very bottom of a session | No gesture reliably lands there | Tap **↓ Latest** (appears whenever there's newer output below the fold) |
| The keyboard flashes up and vanishes when tapping the terminal | The tap never reached xterm's hidden textarea | Fixed: the touch handler calls `focusTerminal()` explicitly on a tap. It had been suppressing the synthetic click that would have focused it, so the keyboard came up on the browser's own handling and went away again as soon as our handlers ran |
| Paste does nothing on iPhone | Insecure origin, or the per-read prompt was declined | `navigator.clipboard.readText` needs HTTPS, and iOS asks to confirm every read. Both fall back to a manual paste box — if that box never appears, the Paste key wasn't the thing tapped; it's pinned to the right of the key bar next to 🎤 and 📎, outside the scrolling group |
| Mic keeps closing on its own | Working as intended | It closes after 45 s of silence rather than listening to an empty room, and while an announcement is playing (opening it then would flip a Bluetooth headset's audio route mid-sentence). Tap 🎤 to reopen |
| Voice reply went to the wrong session | 🎤 targets whatever terminal is in front of you | An announcement's reply goes to the session that announced; a 🎤 tap goes to the active terminal |
| Announcements sound like a rewrite, not the answer | Turn was long enough to go through `claude -p --model haiku` | Expected; turns under ~240 chars are spoken verbatim. `claude -p` failing just falls back to a local trim |
| The watchdog keeps escalating for the same failure | The remedy it wrote doesn't actually fix that failure | The prompt tells it to *improve the existing remedy in place* on a repeat, so check `git log watchdog/remedies/`. `escalations.json` shows the outcome per attempt; the budget (≤3/h) stops the bleeding either way |
| The watchdog logged nothing at all | Not registered, killed by the switch, or the task never ran | `Get-ScheduledTaskInfo TermhubWatchdog` (`LastRunTime`/`LastTaskResult`); check for `%LOCALAPPDATA%\termhub\watchdog\DISABLED`. Registration can fail *while reporting success* on older copies of the installer — see the `WORKGROUP` trap above |
| (Linux) clicked ⟳ Update and the view dropped mid-output | The unit restart drops the websocket. The shell is in ptyd and keeps running; the view reconnects and replays | The verify phase is detached and logs to `~/.local/termhub/logs/update.log`. If that log says the update refused to restart, ptyd was not answering: fix ptyd and run it again. The script does not restart the unit in that case |
| (Linux) `update.log` stops at the "restart phase" header and says nothing more | The verify phase was killed by the restart it triggered | Fixed: the phase now runs under `systemd-run --user --unit=termhub-update-… --collect`, out of termhub's cgroup. On a build before that fix it was launched with `setsid`, which does not leave the cgroup, so `KillMode=control-group` took it down — the update still applied, but with no health check and **no rollback**. `systemctl --user list-units 'termhub-update-*'` shows the phase while it runs |
| (Linux) the watchdog reports `not-listening` but termhub works fine | An address-guessing bug this used to have | Fixed: the probe tries `TERMHUB_BIND`, loopback, the tailnet IP and whatever `ss` shows. A default install binds the **tailnet IP**, so a loopback-only check invents an outage. `bash watchdog/watchdog.sh --probe` prints every candidate and its result |
| (Linux) watchdog timer vanished after logout | `--user` units stop with the session unless lingering is on | `sudo loginctl enable-linger $USER`. termhub itself has the same problem, which is why the installer warns |
| (Linux) `start request repeated too quickly` | systemd hit `StartLimitBurst` and gave up on the unit | What `service-inactive.sh` exists for: `systemctl --user reset-failed termhub` first, *then* start. A bare `start` on a rate-limited unit fails instantly and looks like the remedy did nothing |
| The watchdog fixed it but never wrote a remedy | The escalation ran out of context, or ignored step 2 | The log says so explicitly (`service is back but NO remedy was written`). Write it by hand from `escalation-<stamp>.out.txt`; that transcript records what actually repaired it |
| ptyd will not build (`cargo` missing, or a linker error) | No Rust toolchain, or no C toolchain for the linker | See *ptyd build prerequisites*. sessiond will not start without a ptyd it can reach |

## Security notes

- By default there is **no authentication** — anyone who can reach the port on your tailnet can open
  terminals on that machine. With `PA_PASSKEYS=on` in the front's environment (or in `termhub/.env`, `personal-assistant/.env` or the
  repo's `.env`, `lib/dotenv.ts` `PA_FILES`) every remote `/api/*`
  and `/ws/*` request needs the PA's passkey session (`lib/passkeyGate.ts`; the local console is
  always let through). Keep your tailnet ACLs tight.
- termhub binds only the Tailscale interface by default. Do **not** set `TERMHUB_BIND=0.0.0.0`
  on a machine with a public interface unless you add your own access control in front.
- `GET /api/claude/transcripts` and `/api/claude/transcript` serve this machine's Claude Code
  transcripts (read-only, `~/.claude/projects/` only — see *Claude transcripts, read-only*). They
  hold everything you said to Claude there; that is no more than a shell already reaches, but it
  is easier to automate, so the tailnet ACL matters for them too.
- `POST /api/exec` runs any command as the termhub user — exactly what a shell there can do, so
  no new capability, but it is the easiest thing here to automate. It takes the strict form of the
  guard below (JSON only — see *Running a command*).
- `POST /api/machine/power` reboots the machine and can force the reboot with Alt+SysRq. It
  takes the same strict guard, and `confirm` must name this machine. That adds no capability:
  a termhub shell in the `input` group can type the same keys. But an unclean reboot loses
  unsynced writes, so it follows the tailnet ACL like everything else here.
- **No page you visit can drive termhub through your browser** (`lib/requestGuard.ts`,
  `checkRequest` / `checkUpgrade`, applied by **both** tiers — the front before it proxies, and
  sessiond again on its own loopback port, which a browser on the same machine can reach
  directly). The rule:

  | Request | Must have |
  |---|---|
  | anything under `/api/*`, `/pa`, `/pa/*` | `Host` naming this machine, exactly (loopback, an IP literal, this hostname or `TERMHUB_MACHINE`, this machine's own MagicDNS name from `tailscale status`, or `TERMHUB_ALLOWED_HOSTS` — never a `*.ts.net` suffix) and, if an `Origin` is sent, `Origin` = this host. Reads included: a DNS-rebound page is same-origin, and could otherwise read the session list or a Claude transcript |
  | a state-changing `/api/*` request (any method but GET/HEAD/OPTIONS) | also `X-Termhub: 1`, and a `Content-Type` that is not one a `<form>` can send (`text/plain`, `application/x-www-form-urlencoded`, `multipart/form-data`). No Content-Type (a bodyless DELETE) and binary upload types are fine |
  | a websocket upgrade (`/ws/term/:id`, `/ws/voice`) | `Host` as above, and `Origin` = this host when sent. Browsers always send it and cannot add a custom header to a websocket; programs send none |
  | static UI files, `/manifest.webmanifest` | nothing — they are public code |

  Why it holds: a cross-site page can only send a "simple" request without a CORS preflight, and
  a simple request can carry neither `X-Termhub` nor a JSON content type; termhub answers no
  preflight, so the browser never sends the real request. A foreign `Origin` (including `null`) is
  refused outright, and `Host` catches DNS rebinding, where the page *is* same-origin. Refusals are
  403 (`missing X-Termhub: 1 header`, `cross-origin request refused`, `Host "…" is not this
  machine`) or 415 (a form-style Content-Type); a refused websocket gets a 403 response, not a
  reset.

  Callers that send it: the web UI (`web/app.js` `api()`/`withGuard()`/`uploadWithProgress()`,
  `web/dashboard.js` `GUARD_HEADERS`), the personal assistant's termhub client
  (`personal-assistant/src/dispatch/termhub.ts`) and its `/api/exec` caller, and the mobile test
  harness. Peers (`lib/peers.ts`) and the scripts only make GETs, by IP or by the target's own `*.ts.net`
  name (which that target has learned as its own), and need nothing. **A personal assistant older than this rule** cannot start or type into sessions on an
  updated termhub (403) — update both. Likewise a browser tab still running the old `app.js`
  gets 403 on its first action after the update; reloading the tab fixes it. sessiond is not restarted by an update, so until it is, the
  front's copy of the check is the one protecting the published port; sessiond's loopback port
  gets its copy at the next sessiond restart. Covered by `test/csrf.test.js` (a real sessiond
  behind a real front) and, from the caller's side, `personal-assistant/test/termhubClient.test.js`.
- The front also proxies `/pa/*` to the personal assistant's loopback dashboard, so whoever can
  reach termhub can reach the PA too. That adds no capability (they already have shells), but it
  does mean termhub's boundary is the PA's boundary — see *The PA proxy*. `TERMHUB_PA_URL=` turns
  it off.
