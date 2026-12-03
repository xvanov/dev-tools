# Setup — where every value comes from

Click-by-click. Each section ends with the line to paste into `.env`.

`.env` lives at `C:\repos\dev-tools\personal-assistant\.env`. Start it by copying the template:

```powershell
cd C:\repos\dev-tools\personal-assistant
copy .env.example .env
notepad .env
```

On Linux it is `personal-assistant/.env` in your clone, and `linux/install.sh` writes it from the
template (mode 600); the commands below are the same with `/` for `\` (`node bin/pa.js doctor`).

Format is `NAME=value` — no quotes, no spaces around the `=`, one per line. It is gitignored.

Microsoft 365, GitHub and Jira need nothing in `.env` at all: each goes through a login that
already exists on the machine. Jira works better with an API token, and that does not go in
`.env` either — the dashboard asks for it under **Needs a credential or sign-in** and stores it in the OS keyring:
Windows Credential Manager, or the Secret Service on Linux (or `pa secret set PA_JIRA_API_TOKEN`).
A Linux box with no keyring (`pa doctor`: `secret store … DEGRADED`) stores it in `.env` instead.

---

## 1. Microsoft 365 — the claude.ai connector

There is no app registration. Mail, calendar and Teams are read through the **claude.ai
Microsoft 365 connector**, which a headless `claude -p` can call with your own sign-in. What it
may read is decided by IT on the connector's enterprise app (*M365 MCP Client for Claude*);
until IT assigns you to it, sign-in fails with `AADSTS50105`.

1. In Claude Code, type `/mcp`.
2. Pick **claude.ai Microsoft 365** → **Authenticate**, and finish the browser sign-in.
3. Back in a terminal:

```powershell
node bin\pa.js login     # calls the connector's get_me and records who "me" is
node bin\pa.js doctor    # the "microsoft 365" line lists how many scopes IT granted
```

Optional knobs, all with working defaults:

```
PA_TEAMS_CHANNELS=mentions        # channel posts kept only when they name you; or all / off
PA_M365_POLL_SECONDS=180          # mail + Teams
PA_M365_CALENDAR_POLL_SECONDS=900
```

### What this does *not* get you

- **Teams meeting transcripts.** The connector is granted the scope, but the tenant switches
  Graph transcript access off. Meetings are recorded locally instead, which needs nobody's
  permission.
- **Sending.** The grant is read-only. Approved drafts open prefilled in Teams or Outlook, and
  you press Send there.

---

## 2. Anthropic — `ANTHROPIC_API_KEY` (optional)

The model is what turns messages into commitments and writes reply drafts. **You can skip this
step.** With no key, every model call runs through a headless `claude -p` on your own Claude
Code login (see `src/llm.ts`) — no separate billing, nothing to create. `pa doctor` shows which
route each pass uses on its `model · <pass>` lines. Set a key only if you would rather bill the API directly.

**pa on a subscription of its own.** If you switch Claude subscriptions, pin pa to one so its
connectors do not vanish with the switch. Give it a Claude Code config folder of its own and sign
that folder in once:

```powershell
$env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\.claude-pa"
claude          # then /login with pa's account, and /mcp → claude.ai Microsoft 365
```

Then set `PA_CLAUDE_CONFIG_DIR=~/.claude-pa` in `.env` and restart the worker
(`Stop-ScheduledTask pa-worker; Start-ScheduledTask pa-worker`, or on Linux
`systemctl --user restart pa-worker`). Only pa's own `claude -p`
calls use it: agent runs dispatched through termhub keep the login of the machine they run on,
and the PA chat session runs in termhub on your default login. `pa doctor` names the account on
its `claude login` line. Connect connectors in a browser signed in to that same account, or
claude.ai answers "Account mismatch".

To bill the API directly instead, set a key:

1. Open **<https://console.anthropic.com/settings/keys>** and sign in. (It may redirect to
   `platform.claude.com` — same place.)
2. Click **Create Key**.
3. Name it `personal-assistant`. Pick your workspace if you are asked.
4. **Copy it immediately.** The key is shown exactly once; close the dialog and you have to
   revoke it and make another. It starts with `sk-ant-`.
5. The account needs a payment method on file or requests fail — **Settings → Billing**.

```
ANTHROPIC_API_KEY=sk-ant-...
```

> This is a real secret. It is in `.env`, which is gitignored — do not paste it into a commit,
> a chat, or a screenshot.

### Other providers

Any pass can run on Azure OpenAI, OpenAI, OpenRouter, DeepSeek or a local OpenAI-compatible
server instead: set its `*_MODEL` variable (or `PA_MODEL` for all of them) to `provider/model`, e.g.
`PA_RECONCILE_MODEL=azure/gpt-5.4`, and give the provider its key with `pa secret set
OPENROUTER_API_KEY` (Azure reuses `AZURE_OPENAI_ENDPOINT` / `AZURE_OPENAI_API_KEY` from step 3).
The README's *Models and providers* has the full list. Two limits: `PA_CONNECTOR_MODEL` stays on
Claude Code (Microsoft 365 and the Jira connector need its logins), and a non-Claude model's cost
is recorded as unknown unless you give its price in `PA_MODEL_PRICES`. Run `pa doctor` after any
change: it prints one line per pass and refuses a pass whose backend cannot do its job.

### Cost

Every captured item over 40 characters (a Teams DM, self-chat note or mention from 6) that may
create tasks gets one model call, on `claude-sonnet-5-5` by default: about $0.02 a call, less
within a pass, which reads the project list from the prompt cache. `PA_DISTILL_EFFORT=low` is the
default and is the right lever; leave `PA_DISTILL_MODEL` alone. Watch it for the first few days
with `pa doctor` — the "awaiting distillation" number tells you how much is queued.

---

## 3. Embeddings and rerank — optional, improve search

Without embeddings, search is full-text only: excellent at names, ticket ids and `GridHelpers`,
weaker when you phrase a query differently from the message you are looking for. Without the
reranker, results keep their fused order and carry no absolute relevance score.

Both live on the Azure AI resource whose endpoint and key are in the repo-root `.env`
(`AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, shared with `summarize-recording`).

