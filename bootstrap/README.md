# bootstrap

One-shot provisioning for a **new Linux machine** (built for a Raspberry Pi
running Ubuntu, works on any Ubuntu/Debian arm64/amd64 box). Takes a
freshly-booted machine to: base packages → Node.js → Tailscale (joined) → a
GitHub login (gh) + your git repos → the Claude Code CLI → the dev-tools worth running
headless → a check that termhub actually ended up reachable over the tailnet.

## Windows: the whole stack

On Windows the bootstrap is the repo's root `install.ps1` (plan 7.7): clone, then run it.

```powershell
git clone git@github.com:xvanov/dev-tools.git C:\repos\dev-tools
powershell -NoProfile -ExecutionPolicy Bypass -File C:\repos\dev-tools\install.ps1 -DryRun   # see the plan
powershell -NoProfile -ExecutionPolicy Bypass -File C:\repos\dev-tools\install.ps1
```

It installs what it can (npm dependencies, the pinned Bun, the jarvisd and ptyd
builds), writes the new-system `.env` defaults only where nothing sets them, creates the SQLite
store and its vault keys on a fresh machine, registers the tasks through each tool's own
installer (PA, termhub and its watchdog, ptyd), starts everything and checks it
answers at HEAD. It cannot install git, Node 24+, Tailscale or Rust with the MSVC build tools,
or log in to Claude Code and gh: it names those under "Needs you" and stops before changing
anything if a required one is missing. Re-running is safe; `-Reinstall` re-registers the tasks
and restarts the services, keeping the store, `.env` files and vault entries. `-SkipSkills` leaves
`~\.claude\skills` alone; `-Voice` also installs the PA's local voice (`install-voice.ps1`, NVIDIA GPU).

## 0. Flash Ubuntu (once, from another machine)

Use **Raspberry Pi Imager** → *Ubuntu Server (64-bit)*. In the imager's advanced
options (gear icon) set the hostname, enable SSH, and create a user — so the Pi
comes up reachable with no monitor. Boot the Pi, then `ssh <user>@<pi>`.

## 1. Get an auth flow ready

- A **Tailscale auth key** for an unattended join — create one at
  <https://login.tailscale.com/admin/settings/keys> (reusable/ephemeral as you
  like). Without it the script falls back to an interactive browser login.
- Your **GitHub login** — the script installs the `gh` CLI and runs
  `gh auth login`, an interactive device-code flow: it prints a one-time code
  and a URL, you approve it in any browser. gh then becomes git's credential
  helper (no SSH key to manage).

## 2. Run the bootstrap

Copy just the one script over and run it:

```bash
scp bootstrap/pi-setup.sh <user>@<pi>:~/
ssh <user>@<pi>
TS_AUTHKEY=tskey-auth-xxxx ./pi-setup.sh
```

It pauses once for the GitHub login (copy the code, approve in a browser), then
clones your repos and installs each tool from the clone. Re-running is safe —
every step skips work already done.

## What it does

| Step | Detail |
|------|--------|
| Hostname | `NEW_HOSTNAME` (optional) via `hostnamectl` |
| Base pkgs | `git curl ca-certificates gnupg jq build-essential python3` (build-essential is cargo's linker for ptyd) |
| Node.js | `NODE_MAJOR` (default 24) via NodeSource, with a fallback to the distro's `nodejs`/`npm`; refuses anything older than 22.18, which termhub and the PA need to run their `.ts` sources |
| Tailscale | official installer + `tailscale up` (auth key, else interactive; non-fatal if it fails) |
| GitHub | installs `gh`, runs `gh auth login` (device-code flow), wires gh as git's credential helper, rewrites `git@github.com:`→HTTPS, sets `user.name`/`user.email` from your GitHub account, clones `REPOS` into `REPO_ROOT` |
| Claude Code | installs the CLI via the native installer (`curl -fsSL https://claude.ai/install.sh \| bash`) if not already present — needed for termhub's watchdog escalation (`watchdog/watchdog.sh`) |
| Tools | runs each tool's own `linux/install.sh` (default: `termhub`, `claude-ctx-statusline`) |
| Skills | when a dev-tools clone is present, runs `personal-assistant/integrations/claude-code/install-skills.js`, which installs Jarvis's Claude Code skills (e.g. `jarvis-build`) into `~/.claude/skills` (Claude Code and opencode read it), pointed at this checkout's `pa`; any non-empty `SKIP_SKILLS` skips it. On Windows the root `install.ps1` does the same (`-SkipSkills` skips it) |
| Linger | `loginctl enable-linger` so systemd `--user` services (termhub) survive logout |
| Reachability check | confirms termhub answers on `http://<tailscale-ip>:7000` (`TERMHUB_PORT` if it listens elsewhere); if it only came up on loopback (e.g. it started before Tailscale finished joining), restarts it and re-checks |

## Configuration

All via environment variables (see the header of `pi-setup.sh` for the full list):

```bash
TS_AUTHKEY=tskey-auth-xxxx \
REPOS="xvanov/dev-tools" \
REPO_ROOT="$HOME/repos" \
TOOLS="termhub claude-ctx-statusline" \
NEW_HOSTNAME=pi-lab \
  ./pi-setup.sh --skip-upgrade
```

Flags: `--skip-upgrade` (skip `apt upgrade`), `--yes` (reserved; kept for
compatibility — the GitHub login is always interactive when needed), `--help`.

## After it finishes

- termhub: `http://<tailscale-ip>:7000` (from any device on the tailnet, incl. your phone).
- Check the service: `systemctl --user status termhub`.
