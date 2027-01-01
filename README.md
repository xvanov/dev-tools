# dev-tools

Internal tooling for AI-assisted workflows: push-to-talk dictation, batch transcription/summarization, and Claude Code utilities.

## Tools

| Tool | Description |
|------|-------------|
| [bootstrap](./bootstrap/) | One-shot provisioning for a new Linux machine (Raspberry Pi / Ubuntu): base packages, Node.js, Tailscale, a GitHub login + git repos, and the dev-tools — all from one script |
| [voice-dictation](./voice-dictation/) | Push-to-talk voice transcription via faster-whisper → auto-paste (Windows + Linux) |
| [summarize-recording](./summarize-recording/) | Transcribe and summarize audio recordings via Azure OpenAI |
| [claude-ctx-statusline](./claude-ctx-statusline/) | Shows context window usage in the Claude Code status bar |
| [keep-awake](./keep-awake/) | Keeps a Windows session awake (F15 tap + execution-state) so it never idle-logs-out; auto-starts at logon |
| [termhub](./termhub/) | Mobile-friendly web terminal over Tailscale — one server per machine; open/reattach shell sessions, incl. Claude Code (Windows + Linux) |
| [desktop](./desktop/) | Jarvis desktop shell (Tauri 2, plan 7.6): the stack's browser shell in its own window, tray, notifications for what needs you, work/personal switcher (Windows + Linux) |
| [ptyd](./ptyd/) | Rust terminal host for termhub (plan 5.1): owns the PTYs and speaks sessiond's session protocol; the only PTY host (node-pty retired, plan Exit 5) |
| [local-agent](./local-agent/) | A private coding agent on this machine: Qwen4-35B-A3B on the local GPU with OpenCode, started on demand from Jarvis or the terminal (Windows) |
| [jarvisd](./jarvisd/) | Jarvis core on Bun (plan 4.1, [docs/native/JARVISD.md](./docs/native/JARVISD.md)): one compiled executable that runs the PA worker and its supervisor, and termhub's front |
| [disk-janitor](./disk-janitor/) | Safe, scheduled reclamation of rebuildable disk space (package caches, unused Docker images/build cache, aged temp/cache); whitelist-only, never touches user data (Windows + Ubuntu/Debian) |
| [personal-assistant](./personal-assistant/) | Context layer over Outlook/Teams/GitLab/meetings that distils asks into typed commitments, dispatches them to Claude Code sessions you can attach to, and drafts the reply when the work lands |
| [ios-messages](./ios-messages/) | Decrypt messages from an iPhone backup (iMazing/iTunes), export every conversation as text, sort property chats into tenants / landlords / contractors (house group chats included), and pseudonymize them consistently across chats |

## CI