**Embeddings.** The resource needs an embedding deployment; `text-embedding-3-large` with
`PA_EMBED_DIMENSIONS=1536` fits the `vector(1536)` column. Set its deployment name as
`PA_EMBED_DEPLOYMENT`. To find it: <https://ai.azure.com> → your project → **Deployments** — the
deployment name is the one *you* gave it, often not the model name.

**Rerank.** Deploy `Cohere-rerank-v4.0-fast` (pay per use, about $2 per thousand searches) on the
same resource:

```
az cognitiveservices account deployment create -n <resource> -g <resource-group>   --deployment-name cohere-rerank-v4-fast --model-name Cohere-rerank-v4.0-fast   --model-version 1 --model-format Cohere --sku-name GlobalStandard --sku-capacity 200
```

Capacity is a rate limit, not a price: 1 unit is one request and 1,000 tokens a minute, and one
search sends about 40 documents. At capacity 1 every search after the first in a minute is
throttled. The deployment name defaults to `cohere-rerank-v4-fast` (`PA_RERANK_DEPLOYMENT`);
`PA_RERANK=0` turns reranking off.

`pa doctor` probes both rather than trusting the config: a wrong deployment name looks exactly
like a working one until results quietly get worse.

Skipping this entirely is a legitimate choice. Nothing breaks.

---

## 4. Everything else

These have working defaults and need no accounts:

| Variable | Default | Change it if |
|---|---|---|
| `PA_DATABASE_URL` | `postgres://pa:pa@127.0.0.1:5433/pa` | never, unless you moved the database |
| `PA_TERMHUB_URL` | `http://127.0.0.1:7000` | termhub runs on a different port |
| `PA_REPOS_ROOT` | `C:\repos` (Windows), `~/repos` (Linux) | your repos live elsewhere |
| `PA_PG_TOOLS` | `wsl:Ubuntu` (Windows); set by `linux/install.sh` | the store moved between a native cluster (`native`) and the container (`docker:pa-postgres`) |
| `PA_TEAMS_CACHE_DIR` | the new Teams client's cache (Windows); none (Linux) | you want to try a Teams web cache on Linux (experimental) |
| `PA_CLAUDE_COMMAND` | `claude --dangerously-skip-permissions` | you want dispatched sessions to ask before acting |
| `PA_TRANSCRIBE_PORT` | `47821` | you changed voice-dictation's server port |
| `PA_AUDIO_ENABLED` | `1` | set `0` to disable recording entirely |
| `PA_FFMPEG` | `ffmpeg` (on PATH) | `pa meeting import` cannot find ffmpeg (audio and video imports; transcript files need none) |
| `PA_IMPORT_MAX_MB` | `512` | the dashboard's import upload limit; `pa meeting import <file>` has none |
| `PA_RETENTION_RAW_DAYS` | `180` | you want raw mail and chat bodies kept for longer or shorter |

