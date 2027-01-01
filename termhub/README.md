# termhub

A simple, self-hosted **web terminal** for your tailnet. Run one small server on each
machine you want to reach; from your phone or laptop, open that machine's URL in a browser
tab and manage its terminals — open several, switch between them, scroll back, and reattach
after a disconnect with full scrollback intact. Includes a one-click **Claude Code** launcher.

Works on Linux and Windows. Mobile-friendly. No tmux, no complex shortcuts.

## How you use it

You run `termhub` **separately on each machine** (1 Linux + 2 Windows, say). Every machine
serves its own UI. From a single device (phone/laptop) you open **one browser tab per
machine** at that machine's Tailscale address:

```
phone / laptop
  ├─ tab → http://linux-box:7000      (terminals on the Linux box)
  ├─ tab → http://win-1:7000          (terminals on Windows #1)
  └─ tab → http://win-2:7000          (terminals on Windows #2)
```

Each tab is independent and self-contained — there is no central hub, proxy, or config of
other machines to maintain.

## Features

- **Terminals in the browser** — powered by [xterm.js](https://xtermjs.org): proper colors,
  wide chars, scrollback. Full TUIs like `htop`/`vim` render correctly.
- **Real keys, including on mobile** — send `Ctrl-C`, arrows, `Esc`, `Tab`, and respond to
  interactive prompts. An on-screen key bar provides these (phone keyboards lack them), plus
  a sticky **Ctrl** modifier (tap `Ctrl`, then a letter → `Ctrl-<letter>`).
- **Survives disconnects *and updates*** — the PTYs live in `ptyd` (a small Rust host) and their
  scrollback in a persistent supervisor (`sessiond`), both separate from the swappable web/proxy tier (`front`). Close your
  phone and reopen later, *or* deploy a new version with `update.ps1`, and your sessions keep
  running; the browser auto-reconnects and replays scrollback either way.
- **Core four** — under a Claude terminal, one footer line: model, context fill, cost so far, tokens/s
  (after ia3-1's core-four; design in `docs/native/CORE-FOUR.md`). Click it for the panel: **Context**
  (fill, per-reply tokens and cost, compactions, what fills the window), **Model**, **Prompt** (the system
  prompt exactly as sent), **Tools** (the offered tools as TypeScript declarations, the used ones
  marked) and **Memory & skills** (the instruction and memory files that reached the agent: CLAUDE.md,
  AGENTS.md, the auto-memory MEMORY.md, nested, read or written, with sizes; skills offered and used;
  `lib/coreFour/memory.ts`, docs/native/HARNESS.md). The prompt and tools come from a pass-through proxy in `sessiond`: a Claude session termhub
  starts gets `ANTHROPIC_BASE_URL=http://127.0.0.1:<sessiond port>/cf/<session id>/anthropic`. Both harnesses
  take the same changes, from the same panel (`POST /api/sessions/:id/core-four/control`): a tier, any model
  and effort, an agent, your own system prompt, text appended to it, an output cap per reply, tools on/off,
  and (Claude only) the permission mode. Claude Code takes them by restarting with new flags and resuming
  the same conversation (its own `/model` and `/effort` would also change your default for every new
  session); `/compact` is typed live while the agent waits on you. Each control says whether it applies
  live or restarts. A Build run's terminal is view-only. `TERMHUB_CORE_FOUR=off` turns the proxy off.
  **opencode sessions** get the same footer and panel, with real provider costs. Their OpenRouter calls go
  through the same proxy (opencode's OpenRouter provider is given `baseURL=…/cf/<session id>/openrouter/api/v1`,
  forwarded to `https://openrouter.ai/api/v1/…`), so the prompt and tools are exactly as sent, and each request
  carries OpenRouter's own reported cost, time to first token and tokens/s. That reported cost is kept as a
  running total and is the session's real cost when it is larger than opencode's own estimate (which
  undercounted 4 to 7 times in live checks); the view keeps opencode's figure as `cost_harness_usd`. termhub also loads the Jarvis plugin
  (`opencode/jarvis-core-four.js`) into each opencode session it starts: it sends the system prompt of calls
  to providers the proxy does not see (opencode's own models), the name of each skill its agent loads with the
  `skill` tool (for Memory & skills), and applies the session's changes from the
  panel (its *steer*) — live, no restart. (opencode's own `/api/session/:id/model` is not enough: its screen
  sends its own model with every message.) The steer is kept in the session's archive entry, so it survives a
  sessiond restart and a restore. Compaction is opencode's own command.
  **The `core_four` tool** (ia3-1's), for both: the agent writes its own four (context.md, model.md,
  system-prompt.md, tools.md) to a folder, `output_dir` (default `tmp/core-four` under the session's
  directory; absolute and `~/` too). sessiond serves it as a tiny MCP server per live session
  (`/cf/<session id>/mcp`); Claude Code sees it as `mcp__jarvis__core_four` (termhub adds one
  `--mcp-config` file), opencode as `jarvis_core_four` (an `mcp` entry in its config).
  The **model stack** (`model-stack.json`) is ia3-1's: eleven OpenRouter tiers from SOTA (S+) to LIGHT
  (C), a `local` tier for the model [local-agent](../local-agent/) runs on this machine (offered only where
  its OpenCode provider is installed, and answering only while it runs), plus Claude Code tiers on the subscription, each with perf, price, context, thinking level and
  output cap (price and context from opencode's registry). An opencode session started without `-m`
  starts on the stack's `default` tier; the footer names the tier, not the brand (`(not in stack)`
  otherwise). OpenRouter needs a key: termhub passes `OPENROUTER_KEY` from the repo's `.env` to opencode
  as `OPENROUTER_API_KEY`. The stack's `equivalents` name the opencode model that stands in for each Claude
  model (Build uses them for Claude subagents in opencode runs). A per-machine stack at
  `<data dir>/model-stack.json` wins; tiers are also launch commands in the New terminal dialog.
  Each of the four tabs has **Copy as markdown**, **Download** of its file and **Download all 4 files**: `context.md` (the
  conversation, condensed, with each reply's tokens, cost and running total), `model.md` (the stack,
  active tier marked), `system-prompt.md` (verbatim, with size and mode) and `tools.md` (TypeScript
  declarations) — ia3-1's `/context`, `/model-stack list`, `/system-prompt` and `/tools`. A session started
  before the proxy shows **Restart to capture** (restart and resume through the proxy).
- **The machine itself** — a strip in the sidebar shows RAM, swap, disk and NVIDIA GPU memory, amber or
  red when they run low (`GET /api/resources`), and the **⏻** button in the sidebar footer restarts the
  machine, confirmed by typing its name; on Linux *Force restart* goes through Alt+SysRq when a normal
  restart hangs (`lib/machinePower.ts`, below).
- **Keys** — Run tab > **Keys**: API keys and account passwords for the stack, saved into `pass`
  (the Linux password store, one GPG-encrypted file each under `~/.password-store/termhub/`).
  The page shows names and whether each is saved, never a value. From another device it needs
  passkey sign-in (`PA_PASSKEYS=on` and a registered passkey); every change is logged by name and
  time to `~/.config/termhub/secrets-audit.log`. Agents ask through
  `node lib/secrets-cli.ts request NAME --requester <who>` (exit 0 present, 2 missing, 3 denied);
  `set-missing` fills every empty key from a terminal with hidden typing.
- **Claude Code launcher** — a directory field that autocompletes against the filesystem
  as you type (recents when blank), and a single editable command box (default
  `claude --dangerously-skip-permissions`, with presets you can pick or type over, or clear
  for a plain shell); it opens a terminal there and runs it. The `local-agent code` presets are
  OpenCode on this machine's own model at a thinking level (none, low, high), and start the model
  when it is off ([../local-agent](../local-agent/README.md)).
- **Spoken announcements (opt-in per session)** — arm a Claude session (`POST
  /api/sessions/:id/voice {armed:true}`; the sidebar no longer has a toggle) and termhub tells you, out loud, when that session stops and is waiting on you. It watches Claude
  Code's own conversation transcript for the end of a turn, condenses the reply into two or
  three speakable sentences, and synthesises it locally with
  [kokoro](https://github.com/thewh1teagle/kokoro-onnx) — or [piper](https://github.com/OHF-Voice/piper1-gpl)
  where kokoro isn't installed. Nothing leaves the machine, and each turn is announced exactly
  once. When Claude stops on a question or a permission prompt it writes nothing to the
  transcript until you answer, so termhub notices that differently — a silent terminal — and
  tells you the session is asking something, without being able to say what. Needs no setup
  beyond having one of the two engines installed; without either, arming simply reports
  that speech is unavailable and everything else works as before.
- **Voice commands** — say **"Sputnik"** and the rest of the sentence drives termhub itself
  instead of being typed at the agent: hold a send, switch sessions, ask what's running, mute,
  read the last message in full. Anything that destroys work asks first and waits for a spoken
  *yes*. See [Voice commands](#voice-commands).
- **Agent time, and a phone that tells you** — termhub measures how long your agents
  (Claude Code and opencode) actually spend *working*, summed across sessions — two agents working
  at once accrue it twice as fast, idle agents add nothing. The sidebar shows today's agent time
  above the list (nothing per session in the rows); the dashboard shows the
  history and **every machine's total summed** (the global view). It also measures how long each
  session sits waiting on *you*, whether or not a browser is open; when a session has been waiting
  two minutes your phone gets an [ntfy](https://ntfy.sh) push whose notification opens straight
  into that terminal, escalating at 5 / 15 / 30 minutes. Hitting a usage or spend limit gets its
  own push and **stops** the clock — you can't un-idle a session that's out of tokens. Off until
  you write a topic into `notify.json`; the measuring runs regardless. See
  [Agent time & idle tracking](#agent-time--idle-tracking).
- **Update from the UI** — the system-wide **Update** at the top of every page's » panel (with the running version) checks GitHub and what is running (hourly in the background, and
  on demand) and, when the stack changed or runs code older than the checkout, opens a terminal that runs the
  safe blue-green updater. See [Updating safely](#updating-safely-terminals-survive).
- **Run a command, get its output** — `POST /api/exec {argv, cwd?, timeoutMs?}` returns
  `{code, stdout, stderr}`. argv is never given to a shell. It is for programs (the personal
  assistant sets up runs on other machines with it), not the UI; see `AGENT.md` → *Running a
  command*.
- **Mobile-friendly** — responsive layout, slide-out session drawer, on-screen keys.
- **Tailscale-native** — binds to the Tailscale interface only; no login screen, trust is
  delegated to your tailnet ACLs.

## Architecture

Two processes per machine — a **persistent** PTY supervisor and a **swappable** front, so
updates don't kill terminals:

```
                         Tailscale Serve  (https://<host>:7000, tailnet IP only)
                                    │
                                    ▼
browser tab ──http+ws──►  front  (UI + proxy, 127.0.0.1:7000)  ◄── http://127.0.0.1:7000
                              │   proxies /api/*, /ws/term/* and /ws/voice to ↓
                              ▼
                          sessiond  (127.0.0.1:7010)
                              └─► ptyd (127.0.0.1:7020)  ← shells survive a front or sessiond restart
```

Serve binds only the *tailnet* IP, so the front can hold `127.0.0.1:7000` at the same time: one port
number, and `https://<host>:7000/` and `http://127.0.0.1:7000/` are the same server. That's the
default (*single-port*) mode. `windows\start.ps1 -BlueGreen` moves the front to `7001`⇆`7002` and has
Serve re-pointed between them instead, which makes the update cutover atomic at the cost of
`http://127.0.0.1:7000` no longer being a thing — see `AGENT.md` → *Port modes*.

- **`sessiond`** owns terminal metadata, the screen mirror and the archive. The shells live in
  **ptyd** (`127.0.0.1:7020`), so restarting sessiond adopts them. Restarting ptyd is what ends them.
- **`front`** serves the web UI and reverse-proxies to `sessiond`. Updates replace it and verify the
  replacement (healthy, *and* the right pid running the commit just pulled) before keeping it — the
  browser reconnects through the new `front` to the *same* terminals and replays the screen.

Sessions still don't survive a full **reboot** (the supervisor restarts) — by design, no tmux.
For local dev, `node server.js` runs both tiers in one process on `:7000` (no update-survival,
which is fine for dev). It refuses to start if a real deployment is already running, since it would
otherwise shadow `sessiond` and serve stale code on the publish port; give it its own ports instead:
`TERMHUB_PORT=7100 TERMHUB_SESSIOND_PORT=7110 TERMHUB_PTYD_PORT=7120 node server.js` (without a spare
`TERMHUB_PTYD_PORT` its sessiond would connect to the live ptyd on 7020 and take over its terminals).

## Install (on each machine)

### Linux (systemd user service)

```bash
git clone https://github.com/xvanov/dev-tools.git
cd dev-tools/termhub
./linux/install.sh
```

Builds and installs ptyd, writes `~/.config/systemd/user/termhub.service` and
`termhub-ptyd.service`, starts them, and installs the **watchdog** timer (see *Keeping it up*
below). The installer prints the URL (`http://<tailscale-ip>:7000`).

Run `sudo loginctl enable-linger $USER` on a headless box, or both termhub and its watchdog stop
when you log out. On Linux termhub's front and sessiond are **one process** (`server.js`). An
update restarts that unit. The shells are in ptyd, so they survive; the view reconnects. If ptyd
is not answering, the update refuses to restart the unit.

### Windows (Tailscale Serve)

```powershell
cd termhub
Set-ExecutionPolicy -Scope Process Bypass
.\windows\install.ps1
```

On Windows the installer binds termhub to **loopback** and publishes it on your tailnet with
**Tailscale Serve** (HTTPS), giving you `https://<machine>.<tailnet>.ts.net:7000/`. This is the
mechanism that actually works from a phone: a raw port on the Tailscale interface is dropped by
Windows' default inbound-block firewall and just hangs. Requires the Tailscale CLI signed in,
and HTTPS/MagicDNS enabled for your tailnet (the default).

Auto-start adapts to privileges: **elevated** → a Scheduled Task (at logon, auto-restart);
**non-admin** → a hidden launcher in your Startup folder. The Serve config is persisted by
`tailscaled` and restored on boot. The installer also registers the **watchdog** task, so a new
machine is supervised from the start — run it **elevated** and the watchdog keeps working when
you're logged off (local accounts only: a domain account always gets an Interactive watchdog, see below).

It also builds and installs ptyd (`windows\ptyd.ps1 -Ensure`: cargo, then the `termhub-ptyd`
logon task). Needs the Visual Studio Build Tools (Desktop development with C++ workload) as
cargo's linker, and rustup. A running ptyd is not restarted.

**That's the whole per-machine setup**: `install.ps1` (elevated) handles deps, the native build,
the `Termhub` logon task, the watchdog task, and brings both tiers up. Prerequisites are Node 22.18+ (it runs the `.ts` sources by type stripping),
the Tailscale CLI signed in, VS Build Tools, and — if you want the watchdog's LLM escalation —
the `claude` CLI on `PATH` (`.\watchdog\watchdog.ps1 -TestClaude` verifies it). For a
**plain-HTTP** machine (raw tailnet ports reachable, no Serve), run
`.\windows\start-http.ps1 -Port 7000` once afterwards to switch modes.

### Run manually (no service)

```bash
npm install
node server.js
```

Then browse to `http://<this-machine-tailscale-ip>:7000`.

## Updating safely (terminals survive)

The easiest way is **Update** at the top of the » panel on any page — it opens Run's update dialog, whose **Update now** opens a terminal that
runs the updater for you. To do it by hand instead, from **any termhub terminal on the machine**
(so you can do it remotely from your phone/laptop):

```powershell
cd <project-dir>
.\windows\update.ps1
```

One update covers the whole stack, not just termhub: after termhub is serving the new
version, it runs `personal-assistant/windows/redeploy.ps1` (Linux: `personal-assistant/linux/redeploy.sh`,
before termhub's restart), which installs the assistant's dependencies if they changed and rolls
`pa-worker` to the new commit through its zero-downtime supervisor, rolling back if it is not
healthy within 60 s (the first time, it restarts `pa-worker` to bootstrap the supervisor); on Linux it also restarts `pa-voice` when
its code changed. Pages that are
already open reload themselves: the shell (`nav.js`) polls each server's `api/version` and
swaps out-of-date pages when you are not looking at them.

termhub's own steps are deterministic and reversible:

1. `git pull --ff-only` (records the old commit for rollback; aborts cleanly if not a fast-forward).
2. In single-port mode (the default) it replaces the `front` in place on the publish port, a
   ~1-2 s gap, and health-checks it; on failure it resets to the old commit and restarts the old
   front. In blue/green mode (`start.ps1 -BlueGreen`) it starts a new **green** `front` on the
   alternate loopback port and health-checks it (front up, `sessiond` reachable, proxy + static
   both serving).
3. Blue/green, **healthy** → re-points Tailscale Serve to green, then stops the old front. The
   published URL never changes; browsers reconnect to the same sessions and replay scrollback.
4. Blue/green, **unhealthy** → kills green, `git reset --hard` to the old commit, leaves the old
   front serving. No gap, terminals untouched.
5. Runs `claude update` to keep the Claude Code CLI at or above the version termhub is pinned to
   (`termhub.claudeCli` in `package.json`). Last and non-fatal: an offline or rate-limited CLI
   update prints a warning and leaves the finished termhub update in place. Running `claude`
   sessions keep the build they started with.

Because only `front` is swapped — `sessiond` and its PTYs are never touched — even the terminal
running `update.ps1` survives the update.

> **First-time bootstrap:** moving from the old single-process layout to the two-tier one
> requires one restart that *does* clear current sessions. Run `.\windows\install.ps1` (or
> `.\windows\start.ps1`) once; every `update.ps1` after that is non-disruptive.

## Keeping it up (the watchdog)

The `Termhub` scheduled task starts termhub **at logon and never again**, so a `front` that
dies mid-session stays dead until somebody notices. `watchdog/` fixes that, and does it in a
way that gets better over time:

```powershell
.\watchdog\install-watchdog.ps1     # Windows: a scheduled task, every 2 min + at boot
.\watchdog\watchdog.ps1 -Probe      # full diagnosis, changes nothing
```
```bash
bash watchdog/install-watchdog.sh   # Linux: a systemd --user timer, every 2 min + at boot
bash watchdog/watchdog.sh --probe
```

**You normally run none of that: clicking ⟳ Update installs and updates the watchdog too**, on
both platforms, and so does the platform installer. A fresh machine is watched immediately, and an
existing one picks the watchdog up the next time it updates. Update also re-enables it if it was
disabled, re-points it if the checkout moved, and tells you if the kill switch is still sitting
there.

The watchdog needs **no restart to update itself**. Its supervisor runs
`powershell -File watchdog.ps1` / `bash watchdog.sh` fresh every cycle, so a `git pull` is live on
the next tick with no resident process holding old code — unlike termhub itself, which is
long-lived and must be restarted deliberately.

**Linux differs in one way that matters.** There termhub's front and sessiond are a single process,
so restarting it drops every view (the shells live in ptyd and survive) — the watchdog therefore only
restarts when nothing is being served anyway, and escalates instead of restarting a service that is
merely unhealthy. systemd's
`Restart=on-failure` already covers a plain crash; the watchdog covers what it can't (a unit
stopped, disabled, or given up on after its start limit; a port squatted; a process alive but not
listening).

Every outage is classified into a stable **signature**. If `watchdog\remedies\<signature>.ps1`
exists it runs — repair in about a second, no model involved. If the failure is novel (or the
remedy failed), the watchdog escalates to **Claude Code**, which fixes the outage *and* writes
the remedy for that signature, then commits it. So each kind of failure needs a model once, and
is mechanical after that.

It will not restart `sessiond` to fix a `front` problem (that would drop every live view),
will not kill an unidentified process to free a port, and stands down while `update.ps1` is
swapping the front. Details, the signature table, the escalation budget and the kill switch:
[watchdog/README.md](watchdog/README.md).

On Windows both tiers write stdout/stderr to `%LOCALAPPDATA%\termhub\logs\`, which is where to look
first when one of them has died.

## Using it

- **+ New terminal** — optionally a starting directory (it autocompletes against the
  filesystem as you type; leave blank for home) and a command. The **Command** box is a
  single editable combobox: type a command, pick a preset from the list, or clear it for a
  plain shell. The command runs in a fresh shell, so when it exits you still have a shell.
- **Update** (top of the » panel on every page; opens Run with `#update`) — a panel showing whether the system is behind GitHub,
  whether the tool itself changed (with the incoming commit list), and whether a running part
  (termhub's front, the PA worker) is older than the checkout - a commit made on this machine is
  never behind GitHub, but what runs can still be old. **Update now** opens a
  terminal that runs the safe updater (see below); it stays clickable even when the check says
  up to date (**Re-deploy**) or could not run, and uncommitted edits are stashed around the pull
  and put back. It also checks hourly in the background
  and highlights the button when an update is waiting. The panel also reports your **Claude Code
  CLI** version against the one termhub is pinned to, with an **Update Claude** button — termhub
  drives the CLI through `--session-id`/`--resume` and its on-disk transcripts, so a CLI too old
  for the pin can break session restore and the model badge. `Update now` updates the CLI too.
- **» (top-left corner) shows the sidebar.** It starts with the navigation shared with the
  personal assistant's pages: **Ask · Plan · Build · Run · Meter · Map** (**Alt+1..6**
  anywhere; Run is this hub, Meter its agent-time page at `/dashboard`, also `/run` and `/meter`) and the theme toggle (system, light or dark; the
  terminal stays dark in all three). Under it: the session list and, on a desktop, the
  key bar. Hidden by default so the terminal takes the window; on a desktop the choice is
  remembered per browser. Switching is instant: the other pages open in frames over this one and
  stay alive, so terminals keep running and Talk keeps listening while you look elsewhere. The
  PA's pages come through the front's `/pa/` proxy, so they work from a phone over the tailnet
  too. A session also opens full-window at `/?focus=<id>` (no sidebar, just the terminal). The
  look is a copy of the PA's design system (`web/theme.css`, `web/nav.js`); see `AGENT.md` →
  *One look with the PA*.
- Switch terminals via the sidebar — the only place session control lives. Each row is the
  session's name (wrapped, never truncated), its links (card, run, PR) if it has any, **✎** to rename
  and **✕** to close. **✕**
  **kills** it; there's no separate soft-close, so what you see is what happens.
- **📎 (key bar) attaches a file** — the reliable way to get something onto the remote machine,
  and the only one that works on a phone. It opens the normal file picker (on iOS: Photo
  Library / Take Photo / Browse), takes several files at once, and shows upload progress and
  any failure as a notice above the key bar. **Pasting or dragging** a file onto the terminal
  does the same thing where the browser allows it.
  - A **PNG** is staged onto the remote machine's own OS clipboard and pasted into the
    running agent (Claude Code / opencode) exactly like a local screenshot paste would —
    and termhub reads the clipboard back before it fires the paste, so it never claims a
    paste that isn't there. Anything it can't stage that way — a headless Linux box with no
    X or Wayland display, a JPEG away from Windows (the agents ask the clipboard for
    `image/png` by name), or a clipboard that just didn't take — is saved to
    `<data dir>/attachments/` instead and its **path** is pasted into the terminal input (Claude Code shows it as `[Image #1]`);
    Claude Code and opencode both read an image given a path. On Linux every terminal is started with
    sessiond's `DISPLAY`/`WAYLAND_DISPLAY`/`XAUTHORITY`/`XDG_SESSION_TYPE`, so the agent reads the same
    clipboard termhub staged the image on; a terminal adopted after a sessiond restart gets the path
    instead. Paths are pasted (bracketed paste), not typed. Attachments older than a week are
    cleaned up in the background. They deliberately do *not* go in the session's working
    directory: that's usually a git checkout, and pasted screenshots have no business in it.
  - **Any other file** (PDF, `.md`, `.txt`, …) is saved into the session's working directory
    and its path is pasted into the terminal input for you to use.
  - Caps: **100 MB** per file, and per image too on a machine that saves images to disk — so a
    20 MB phone photo is fine. The tighter **15 MB** image cap applies only where the image goes
    onto a real OS clipboard, which is what can't take a larger one. Over the cap you're told
    immediately, rather than after a long upload.
  - Pasting text that happens to carry an image (copied out of a document or a web page) pastes
    the **text** — attach the image with 📎 if you wanted the picture.
- **Arming a session** (`POST /api/sessions/:id/voice`, or *Enable voice* for the one you're
  looking at) turns on spoken announcements for it — **Claude Code, Cursor and opencode**
  sessions (opencode only with the API port termhub gave it); a plain shell has no turns to read and the endpoint refuses it. When that
  session finishes a turn and is waiting on you, termhub speaks a short summary of what it said; with
  more than one session armed, the summary is prefixed with the session's title so you know
  who's talking. A session that starts working again cancels an announcement that hasn't been
  spoken yet. Toggling it off is immediate and forgets nothing else.
  - **On an opencode session termhub can also tell you what it's asking.** opencode publishes
    its questions and permission prompts over its own API, so instead of Claude's generic
    "it's asking you something", you get the question and its options read out. (Only for
    opencode sessions termhub started itself — it needs to have opened the API port.)
- **Enable voice** — browsers (iOS Safari especially) refuse to play audio until you've tapped
  something, so the first armed session puts an amber **Enable voice** strip above the key bar.
  One tap unlocks audio for the rest of the page's life; until you tap it, announcements still
  appear as text.
- **Hands-free replies.** After an announcement finishes speaking, termhub opens the microphone
  on its own. Talk normally; what it hears appears live under the status line. When you stop,
  it reads back the first few words — *"sending: yes, open a pull request…"* — and gives you
  **three seconds** with a big red **Cancel** button to stop it. Saying "stop", "cancel",
  "wait" or "no" does the same thing, and is caught as you say it rather than after. Cancelling
  keeps what you said in an editable box, so you can fix a word and send rather than start over.
  Otherwise the text is typed into that session and Enter is pressed for you.
  - You get a short chime the instant a session finishes, ahead of the speech — writing the
    summary can take several seconds, and the chime is how you know it's coming.
  - The mic is never open while audio is playing (on Bluetooth headphones every switch flips
    the audio route, so termhub does it as rarely as it can), and it closes itself after 45
    seconds of silence rather than listening to an empty room. A toast tells you when it does.
- **🎤 (key bar)** — talk to the session you're looking at without waiting to be asked.
  **Hold** it to talk (push-to-talk: it records while held and sends when you let go — the way to
  use it on a phone), or **tap** it to listen hands-free and tap again to stop. On a browser with
  no way to listen it opens a text box that sends the same way, so the button always does
  something.
  - When the machine can transcribe, your voice never goes to Apple or Google: the page records
    the audio itself and sends it to `POST /api/transcribe`, which runs it through
    [voice-dictation](../voice-dictation)'s faster-whisper server on this machine — or, if this
    machine has none, on a peer termhub that has one (e.g. a laptop with a GPU; it must be in
    this machine's peer list). That sidesteps Dictation settings, the home-screen app, the
    phone's language and Android's beep. With no whisper anywhere, 🎤 falls back to the
    browser's own speech recognition and a toast says why.
  - While it listens, the screen is kept on (Screen Wake Lock). Switching away from the page
    releases the mic; coming back says *tap 🎤 to resume*. Only one tab holds the mic: opening it
    in another termhub tab (or the PA's talk page) releases it here.
  - On a plain-HTTP address the mic can't work at all; the toast links the HTTPS address.
  - Tuning (per browser, `localStorage`): `termhub.vadEndMs` (default 700) is how long a pause
    ends a hands-free utterance; `termhub.voiceEngine = 'browser'` prefers the browser's speech
    recognition.
  - When the mic can't work, a toast says why and what to do, with the browser's error code in
    brackets: *(service-not-allowed)* is Dictation turned off on the iPhone (Settings › General ›
    Keyboard › Enable Dictation), *(not-allowed)* is the site's microphone permission,
    *(audio-capture)* means another tab or app holds the mic (the PA's talk page does while it is
    open), *(network)* means the phone can't reach Apple's or Google's speech service.
  - Every such failure is also written down on the machine: `GET /api/client-log` (or
    `client-log.jsonl` in termhub's data dir) shows the code, the URL, and whether the page was
    the home-screen app — no screenshot needed.
### Voice commands

Say **"Sputnik"** and the rest of the sentence drives termhub instead of being typed at the
agent. Anything that does *not* start with the wake word is dictation, exactly as before.

| Say | What happens |
|---|---|
| **Sputnik wait** · *hold on* · *hang on* | Cancels the pending send. Keeps listening, keeps what you've said; the next thing you say is added to it |
| **Sputnik send it** · *send that* | Sends now, skipping the 4-second wait |
| **Sputnik scratch that** · *clear* · *start over* | Throws the draft away, keeps listening |
| **Sputnik never mind** · *forget it* | Throws the draft away and closes the mic |
| **Sputnik switch to \<name\>** · *go to \<name\>* | Opens that session. Names are matched loosely against the sidebar; if two are close it reads back the candidates rather than guessing |
| **Sputnik what's running** · *list sessions* | Reads the session list with each one's state |
| **Sputnik new terminal in \<dir\>** | Starts a Claude session there. The directory is matched against your recents and the open sessions' working directories; an unknown one is refused rather than guessed |
| **Sputnik close this session** | ⚠ Kills it. Names it and waits for a spoken **yes** first |
| **Sputnik stop this session** · *interrupt* | ⚠ Interrupts what the agent is doing (Escape) without destroying the session. Also asks first |
| **Sputnik mute** · *quiet* | Stops announcing. The session stays armed and the mic still opens — you just don't get read to |
| **Sputnik unmute** | Announcements back on |
| **Sputnik read that again** · *repeat* | Re-reads the last summary |
| **Sputnik read the last message in full** | Reads Claude's actual last message rather than the summary. Skips the summariser, so it's also the fast one |
| **Sputnik louder** / **quieter** | Playback volume, in steps |
| **Sputnik slower** / **faster** | Playback speed, 0.7× to 1.8× |

Four things worth knowing:

- **Every command is acknowledged** — a couple of spoken words, or a blip for the trivial ones
  (*wait*, *scratch that*, *mute*). A command that succeeded silently is indistinguishable from
  one that was never heard.
- **Destructive commands ask.** *Close* and *stop* name the session out loud and wait. Anything
  that isn't a clear yes cancels, and the question times out after 15 seconds.
- **Commands are recognised on the final transcript only**, never on the interim guesses that
  stream while you're still talking — an interim "Sputnik wait" that resolves to something else
  must not cancel a send. But the pending send timer *is* frozen the moment an interim starts
  with the wake word, because the 4-second window can otherwise expire while you're still
  saying the command. If the final turns out to be ordinary dictation, the timer simply re-arms.
- **The wake word only counts at the start of an utterance.** "We launched Sputnik in 1957" is
  text. If the wake word lands but the command doesn't parse, termhub says "didn't catch that"
  and drops it rather than typing a half-heard command at the agent.

Change the word with `TERMHUB_WAKE_WORD`. It is matched exactly (against a short list of
plausible mishearings — *sputnick*, *spud nik*, *sput nick*) rather than fuzzily: "Sputnik" is
a proper noun the recogniser already knows, so it comes back clean, and a loose matcher would
only buy false positives. `npm test` runs the matcher against both the accepted variants and a
list of near-miss dictation that must *not* trigger.

- On mobile: tap **»** (or swipe in from the left edge) for the session drawer and
  **+ New terminal**, and use the key bar
  at the bottom for `Esc` / `Ctrl` / `Tab` / arrows / `^C` — swipe that group sideways for the
  ones that don't fit. **⌨ Copy Paste 🎤 📎** are pinned to the right of the bar and never
  scroll away, because each is the only way to do its job on a phone:
  - **⌨** brings the keyboard back if a tap on the terminal doesn't.
  - **Copy** is how you get text *out*. The terminal is drawn on a `<canvas>`, so there is
    nothing on screen for a long-press to select; Copy shows the same text as real text you
    can select natively, with **Copy all** / **Copy selection** and a Screen ↔ All-scrollback
    toggle.
  - **Paste** is how you get text *in* — Safari won't show its own long-press paste menu over
    the terminal. Multi-line pastes arrive as one paste, not as one Enter per line.
  - Drag anywhere on the terminal to scroll; **↓ Latest** appears when there's newer output
    below and takes you straight to the bottom.

> **Voice input and paste need the HTTPS address.** Both `SpeechRecognition` and
> `navigator.clipboard` are exposed only to a secure origin, so on the plain
> `http://<tailnet-ip>:7000` URL you get announcements but no microphone, and Paste falls back to
> a manual paste box. Use the machine's **MagicDNS** address —
> `https://<machine>.<tailnet>.ts.net:<serve-port>/` — since Serve's certificate covers that name
> and not the raw `100.x` IP. termhub shows you the exact address, read from Serve itself; check it
> from a shell with `curl -s http://<host>:7000/api/secure-url`. If you have an old bookmark on the
> HTTP address, this is why.

## Agent time & idle tracking

Every agent session (Claude Code or opencode — shells are not counted) is classified once a
second as **working**, **waiting** on you, or **limited** (out of tokens). Two numbers come out:

- **Agent time** — the headline. The sum, over every session, of the time it spent working. It
  climbs while agents work and stands still while they wait; two agents working at once make it
  climb twice as fast, three at three times. It is accumulated per day, all-time, and — on the
  dashboard — across every machine.
- **Idle time** — the time an agent spent waiting on you: the gap between "Claude stopped and
  needs an answer" and "you answered". Work in progress is not idle, a shell sitting at its
  prompt is not idle (that's what a shell is *for*), and a session that hit a usage limit is not
  idle either, because there is nothing you could have done. Idle time drives the phone pushes;
  it is no longer the headline, because a session left open overnight piles up idle hours that
  say nothing about how much the agents did.

It runs in `sessiond`, so it counts with the browser closed, the phone asleep and the laptop lid
shut. There is nothing to arm and nothing to turn on.

**In the UI**: the bar above the session list shows **Agent time today** (green while any
agent is working) and links to the dashboard, which has the breakdown — working vs waiting,
idle, all-time, handoffs. Session rows carry no clocks or badges; per-session pausing is
API-only (`PATCH /api/sessions/:id {paused}`).

**On your phone**: push notifications via [ntfy](https://ntfy.sh), the same way docrag's listing
monitor does it. Create a topic (any long random string — **the topic is the only secret**; ntfy
has no accounts) and write it into the data dir:

```jsonc
// %LOCALAPPDATA%\termhub\notify.json   (Linux: ~/.local/termhub/notify.json)
{ "topic": "termhub-idle-<something long and random>", "server": "https://ntfy.sh" }
```

Then subscribe to that topic in the ntfy app. Or set `TERMHUB_NTFY_TOPIC`, which wins over the
file. No topic configured = no pushes, and everything else still works.

| | |
|---|---|
| first push | 2 min of waiting |
| then | +5 min, +15 min, then every 30 min |
| priority | `default`, raised to `high` past 15 min |
| tapping it | opens `https://<machine>/#session=<id>` — that terminal, not the session list |
| usage/spend limit | its own push, once, and the clock stops for that session |
| a session dying | one push — a non-zero exit, or any exit while it was mid-work. Silent if you typed into it in the last 10s, or closed it with ✕: you were there |
| looking at it | a visible browser tab showing that session suppresses the push (but **not** the counting) |

**The log** lives in `<data dir>/idle/YYYY-MM-DD.jsonl`, one line per episode
(`{start, end, ms, state, reason, id, title, cwd, kind}`), append-only. Agent time is the sum
of `ms` over `state: "working"` episodes, so it reaches back over the whole log, not just
from this change on. `GET /api/idle` is today's live picture plus `allTime` (every recorded
day, today included); `GET /api/idle/history` rolls up every recorded day.

### The dashboard (`/dashboard`)

A separate page — the bar in the sidebar links to it; `/dashboard#all` opens straight on the
all-machines view. It shows, for whichever day you pick:

- **Agent time** in the ring's centre. The ring's fill is the share of engaged time the agents
  spent working rather than waiting on you; under it, the wall-clock span agents were running,
  average parallelism, idle, and **all-time agent time** for the selection.
- **Tiles** — agent time, wall-clock with an agent working, average and peak parallelism,
  sessions, idle, handoffs, **idle per handoff** (when the agent handed the work back, how long did
  it sit?), and time lost to usage limits when there was any.
- **A month calendar**, each day shaded by agent time (&lt;1h → 10h+), click one to load it.
- **A timeline** — one row per session, bands across the 24 hours: green working, amber waiting,
  hatched out-of-tokens. This is what answers "what was actually going on at 3pm".
- **A 14-day trend** of agent time beside the ring.
- **Where the agent time went**, grouped by working directory, with each one's idle beside it.
- **That day's sessions**, with a way back: **open** if it's still live, otherwise **reopen** —
  which spawns it again in its old directory with `--resume <conversation>`, so a date on the
  calendar is something you can act on rather than a museum piece. A session with no recorded
  conversation id reopens in the right directory as a fresh one, and the button says so.

### Several machines

termhub is one server per machine: each box measures and stores its own sessions. The dashboard
reads them all and adds a **machine strip** — first an **all machines** card with today's and
all-time agent time summed over every machine that answered (and how many are working right
now), then one card per machine with its own numbers. Click **all machines** and every panel
below shows the merged fleet — calendar, trend, timeline and sessions, each row tagged with the
machine it ran on; click one machine to see just that box. An offline machine is left out of the
sum until it wakes (the card says how many reported).

Set it up once, from the dashboard's **+ find machines**: it runs `tailscale status --json`,
probes the online peers, and saves the ones running termhub to `<data dir>/peers.json`
(or set `TERMHUB_PEERS=host:port,host:port`). Discovery is on demand, not on page load — this
tailnet has 14 peers and 4 run termhub; probing the rest on every visit is a wall of timeouts.

Peer data is read **through your own front** (`/api/peers/<host>/idle`), so there's no CORS setup
on every machine and it works from a phone that can reach this box. Only hosts in your peer list
are reachable that way — the URL never comes from the request.

A machine that's asleep shows as offline; its history lives on it and comes back when it wakes.
One still running an older build shows *"no data — update termhub on that machine"* rather
than a zero. A machine whose front is updated but whose sessiond isn't yet still reports today's
agent time; only its all-time figure is missing from the all-machines card until
`restart-sessiond.ps1` runs there.

The reopen path reads the **idle log**, not `sessions.json`: the archive forgets an entry as soon
as the session is killed or restored over, so it can only reach back days. The log keeps the cwd,
the command and the agent's conversation id for as long as the log does.

## Configuration

All optional environment variables:

| Variable | Default | Notes |
|---|---|---|
| `TERMHUB_PORT` | `7000` | Port of the single-process `node server.js` (the Linux unit, and the dev server) |
| `TERMHUB_SESSIOND_PORT` | `7010` | Supervisor (`sessiond`) loopback port |
| `TERMHUB_PTYD_PORT` | `7020` | ptyd's loopback port (tests and dev servers use a spare one) |
| `TERMHUB_PTYD_BIN` | the installed copy | The ptyd binary sessiond starts when none answers |
| `TERMHUB_FRONT_PORT` | `7001` | Front loopback port. The Windows scripts set it from `state.json`: the publish port in single-port mode (default), else `7001`⇆`7002` for blue/green |
| `TERMHUB_FRONT` | `node` | The front's runtime: `node` (`node front.js`) or `jarvisd` (the same front under the pinned Bun, `bun ../jarvisd/src/main.ts front`). Also read from `termhub/.env` or the repo's `.env`; the update scripts honour it. `node lib/launch.js` shows the plan |
| `TERMHUB_PTYD` | unset (means ptyd) | `1` or unset: sessiond keeps its PTYs in ptyd. `0` is an error (node-pty was retired). Also read from `termhub/.env` or the repo's `.env`. `node lib/ptyHost.js` prints the decision |
| `TERMHUB_BIND` | auto | Front bind address. Auto-detects the Tailscale IP (`tailscale ip -4`, else a 100.64.0.0/10 interface), falling back to `127.0.0.1`. On Windows the installer pins it to `127.0.0.1` (Tailscale Serve does the exposure). `sessiond` always binds loopback regardless. |
| `TERMHUB_CORE_FOUR` | on | `off`: Claude sessions are not pointed at the core-four capture proxy, opencode sessions get no Jarvis plugin or proxy, and neither gets the `core_four` MCP tool (`lib/coreFour/`); the footer and Context tab still work from the transcript (Claude) or opencode's API |
| `TERMHUB_CF_UPSTREAM` | `ANTHROPIC_BASE_URL`, else `https://api.anthropic.com` | Where the capture proxy forwards Anthropic calls to |
| `TERMHUB_CF_OPENROUTER_UPSTREAM` | `https://openrouter.ai` | Where the capture proxy forwards `/cf/<id>/openrouter/…` to (tests) |
| `TERMHUB_MACHINE` | hostname | Name shown in the UI |
| `TERMHUB_SHELL` | `$SHELL` / `pwsh`→`powershell` | Shell to spawn |
| `TERMHUB_SCROLLBACK_LINES` | `5000` | Scrollback rows kept in each session's server-side screen copy (what a reconnecting browser is sent) |
| `TERMHUB_SCROLLBACK_BYTES` | `2097152` (2 MB) | Replay buffer size, used only if `@xterm/headless` is unavailable and the raw-byte fallback is live |
| `TERMHUB_DATA_DIR` | `~/.local/termhub` (Win: `%LOCALAPPDATA%\termhub`) | Where recent dirs, the session archive and `attachments/` are stored |
| `TERMHUB_TTS_ENGINE` | `kokoro` if installed, else `piper` | Which speech engine to use. An engine that isn't installed silently yields to the other one |
| `TERMHUB_TTS_VOICE` | `af_heart` (kokoro) / `~/.claude/tts-voice.txt`, else `en_US-lessac-medium` (piper) | Voice **within the active engine**. A value the active engine doesn't have is ignored rather than fatal |
| `TERMHUB_TTS_VOICE_DIR` | `~/.claude/piper-voices` | piper: directory holding `<voice>.onnx` + `<voice>.onnx.json` |
| `TERMHUB_KOKORO_PYTHON` | `~/.local/kokoro-venv/bin/python` | kokoro: interpreter with `kokoro_onnx` + `soundfile` |
| `TERMHUB_KOKORO_DIR` | `~/.claude/kokoro` | kokoro: directory holding `kokoro-v1.0.onnx` + `voices-v1.0.bin` |
| `TERMHUB_TTS_IDLE_MS` | `600000` (10 min) | How long the resident kokoro worker stays loaded with nothing to say. It holds ~750 MB |
| `TERMHUB_WAKE_WORD` | `sputnik` | The spoken wake word for voice commands |
| `TERMHUB_NTFY_TOPIC` | — | ntfy topic for idle notifications. Wins over `<data dir>/notify.json`; unset and unconfigured means no pushes. **The topic is the secret** — anyone who knows it can read them |
| `TERMHUB_NTFY_SERVER` | `https://ntfy.sh` | Point at a self-hosted ntfy instead |
| `TERMHUB_PA_URL` | `http://127.0.0.1:7300` | The personal assistant's dashboard, proxied at `/pa/` (Host rewritten to the PA's loopback address, `X-PA` forwarded). **Empty disables it.** Anyone who can reach termhub can reach the PA through it — no new capability, since they already have shells; see `AGENT.md` → *The PA proxy* |
| `TERMHUB_ALLOWED_HOSTS` | — | Extra hostnames (comma-separated) termhub accepts in `Host` on `/api/*`, `/pa/*` and websockets. **Exact match** — case-insensitive, port and trailing dot ignored, no wildcards or suffixes. Always accepted without it: loopback, IP literals, this machine's hostname / `TERMHUB_MACHINE` (full or first label), and this machine's own MagicDNS name as `tailscale status --json` reports it (`Self.DNSName`, learned at startup). Other `*.ts.net` names are **not** accepted. Needed if you reach termhub by any other name — a custom DNS name, a `/etc/hosts` alias, or the MagicDNS name on a machine where `tailscale` is not on termhub's PATH (otherwise the UI loads but every API call answers 403); see `AGENT.md` → *Security notes* |
| `TERMHUB_PEERS` | — | Other termhub machines for the dashboard's machine strip, `host:port,host:port`. Wins over `<data dir>/peers.json`, which **+ find machines** writes. Also the only machines 🎤 may borrow a whisper server from (below) |
| `TERMHUB_TRANSCRIBE_HOST` / `_PORT` | `127.0.0.1` / `47821` | The [voice-dictation](../voice-dictation) faster-whisper server 🎤 transcribes with (`POST /api/transcribe`). Must run on **this** machine: its protocol hands over a file path. voice-dictation's own `TRANSCRIBE_HOST`/`_PORT` are read as a fallback |
| `TERMHUB_TRANSCRIBE_PEER` | any | Which configured peer may transcribe for this machine when it has no whisper of its own: unset = the first peer whose `GET /api/transcribe?local=1` says it has one; a host or URL = only that peer; `off` = never forward |
| `TERMHUB_TRANSCRIBE` | on | `off` turns server-side transcription off; 🎤 then uses the browser's speech recognition |
| `TERMHUB_SECRETS_PORT` | `7040` | The Keys popup page's loopback port |
| `TERMHUB_SECRETS_SPEC` / `TERMHUB_SECRETS_AUDIT` | `~/.config/termhub/secrets.json` / `secrets-audit.log` | The secrets spec (names, never values) and the audit log |
| `PA_PASSKEYS` | off | `on`: every remote `/api/*` and `/ws/*` request needs the PA's passkey session (`lib/passkeyGate.ts`; the local console is let through). Also read from `termhub/.env`, `personal-assistant/.env` or the repo's `.env`, in that order, so the line the PA reads turns it on here too |
| `TERMHUB_CLAUDE_BIN` | — | A `claude` binary to try first |
| `TERMHUB_NO_WATCHDOG_SETUP` | — | `1`: termhub does not install or re-assert the watchdog when it starts (Linux) |
| `TERMHUB_SERVICE` | `termhub` | Linux: the systemd unit `linux/update.sh` restarts |
| `TERMHUB_WATCHDOG_SERVICE` | `termhub` | Linux: the systemd unit `watchdog/watchdog.sh` checks and restarts |
| `PA_DISPATCH_URL` | `http://127.0.0.1:<PA_DISPATCH_PORT>` | With `PA_PASSKEYS=on`: the PA dashboard the Keys API asks whether this browser has a passkey session (`lib/secretsApi.ts`) |
| `PA_DISPATCH_PORT` | `7300` | The port in that default URL. This and `PA_DISPATCH_URL` are also read from the same three `.env` files as `PA_PASSKEYS` |
| `OPENCODE_BIN` | `~/.opencode/bin/opencode` when present, else `opencode` on PATH | The opencode CLI termhub runs to read opencode's model list and an opencode session's model, found as the PA finds it (`lib/opencodeBin.ts`). Also read from `termhub/.env`, `personal-assistant/.env` or the repo's `.env` |
| `PASSWORD_STORE_DIR` | `~/.password-store` | Linux: the `pass` store the Keys page keeps its secrets in (under `termhub/`) |

Set by termhub for its own children, not by you: `JARVIS_CF_URL` (an opencode session's capture
endpoint, read by `opencode/jarvis-core-four.js`), `TERMHUB_KOKORO_MODEL` / `TERMHUB_KOKORO_VOICES`
(the model files `lib/kokoro_helper.py` loads, from `TERMHUB_KOKORO_DIR`), and
`TERMHUB_WATCHDOG_ESCALATION=1` (put on the escalated Claude Code run; nothing reads it).

On Linux set these with `systemctl --user edit termhub`; on Windows via `setx` + restart the task.

## Files

| Path | Purpose |
|---|---|
| `sessiond.js` | **Persistent supervisor**: HTTP API + terminal WebSocket; its sessions' PTYs live in ptyd (loopback) |
| `lib/ptydClient.ts`, `lib/ptyHost.ts` | sessiond's client for ptyd, and where a production sessiond keeps its PTYs (ptyd, the only host) |
| `lib/launch.ts` | What this machine's tiers run (front runtime, ptyd), asked by the scripts and `server.js` alike |
| `lib/archive.ts`, `lib/restore.ts` | The session archive (`sessions.json`) and the command that brings an archived agent session back |
| `lib/update.ts` | The ⟳ Update check and the update command the front runs |
| `lib/passkeyGate.ts` | Passkey sessions at the front when `PA_PASSKEYS=on` |
| `lib/transcribe.ts`, `lib/clientLog.ts`, `lib/serveUrl.ts` | 🎤 speech-to-text, the browser's error log, the published URL read off Tailscale Serve |
| `lib/cursorModel.ts`, `lib/cursorTranscript*.ts` | Cursor sessions: model and transcripts |
| `front.js` | **Swappable front**: serves the static UI + reverse-proxies `/api/*`, `/ws/term/*` and `/ws/voice` to `sessiond`, and `/pa/*` to the personal assistant |
| `lib/secrets.ts` | The secrets store: names, descriptions, readers and allowed requesters in `~/.config/termhub/secrets.json` (never a value); values in `pass` under `termhub/`, written on stdin |
| `lib/secretsApi.ts`, `web/keys.js` | Run tab > Keys: `GET /api/secrets` (status only) and `POST /api/secrets/{add,set,clear,spec,spec-remove}`; remote callers need a passkey session |
| `lib/secrets-cli.ts`, `lib/secretsPopup.ts` | The command line (`list`, `status`, `request`, `set`, `clear`, `spec-add`, `spec-remove`, `set-missing`, `serve`) and the loopback-only popup page on `127.0.0.1:7040` (`TERMHUB_SECRETS_PORT`) it opens on a desktop |
| `lib/paProxy.ts` | The `/pa/*` proxy to the personal assistant's loopback dashboard (`TERMHUB_PA_URL`) |
| `server.js` | Single-process dev entrypoint — runs both tiers in one process (`npm start`) |
| `lib/session.ts` | PTY lifecycle (a client of ptyd), attach/snapshot, size ownership across browsers |
| `lib/screenMirror.ts` | Headless-xterm copy of each session's screen, serialized at the current size for reconnecting browsers |
| `lib/claudeModel.ts` | Locates a Claude session's transcript and tails it for the model label (`modelLabel` in `/api/sessions`; no longer shown in the sidebar) |
| `lib/opencodeApi.ts` | Talks to an opencode TUI's own HTTP API (termhub launches each with `--port`): model, turns, and its event stream |
| `lib/opencodeModel.ts` | Fallback for an opencode session with no API port — reads the model via `opencode export` |
| `lib/opencodeBin.ts` | Which opencode CLI to run: `OPENCODE_BIN`, else `~/.opencode/bin/opencode`, else PATH (the PA's order) |
| `lib/exec.ts` | `POST /api/exec`: runs one argv (no shell) with a cwd, timeout and output cap and returns `{code, stdout, stderr}` — how the personal assistant makes another machine do something without typing at a shell |
| `lib/machinePower.ts` | `GET/POST /api/machine/power`: the ⏻ button in the sidebar footer restarts this machine. *Restart* asks systemd (then `sudo -n systemctl`), and forces it if that hangs or the machine is still up 2 min later; *Force restart* types Alt+SysRq+S/U/B into the keyboard's evdev node (the termhub user must be in the `input` group; needs `kernel.sysrq` 1 or bit 128), then tries `sudo -n` on `/proc/sysrq-trigger`. Confirmed by typing the machine name. Windows: `shutdown /r` |
| `lib/sessionEnv.ts` | `POST /api/sessions {env?, unsetEnv?}`: variables set/removed on top of termhub's own environment for that session (and kept for its restore), answered with `envApplied: true` — how the personal assistant starts a run that may not push without push credentials |
| `lib/sessionLinks.ts` | `POST /api/sessions {links?}` / `PATCH {links?}`: the card, PA run, factory job, step, story and PR a session belongs to (ids only; anything else dropped, never a refusal), kept for its restore, returned in `GET /api/sessions` and shown as links in the sidebar; `/api/info` `features` has `session-links` |
| `lib/coreFour/memory.ts` | Memory & skills of an agent session (D40): memory files loaded, nested, read or written and skills offered and used, from a Claude transcript (fed with the core-four tally) or an opencode captured system prompt; `memory` in the core-four view |
| `lib/coreFour/index.ts` | The core four (context, model, prompt, tools) of any agent session, one core for both harnesses (D37): `harnessFor(kind)`, the panel's view and the footer line, the control route (a Change applied live or by restart-and-resume), the dumps and the model stack |
| `lib/coreFour/capture.ts` | The capture store: each model call's system prompt and tools (one variant per distinct pair), model, effort, usage and speed, and the skills an opencode agent loaded (by call id), kept in `<data dir>/core-four/<id>.json` (30 days) |
| `lib/coreFour/proxy.ts` | The `/cf/<id>/<upstream>/` pass-through proxy; an upstream table (name → base URL and wire format): `anthropic` (Claude Code), `openrouter` (opencode) |
| `lib/coreFour/wire/anthropic.ts` | The Anthropic Messages wire: request summary, streamed usage, Claude list prices and windows |
| `lib/coreFour/wire/openai.ts` | The OpenAI Chat Completions wire as OpenRouter speaks it: request summary, streamed usage (cached and reasoning tokens, OpenRouter's reported cost) |
| `lib/coreFour/wire/summary.ts` | The one request-summary shape both wires produce (system, tools, model, effort, sizes, variant hash) |
| `lib/coreFour/mcp.ts` | The `core_four` tool as a tiny MCP server (JSON-RPC over Streamable HTTP POST) at `/cf/<id>/mcp`, for both harnesses |
| `lib/coreFour/toolsTs.ts` | Tools as TypeScript declarations |
| `lib/coreFour/change.ts` | The one Change both harnesses take, parsed and checked |
| `lib/coreFour/stack.ts` | The model stack: load and check `model-stack.json`, resolve prices and contexts, the default tier |
| `lib/coreFour/render.ts`, `files.ts` | The four as markdown files (context.md, model.md, system-prompt.md, tools.md), for a live or closed session through its harness |
| `lib/coreFour/harness/types.ts` | The Harness interface (`kind`, `controls`, `spawn`, `view`, `current`, `entries`, `apply`) and shared types |
| `lib/coreFour/harness/claude.ts` | Claude Code: the transcript read incrementally, its entries, the proxy env, the `--mcp-config` for `core_four`, the Change as flags and env (restart + `--resume`) |
| `lib/coreFour/harness/opencode.ts` | opencode: its API view (real cost), the model registry, `opencode export`, its config (plugin, OpenRouter through the proxy, the `jarvis` MCP server), provider keys, the live steer, the default tier |
| `web/coreFour.js` | The core-four footer and panel: one renderer, driven by the session's `controls` |
| `opencode/jarvis-core-four.js` | The opencode plugin termhub loads (`OPENCODE_CONFIG_CONTENT`): sends the system prompt of each call the proxy does not capture (`JARVIS_PROXIED`) and each `skill` tool call's name to `/cf/<id>/_record`, applies `/cf/<id>/_steer` (model, effort, agent, own or appended prompt, output cap, tools) |
| `model-stack.json` | The model stack: tiers (harness claude or opencode, model, perf, thinking, maxTokens, note), the default tier and the Claude → opencode `equivalents` |
| `lib/resources.ts` | `GET /api/resources`: this machine's RAM (total minus available), swap, the disk under the home directory and NVIDIA GPU memory (`nvidia-smi`, cached 15 s), with the `warn`/`danger` levels the sidebar's resource strip turns amber/red at; a part that can't be read is `null` and left out |
| `lib/shell.ts` | The session shell: `defaultShell()`, and `shellArgs(shell, {noRc})` — `POST /api/sessions {noRc: true}` starts it without rc/profile files (bash `--norc --noprofile`, zsh `-f`, fish `--no-config`, pwsh/powershell `-NoProfile`, sh/dash with `ENV` removed, cmd `/D`) so they can't re-export what `unsetEnv` removed; answered with `rcSkipped: true\|false` (false for a shell it doesn't know, which then starts normally) and kept for the session's restore |
| `lib/requestGuard.ts` | The browser guard on every `/api/*`, `/pa/*` and `/ws/*` request, on both tiers: `Host` must name this machine (DNS rebinding), no foreign `Origin` (CSRF, websocket hijacking), and a state-changing request needs `X-Termhub: 1` and a non-form Content-Type (`/api/exec`: JSON only) |
| `lib/transcripts.ts` | Read-only `/api/claude/transcripts` + `/api/claude/transcript`: lists and serves `~/.claude/projects/*/*.jsonl` for the personal assistant on another machine |
| `lib/claudeTranscript.ts` | Reads the last turn from that transcript and decides whether it's waiting on you |
| `lib/summarize.ts` | Condenses a turn into speakable prose (`claude -p --model haiku`, with a local fallback) |
| `lib/tts.ts` | Speech synthesis — kokoro or piper, engine selection, voice discovery, WAV rendering, small LRU |
| `lib/kokoro_helper.py` | The resident kokoro worker `lib/tts.ts` spawns: loads the model once, takes text on stdin, writes WAV on stdout |
| `web/theme.css`, `web/nav.js` | Copies of the personal assistant's design system and layer switcher; `test/theme.test.js` fails on drift, `npm run sync-theme` re-copies |
| `web/voiceCommands.js` | Wake-word matching and command parsing (pure, no DOM — see `test/voiceCommands.test.js`) |
| `lib/voiceHub.ts` | Watches armed sessions and broadcasts `waiting`/`busy` over `/ws/voice` |
| `lib/limit.ts` | Concurrency gate bounding the synthesis / `claude -p` children sessiond will fork |
| `lib/idleState.ts` | The idle state machine — working / waiting / limited — as a pure function |
| `lib/idleHub.ts` | Runs that machine once a second over every agent session; logs episodes, keeps each session's agent time, pushes to your phone |
| `lib/idleStore.ts` | The append-only episode log (`<data dir>/idle/YYYY-MM-DD.jsonl`), its rollups and the cached all-time totals |
| `lib/notify.ts` | ntfy client — best-effort, never throws, silent when no topic is configured |
| `web/dashboard.html`, `web/dashboard.js`, `web/dashboard.css` | The agent-time dashboard served at `/dashboard` (per machine and all machines merged) |
| `lib/peers.ts` | Other termhub machines: the configured list, tailnet discovery, and reading their idle data |
| `test/peers.test.js` | Peer-list and discovery-filter tests |
| `test/idle.test.js` | Idle state-machine and episode-log tests |
| `test/voiceCommands.test.js` | Wake-word and command-parser tests (`npm test` runs every `test/*.test.js` in parallel via `../scripts/run-tests.js`; skip/serial lists with reasons in `test/runner.config.js`) — no framework, no deps |
| `lib/state.ts` | Deployment state (`state.json`) + pid-file helpers shared by the tiers and scripts |
| `lib/dirs.ts` | Directory autocomplete for the new-terminal dialog |
| `lib/recents.ts` | Recent-directory persistence |
| `lib/bind.ts` | Tailscale-address detection |
| `lib/paths.ts` | Per-user data directory resolution |
| `lib/clipboard.ts` | Native OS clipboard image staging, and whether this host has a clipboard at all |
| `lib/uploads.ts` | Saving attachments: files into the session cwd, images into `<data dir>/attachments/` |
| `web/` | xterm.js single-page UI (sidebar, key bar, dialogs) + vendored xterm assets |
| `windows/start.ps1` | Boots both tiers and publishes the front via Tailscale Serve (run by the scheduled task) |
| `windows/update.ps1` | Safe updater, single-port or blue/green (run from any terminal; terminals survive) |
| `windows/ptyd.ps1`, `restart-front.ps1`, `restart-sessiond.ps1`, `start-http.ps1` | ptyd's build and task; restart one tier; switch to plain-HTTP mode |
| `linux/update.sh`, `linux/ptyd-unit.sh` | The Linux updater (what ⟳ Update runs) and ptyd's unit |
| `windows/common.ps1` | Shared PowerShell helpers (state, pid files, health checks) |
| `linux/`, `windows/` | Installers + the systemd service definition |
| `AGENT.md` | Detailed install / troubleshooting guide |

## Troubleshooting

- **ptyd fails to build** — needs cargo and a C toolchain for its linker. Linux: `build-essential`.
  Windows: Visual Studio Build Tools (Desktop development with C++). Then
  `node scripts/build.js --only ptyd` from the repo root, or let the installer run `ptyd.ps1 -Ensure`.
  sessiond does not start if ptyd cannot be reached.
- **Bound to loopback / unreachable from other devices** — no Tailscale IP detected. Set
  `TERMHUB_BIND` to this machine's tailnet IP (`tailscale ip -4`).
- **Session disappeared after a reboot** — expected; the shells live in ptyd's memory. They come back
  as *Restorable*.
- **On iPhone the page zooms when typing** — inputs use 16px font to avoid this; if it still
  happens, ensure you're on the current build (hard-refresh the tab).
- **Garbled output / wrong size** — the terminal refits on focus, rotate, and keyboard
  show/hide; switch sessions or resize to force a refit.
- **🔊 says speech is unavailable** — `GET /api/voice/status` tells you which half is missing:
  `tts.available` false means neither engine is usable — no kokoro venv/model under
  `TERMHUB_KOKORO_DIR` **and** no `piper` on `PATH` (or no usable `.onnx` in
  `TERMHUB_TTS_VOICE_DIR` — note that partially-downloaded voice files are skipped on purpose).
  `tts.engine` says which one won. `summarizer.available` false only means summaries will be
  trimmed locally instead of by `claude -p`, which still speaks fine.
- **Announcements sound robotic** — you're on piper. `tts.engine` in `/api/voice/status` will
  say so; kokoro wasn't found. If it *is* installed, check that `TERMHUB_KOKORO_PYTHON` can
  `import kokoro_onnx` — a worker that fails to load demotes the engine to piper for five
  minutes rather than failing the announcement.
- **A voice command wasn't heard** — commands only fire on the *final* transcript, and only
  when the utterance **begins** with the wake word. "We launched Sputnik in 1957" is dictation,
  by design. If the wake word landed but the command didn't parse, termhub says "didn't catch
  that" and drops it — it will never type a half-heard command at the agent.
- **Armed but never speaks** — announcements come from Claude Code's transcript, so the session
  must be `kind: claude` (arming also takes cursor, and opencode with an API port, which speak from
  their own sources) and Claude must actually be
  writing one. If Claude warns in the terminal that transcript saving is off, it was started as
  a child of another Claude session and writes nothing; termhub strips the inherited
  `CLAUDE_CODE_*` identity from every terminal it spawns to prevent exactly that, so this should
  only show up for a `claude` you launched some other way. A session that's mid-tool-call is
  never announced either — that's deliberate.

See [AGENT.md](./AGENT.md) for a deeper walkthrough.