[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs each tool's tests on Linux and
Windows in parallel (no macOS, plan D14), only for the tools a change touched (path-filtered; "Run
workflow" runs all). Covers personal-assistant, termhub, ptyd (cargo fmt/clippy/test, then the
termhub protocol conformance suite against the built binary), and ios-messages. No secrets are used.

## Install (the whole stack, Windows)

One command installs or reinstalls the stack on a Windows machine: the personal assistant on
jarvisd, termhub (jarvisd front, ptyd), and their scheduled tasks,
then starts and verifies them (plan 7.7). It needs git, Node 24+ and Tailscale, checks for
Rust with MSVC and the Claude Code and gh logins, and names anything it cannot install itself.

```powershell
git clone git@github.com:xvanov/dev-tools.git C:\repos\dev-tools
powershell -NoProfile -ExecutionPolicy Bypass -File C:\repos\dev-tools\install.ps1
```

`-DryRun` prints every step and decision and changes nothing; `-Reinstall` also re-registers the
tasks and restarts the services (run from a normal shell, it keeps a correct task that was
registered from an elevated one, which only an elevated shell may change, and names a wrong one). It is idempotent and keeps data: the SQLite store, state under
`%LOCALAPPDATA%`, every `.env` line (it only appends the new-system defaults `PA_RUNTIME=jarvisd`,
`PA_DB=sqlite`, `TERMHUB_FRONT=jarvisd`, `TERMHUB_PTYD=1` where nothing sets them) and every vault
entry (on a fresh machine it generates the store and backup keys into Windows Credential Manager,
never printing them). The tasks come from each tool's own installer. It also installs Jarvis's Claude Code
skills (`jarvis-build`) into `~\.claude\skills` as the Linux bootstrap does; `-SkipSkills` (or `SKIP_SKILLS=1`) skips that. The Linux twin comes later
(D23); Linux boxes use [bootstrap](./bootstrap/) today.

## Quick start

Clone:

```bash
git clone https://github.com/xvanov/dev-tools.git
cd dev-tools
```

### Bootstrap a new Linux machine (Raspberry Pi / Ubuntu)

Provision a fresh box end-to-end — base packages, Node.js, Tailscale, a GitHub
login + your git repos, and the dev-tools — with one self-contained script. Flash
Ubuntu, then:

```bash
scp bootstrap/pi-setup.sh <user>@<pi>:~/
ssh <user>@<pi>
TS_AUTHKEY=tskey-auth-xxxx ./pi-setup.sh
```

See [bootstrap/README.md](./bootstrap/) for options. Re-runnable and idempotent.

### Voice dictation (Windows)

```powershell
cd voice-dictation
Set-ExecutionPolicy -Scope Process Bypass
.\windows\install.ps1
```

Press `Ctrl+Alt+V` to record. Recording auto-stops on silence; transcript is cleaned up and pasted at the cursor.

### Voice dictation (Linux)

```bash
cd voice-dictation
./linux/install.sh
```

Bind `~/.local/voice-dictation/voice-toggle.sh` to `Ctrl+Alt+V` in keyboard settings.

### summarize-recording

```bash
cd summarize-recording
python -m venv .venv
source .venv/bin/activate   # Windows: .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
# Set AZURE_OPENAI_* or AZURE_FOUNDRY_* in repo-root .env
python summarize-recording.py run recording.mp3
```

### Claude context status line

```powershell
cd claude-ctx-statusline
.\install.ps1
```

Restart Claude Code to see `Ctx: 30k/200k (15%)` in the status bar.

### keep-awake (Windows)

```powershell
cd keep-awake
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1
```

Starts immediately and auto-starts at every logon (hidden). Remove with `.\install.ps1 -Uninstall`.

### termhub (web terminal over Tailscale)

Install on each machine you want terminal access to:

```bash
cd termhub
./linux/install.sh        # Linux (systemd user service)
# Windows: .\windows\install.ps1  (elevated PowerShell)
```

Then open `http://<machine-tailscale-ip>:7000` in a browser tab per machine (works on your
phone). Open terminals, switch between them, scroll back, and reattach after disconnects.
Mobile-friendly, with an on-screen key bar (Ctrl-C, arrows, Esc, Tab) and a one-click
Claude Code launcher.

### personal-assistant (Windows)

```powershell
cd personal-assistant
.\windows\install.ps1
copy .env.example .env        # fill in the Entra client id, Anthropic and GitLab keys
node bin\pa.js login
node bin\pa.js doctor
```

Then `pa brief` for what's on you, `pa do <id>` to hand a piece of work to a Build agent (Claude
Code, or opencode for other models) in its own worktree, and `pa draft <run>` for the reply when it lands.

### ios-messages

```bash
cd ios-messages
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt
python ios-messages.py pipeline --refresh --export
```

Decrypts the newest iPhone backup, exports every conversation, sorts tenant, landlord and
contractor chats into datasets and writes a pseudonymized copy plus a leak report under `~/Documents/ios-messages`.

## Repo layout

```
dev-tools/
├── bootstrap/                # provision a new Linux machine (Pi/Ubuntu) end-to-end
├── voice-dictation/          # real-time dictation (recorder + overlay + warm server)
├── summarize-recording/      # transcribe + Azure summarization CLI
├── claude-ctx-statusline/    # Claude Code statusLine helper
├── keep-awake/               # Windows keep-session-awake helper
├── termhub/                  # web terminal over Tailscale (agent + hub + xterm.js UI)
├── desktop/                  # Jarvis desktop shell (Tauri 2, plan 7.6)
├── ptyd/                     # Rust terminal host for termhub (plan 5.1)
├── jarvisd/                  # Jarvis core on Bun: PA worker, supervisor, termhub front (plan 4.1)
├── disk-janitor/             # scheduled, whitelist-only disk reclamation
├── personal-assistant/       # context layer: ingest → distil → recall → dispatch → draft
├── ios-messages/             # iPhone backup → text export → tenants/landlords/contractors → anonymize
├── schemas/                  # JSON Schemas of the objects the parts exchange (plan 1.1)
├── scripts/                  # repo-wide test runner, build pipeline, git hooks
└── docs/native/              # the native plan (PLAN.md) and its design notes
```

Each tool has its own README (jarvisd's is [docs/native/JARVISD.md](./docs/native/JARVISD.md)), requirements, and install scripts.