### The rest, by area

Settings the sections above and the README do not cover. Each is read by `src/config.ts` from the
environment, then `personal-assistant/.env`, then the repo's `.env`, unless the row says
**env only**: those are read from the process environment alone, on purpose (the row says why), so a
line in `.env` does nothing. The supervisor, which does not load `src/config.ts`, reads its own
settings from the same three places.
A *secret* goes in the OS keychain with `pa secret set <NAME>` (the `.env` files still work).
`<data dir>` is `%LOCALAPPDATA%\personal-assistant` on Windows, `~/.local/share/personal-assistant`
on Linux (`PA_DATA_DIR`).

**Store and backups**

| Variable | Default | What it does |
|---|---|---|
| `PA_WORKTREES_ROOT` | `<data dir>/worktrees` | Where dispatched and Build runs get their git worktrees |
| `PA_SQLITE_PATH` | `<data dir>/pa.sqlite` | The store file when `PA_DB=sqlite` |
| `PA_SQLITE_KEY` | empty (not encrypted) | With `PA_DB=sqlite`: set, the file is encrypted (SQLCipher) with this key. Keep it in the keychain or the gitignored `.env`, never in a commit |
| `PA_SQLITE_SNAPSHOT_MINUTES` | `60` | With `PA_DB=sqlite`: the backup pass refreshes the rolling snapshot `pa-latest.sqlite` once it is older than this |
| `PA_SQLITE_SLOW_MS` | `250` | SQLite statements slower than this are logged (a slow one stalls the whole process) |
| `PA_BACKUP_EVERY_HOURS` | `24` | How often the backup pass takes a dump |
| `PA_WSL_DISTRO` | `Ubuntu` | Windows: the WSL distro that hosts Postgres; `pg_dump` runs inside it, and `PA_PG_TOOLS` defaults to `wsl:<this>` |

**Audio capture and the meeting gate**

| Variable | Default | What it does |
|---|---|---|
| `PA_AUDIO_DIR` | `<data dir>/audio` | The spool capture writes into and processing reads from |
| `PA_AUDIO_PYTHON` | the venv at `<data dir>/venv` | The Python that runs `audio/capture.py` and `audio/process.py` |
| `PA_AUDIO_SAMPLE_RATE` | `16000` | Capture sample rate, Hz |
| `PA_AUDIO_ROLL_MINUTES` | `15` | Capture starts a new file every this many minutes |
| `PA_AUDIO_EPISODE_GAP_SECONDS` | `90` | Speech separated by a longer silence than this becomes separate recordings |
| `PA_AUDIO_SPEAKER` | the system default output | A case-insensitive regex over output device names; the first match is the one recorded as "the other side". Like `PA_AUDIO_MIC`, the Linux capture unit carries it (re-run `linux/install.sh` after changing it), and `audio/capture.py` also reads it from `personal-assistant/.env` or the repo's `.env`, which is how the Windows capture tasks get it (restart them after changing it) |
| `PA_AUDIO_PAUSE_FILE` | `<data dir>/audio.paused` | While this file exists capture records nothing. The meeting gate creates and removes it |
| `PA_AUDIO_GATE_POLL_SECONDS` | `5` | How often the meeting gate checks the calendar and the microphone |
| `PA_AUDIO_GATE_LEAD_MINUTES` | `2` | The gate opens this many minutes before a calendar meeting starts |
| `PA_AUDIO_GATE_GRACE_MINUTES` | `5` | ...and stays open this many minutes after it ends |
| `PA_AUDIO_GATE_CALL_GRACE_SECONDS` | `180` | The gate stays open this long after another app last held the microphone |
| `PA_RETENTION_RAW_AUDIO_HOURS` | `6` | Raw capture files older than this are deleted once processed |
| `PA_IMPORT_CHUNK_SECONDS` | `300` (at least 30) | `pa meeting import`: length of each piece a recording is cut into for the transcriber |

**Teams, Microsoft 365, GitHub, Jira**

| Variable | Default | What it does |
|---|---|---|
| `PA_TEAMS_PYTHON` | the venv at `<data dir>/teams-venv` | The Python that reads the Teams cache (its own venv, so it cannot break capture) |
| `PA_TEAMS_CACHE_DEBOUNCE_MS` | `300` | After a change in the Teams cache, wait for this much quiet before reading it |
| `PA_TEAMS_CACHE_MAX_WAIT_MS` | `1500` | ...but never longer than this after the first change |
| `PA_TEAMS_CACHE_TIMEOUT_MS` | `60000` | A Teams cache read taking longer than this is abandoned |
| `PA_M365_OFF_HOURS_POLL_SECONDS` | `1800` | Microsoft 365 connector poll interval on evenings and weekends (`PA_M365_POLL_SECONDS` the rest of the time) |
| `PA_GH_BIN` | `gh` | The GitHub CLI to run |
| `PA_GITHUB_ORGS` | empty (every org you belong to) | Orgs whose project boards are read, comma- or space-separated |
| `PA_GITHUB_POLL_SECONDS` | `300` | GitHub poll interval |
| `PA_JIRA_CLOUD_ID` | discovered on the first connector pass | Pins the Atlassian cloud id instead |
| `PA_JIRA_POLL_SECONDS` | `900` | Jira poll interval |

**Models and providers**

| Variable | Default | What it does |
|---|---|---|
| `PA_CLAUDE_BIN` | `claude` | The Claude Code CLI used for headless `claude -p` calls |
| `PA_AZURE_CHAT_API_VERSION` | `v1` | API version for `azure/` chat models. `v1` is the version-less API; a dated version uses the per-deployment route |
| `AZURE_FOUNDRY_ENDPOINT` | — | Read when `AZURE_OPENAI_ENDPOINT` is unset, for chat and embeddings alike |
| `AZURE_FOUNDRY_API_KEY` | — | *Secret.* Read when `AZURE_OPENAI_API_KEY` is unset |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Where `openrouter/` models are called |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | Where `deepseek/` models are called |
| `PA_LOCAL_LLM_API_KEY` | none | *Secret.* Sent to the `PA_LOCAL_LLM_URL` server, for one that wants a key |
| `PA_BLOCKS_MODEL` | `azure/pa` (or `PA_MODEL`) | The model that judges whether what someone owes you blocks one of your tasks |

**Search and recall**

| Variable | Default | What it does |
|---|---|---|
| `PA_EMBED_API_VERSION` | `2024-05-01-preview` | Azure API version for embeddings |
| `PA_EMBED_USD_PER_MTOK` | `0.02` | Embedding price per million tokens, as recorded in `llm_spend` |
| `PA_EMBED_CACHE_ENTRIES` | `500` | Query embeddings kept in memory |
| `PA_EMBED_CACHE_ROWS` | `5000` | Query embeddings kept in the cache table |
| `PA_RERANK_CANDIDATES` | `40` | How many fused results the reranker reads |
| `PA_RERANK_TIMEOUT_MS` | `8000` | A rerank call slower than this is dropped and the fused order kept |
| `PA_RECALL_ABSTAIN` | `0.6` | Recall says it found nothing relevant when its best score is below this |

**Worker passes**

| Variable | Default | What it does |
|---|---|---|
| `PA_BLOCKS` | `1` | `0` stops the "does this block one of my tasks" pass |
| `PA_MEMORY` | `1` | `0` stops the memory layer (claims, people and project pages) |
| `PA_MEMORY_MIN_INTERACTIONS` | `4` | A person gets a memory page once this many items, commitments or claims tie them to you |
| `PA_MEMORY_DREAM_HOUR` | `2` | Local hour after which the nightly memory consolidation may run |
| `PA_RECONCILE_EFFORT` | `medium` | Reasoning effort for the reconciler |
| `PA_REPLY_CLOSE_EFFORT` | `low` | Reasoning effort for closing a commitment from your own later reply |
| `PA_REPO_PROFILES_PER_SYNC` | `60` | At most this many repo profiles written per repo-registry sync |
| `PA_ROUTINES` | `1` | `0` stops the worker running routines; `pa routine run` still works |
| `PA_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` |

**Chat, voice and notifications**

| Variable | Default | What it does |
|---|---|---|
| `PA_CHAT_COMMAND` | unset | The PA chat's whole command line, instead of `PA_CHAT_AGENT` + `PA_CHAT_MODEL`. A command that skips permissions is refused |
| `PA_TURN_LOG_DAYS` | `90` | Days the turn log (everything said to Jarvis) is kept |
| `PA_FAST_DECISION_TIMEOUT_MS` | `6000` | The fast lane gives up on a routing decision after this long |
| `PA_DECISION_ENDPOINT` | the Azure chat endpoint | `PA_FAST_ROUTER=decision`: the Azure AI resource hosting Microsoft-Decision-1 |
| `PA_DECISION_DEPLOYMENT` | `decision-1` | ...its deployment name |
| `PA_DECISION_API_KEY` | the Azure key (when no `PA_DECISION_ENDPOINT`) | *Secret.* ...its key; with neither, Entra ID sign-in is used |
| `PA_DECISION_ANSWER_THRESHOLD` | `0.85` | ...the probability above which the fast lane answers a turn itself |
| `PA_VOICE_PYTHON` | the venv at `<data dir>/voice-venv` | The Python that runs `voice/server.py` |
| `PA_VOICE_PORT` | `47830` | The port `voice/server.py` listens on. Set this or `PA_VOICE_URL`, not both: unset, the server takes the port from `PA_VOICE_URL`, and an unset `PA_VOICE_URL` is `http://127.0.0.1:<PA_VOICE_PORT>`. `voice/server.py` reads both from its environment, then `personal-assistant/.env`, then the repo's `.env` |
| `PA_TOASTS` | `1` | `0`: no desktop notification (Windows toast, `notify-send`); the dashboard feed still gets every message |

**Dashboard and passkeys**

| Variable | Default | What it does |
|---|---|---|
| `PA_DISPATCH_HOST` | `127.0.0.1` | The dashboard's bind address. Keep it on loopback: this process starts agents |
| `PA_PASSKEY_SESSION_MIN` | `30` | With `PA_PASSKEYS=on` (environment or `.env` like the rest; termhub reads it from `personal-assistant/.env` too): a passkey session ends after this many idle minutes |
| `PA_PASSKEY_SESSION_MAX_HOURS` | `12` | ...and after this many hours regardless |
| `PA_PASSKEY_STEPUP_SEC` | `120` | How long a step-up passkey check stays valid for the approval it was asked for |
| `PA_ARCH_STACK` | `work` on Windows, else `personal` | Which stack `/architecture` treats as this one (its health dots apply to it only) |

**Build**

| Variable | Default | What it does |
|---|---|---|
| `PA_BUILD_COST_CAP_USD` | `5` | Cost cap of a Build run whose request and profile set none, in notional subscription dollars |
| `PA_BUILD_WALL_CAP_MIN` | `120` | Wall-clock cap of such a run, minutes |
| `PA_CLAUDE_CREDENTIALS` | `~/.claude/.credentials.json` | The Claude Code credentials file whose login the subscription-usage readout queries |
| `PA_USAGE_CACHE` | `<data dir>/usage-last.json` | Where the last subscription-usage reading is kept |
| `OPENCODE_BIN` | `~/.opencode/bin/opencode` when present, else `opencode` on PATH | The opencode CLI for opencode runs. termhub finds it the same way (`termhub/lib/opencodeBin.ts`) |

**Supervisor, runtime and updates**

| Variable | Default | What it does |
|---|---|---|
| `PA_BUN` | the pinned Bun under `jarvisd/.bun/`, else `jarvisd/node_modules` | `PA_RUNTIME=bun`: the Bun executable generations run under |
| `PA_JARVISD_EXE` | the path in `jarvisd/dist/current` | `PA_RUNTIME=jarvisd`: the compiled jarvisd a new generation runs |
| `PA_SUPERVISOR_CONTROL` | `\\.\pipe\pa-supervisor-<port>` (Windows), `$XDG_RUNTIME_DIR/pa-supervisor-<port>.sock` | The supervisor's control socket |
| `PA_LEASE_POLL_MS` | `500` supervised, `15000` otherwise | How often a waiting worker retries the single-owner lease |
| `PA_ONLY_PASSES` | unset (all) | **env only.** Comma-separated pass names (`memory-*` wildcards) the worker runs, and nothing else: for rehearsals on a copy of the store. Environment only because it is meant for one run: a line left in `.env` would stop every other pass of the real worker |
| `PA_ALLOWED_SIGNERS` | `<data dir>/allowed_signers` | The trusted-signers file a self-update checks pulled commits against; when it exists, unsigned commits are refused |
| `PA_REQUIRE_SIGNED` | unset | `1`: refuse unsigned commits even when there is no signers file |
| `PA_E2E_BROWSER` | the newest Playwright Chromium | A Chromium the e2e screenshots try first |

**Set by pa itself.** Not settings; listed so a reader knows what they are. `PA_CHAT_SESSION=1`
(the PA chat's session: `pa` stops prompting), `PA_SUPERVISOR_GENERATION` (a generation's number,
logged), `PA_JARVISD_SELF` and `PA_GENERATION_MODULE` (jarvisd: which executable it is; a test's
stand-in worker), `PA_SUPERVISOR_SOURCE_BUILT` and `PA_BUILT_COMMIT` (baked into a compiled
jarvisd by `scripts/build.js`), `PA_NODE` (the Node the Linux unit was installed with),
`PA_LAUNCH_ROOT` (the launchers' repo root; set by `test/launcher.test.js`), `PA_TESTING` (the test
runner: `.env` files are not read).

---

## 5. Check it

```powershell
node bin\pa.js doctor
```

Every line should read `ok`. What the failures mean:

| Line | Means |
|---|---|
| `postgres ... ECONNREFUSED` | Windows: WSL dropped the distro. `Start-ScheduledTask pa-wsl-keepalive`. Linux: `docker compose up -d` (container) or `sudo systemctl start postgresql@16-pa` (native). |
| `secret store … DEGRADED` (Linux) | no Secret Service: `sudo apt install libsecret-tools` and a running keyring (GNOME Keyring / KWallet). Until then secrets live in `.env`. |
| `sound server … DEGRADED` (Linux) | `pactl` missing: `sudo apt install pulseaudio-utils` (it talks to PipeWire too). |
| `capture units … not installed` (Linux) | `linux/install.sh`, or `PA_AUDIO_ENABLED=0` if this box records nothing. |
| `backup … BROKEN: pg_dump N is older than the server` | Linux: install the matching `postgresql-client-NN`, or `PA_PG_TOOLS=docker:pa-postgres` for the container. |
| dashboard refuses to connect, or a pass runs twice | an old worker outlived a restart: `Stop-ScheduledTask` ends the wrapper, not node. Restart with `Stop-ScheduledTask pa-worker; Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| ? CommandLine -match 'src\\worker\.js' \| % { Stop-Process -Id $_.ProcessId -Force }; Start-ScheduledTask pa-worker`. A second worker waits on a database lock rather than running beside the first. |
| `microsoft 365 — ... /mcp` | step 1 not finished, the connector sign-in expired, or IT has not assigned you |
| `anthropic — not set` | step 2 not done |
| `embeddings — endpoint returned 404` | step 3: wrong or missing deployment name |
| `rerank — endpoint returned 429` | step 3: deployment capacity too low |
| `termhub — ECONNREFUSED` | termhub is not running on this machine |

Then:

```powershell
node bin\pa.js sync      # first real ingest and distillation — takes a few minutes
node bin\pa.js brief
```

And when you want it running by itself:

```powershell
.\windows\install.ps1                      # registers the worker and capture tasks
Start-ScheduledTask pa-worker              # ingest + distil on a timer
Start-ScheduledTask pa-capture-mic         # start recording — your call, and reversible
Start-ScheduledTask pa-capture-loopback
```

On Linux:

```bash
linux/install.sh                                             # the store, the venv, the systemd user units
systemctl --user start pa-worker
systemctl --user start pa-capture@mic pa-capture@loopback    # your call, and reversible
```
