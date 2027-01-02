# local-agent

A coding agent that runs on this machine: [Strata](https://github.com/Niko1221/Strata) serves
Qwen4-35B-A3B from the GPU, RAM and SSD together, and [OpenCode](https://opencode.ai) is the agent.
Prompts and code stay on the machine. Windows, one user, one request at a time.

## Use

```powershell
local-agent start          # about a minute
local-agent code C:\repos\some-repo
local-agent stop
```

`install` puts the `local-agent` command in `~\.local\bin`; before that, run `.\local-agent.ps1` in this folder.

| Command | What it does |
|---|---|
| `start` | pauses what shares the graphics card, loads the model, waits until it answers |
| `stop` | unloads the model and starts again what `start` paused |
| `status` | is it up, memory, GPU (`-Json` for programs) |
| `code [--think none\|low\|high] [dir] [args]` | OpenCode in a folder, starting the model if needed; `code . run "fix the tests"` is one-shot |
| `share on\|off` | let your other machines use the model over Tailscale, see below |
| `bench` | speed and memory, about a minute; leave the machine alone meanwhile, the model uses the CPU too |
| `logs` | the end of the server's and the engine's log |
| `install [-Jarvis]` | API key, OpenCode config, the on-demand task, the command; `-Jarvis` see below |
| `uninstall [-Purge]` | undo `install`; `-Purge` also removes the engine and the model |

`start` pauses `pa-voice`, audio capture, voice dictation and Ollama: with them on the card there is not
enough graphics memory. While Ollama is off, Jarvis's voice fast lane uses `azure/pa`, a cloud model.
`-KeepOthers` leaves them running. It does not touch the browser: Firefox can hold 2 GB of the card. Set it to Power saving in
Settings > System > Display > Graphics, and start the model after that, because it takes its share of the card when it loads.

OpenCode asks before it edits a file or runs a command. `--auto` turns that off: use it only in a repo
whose state you can throw away. OpenCode has no sandbox.

**Keep Windows' energy saver off** (Settings > System > Power & battery > Energy saver). It also works on mains power,
it overrides the power mode, and it cuts the speed to about a third. `start` and `code` warn when it is on.

## Thinking level

`none` answers at once, `low` is the default (`think` in `config.json`), `high` reasons longest. Set it for a session
with `--think`, or press Ctrl+T inside OpenCode to change it for the next message. OpenCode shows the level beside the
model's name; nothing there means the server's own default, which is low.

## In Jarvis

- **New terminal** in termhub lists `local-agent code` with each thinking level. They start the model when it is off.
  Without `--auto` the agent asks before it edits or runs anything.

- **Build page → Local model**: state, last speed, Start and Stop. `pa local-model status|start|stop` does the same.
- **Model stack**: the `local` tier in termhub, for a session on this model. Start the model first.

`install -Jarvis` makes the tier work: it links OpenCode to `~/.opencode/bin` and `~/.local/bin` and writes the local provider to
`~/.config/opencode/opencode.json`, unless a file is already there. It records what it made in
`jarvis-links.json`, and `uninstall` removes only that. In a Jarvis session other providers can be picked;
`local-agent code` offers the local model only.

## From another machine

**In the browser**: open this machine's termhub over the tailnet and start a `local-agent code` session there. Files,
agent and model are all on this machine, and nothing else needs to be set up.

**On the other machine's own files** (Linux, OpenCode 1 or 2, python3, curl): OpenCode runs there and the prompts,
with the code they quote, travel to this machine's model over Tailscale.

```powershell
local-agent share on       # here; prints the address. 'share off' ends it
```
```bash
bash dev-tools/local-agent/client.sh setup https://<this-machine>.<tailnet>.ts.net:8443   # there; asks for the key
local-agent code --think low ~/some-repo
```

The key is the `api-key` file in `%LOCALAPPDATA%\local-agent`. The server still listens on 127.0.0.1 only; Tailscale
Serve carries it to the tailnet, never to the internet, and every request but `/health` needs the key. If the model is off,
`code` starts it through this machine's termhub, which pauses the same things as a start here. One request runs at a
time, so two people or two sessions wait for each other.

## Settings

`config.json` here; a `config.json` in `%LOCALAPPDATA%\local-agent` overrides its keys for one machine.
Run `install` again after a change to the port, alias or context. The server always listens on 127.0.0.1 and
always needs the key: the script fixes both, and no setting changes them. `share on` adds a Tailscale address in front.

| Setting | Value | Why |
|---|---|---|
| quantization | UD-IQ4_XS, 32 GB | fits 64 GB of RAM with room for an editor and a browser |
| context | 256K, int8 KV | above 32K Strata keeps part of the cache in RAM, so it costs little speed; see Measured. OpenCode's own prompt takes about 8K of it |
| chats kept while a longer one is loaded | from about 1K tokens (`conversation-cache-side-prefix=1024`) | Strata's default treats a new chat of up to about 16K as a side request and keeps nothing of it, so each turn read it all again: 4 s at 4.5K, 7 s at 10K, now 0.2 to 0.6 s. Strata warns that the engine does not list this option; the engine has it |
| drafting | MTP, 4 tokens ahead (`spec=4`) | the model's own draft head; 4 ahead averaged 85 tok/s, 3 ahead 81, which is within the noise |
| expert cache | automatic | Strata fills the free graphics memory and keeps 512 MiB in reserve |
| GPU share of uncached experts | 20% (`pcie-frac=0.2`) | left alone, the engine moves this work to the GPU when the CPU is busy and does not move it back. 5% and 45% are both slower |
| thinking | low | see Thinking level |

## Measured

RTX 3000 Ada Laptop 8 GB, Core Ultra 9 185H, 64 GB DDR5, 2027-01-01, energy saver off, on mains power. `bench.py`: three
coding prompts of 220 tokens each and one prompt of 6,455 tokens. `evaluate.py`: ten small coding tasks with hidden tests.

| | Energy saver off | Energy saver on |
|---|---|---|
| Generation | 85 tok/s (73 to 95, nine runs) | 33 |
| Generation after the long prompt | 71 tok/s (58 to 84) | 26 |
| Reading a prompt | 1,480 tok/s | 820 |
| Coding tasks, thinking none | 37 of 40 over four runs, about 40 s a run | 10 and 9 of 10, 90 and 118 s |
| Coding tasks, thinking low | 7 of 10 in 110 s (one run) | 9 of 10 in 535 s, before the GPU share was fixed |
| Coding tasks, thinking high | 9 of 10 in 188 s (one run) | not run |
| Graphics memory free, lowest | 965 MiB | 681 MiB |
| RAM available, lowest | 19 GB | 19 GB |

The first run after a start is the slowest. Answers vary a little from run to run even at temperature 0, so one run of ten
tasks moves by one or two; the levels are not ranked by these numbers.

Context size, same day, Firefox and Teams closed. "Nearly full" is one prompt of about 90% of the context, with a fact near its
start that the answer had to repeat; it did at every size. Memory left is Windows' commit limit, which other programs share.

| Context | Generation | Generation, nearly full | Reading it all | Memory left, lowest |
|---|---|---|---|---|
| 32K | 96 tok/s | 92 tok/s | 21 s | 12.5 GB |
| 64K | 90 | 85 | 40 s | 11.4 GB |
| 128K | 89 | 84 | 68 s | 9.8 GB |
| **256K** | 88 | 74 | 150 s | 7.9 GB |
| 512K | 86 | 54 | 349 s | 5.0 GB |

The model itself goes to 1M; that was not tried, for lack of memory. If other programs run short, set 128K in `config.json`
(`context` and `--context` in `args`).

Also tried, and not better: letting the engine choose the GPU share, `spec=5`, keeping the CPU work on the performance cores
(slower), and keeping only 256 MiB of graphics memory in reserve. llama.cpp b13876 reached 33 tok/s with the energy saver
on, as Strata did then; it has not been measured with it off.

## Install on a new machine

NVIDIA GPU with 8 GB, 64 GB of RAM, 50 GB free on an NVMe drive.

1. Strata's terminal build into `%LOCALAPPDATA%\local-agent\strata` (`STRATA_DATA_DIR`), from its
   [releases](https://github.com/Niko1221/Strata/releases). Check the published SHA-256.
2. `npm install --prefix %LOCALAPPDATA%\local-agent\opencode opencode-ai@1.19.6`
3. Both `UD-IQ4_XS` files of `unsloth/Qwen4-35B-A3B-GGUF` from Hugging Face into
   `models\unsloth-Qwen4-35B-A3B\UD-IQ4_XS`. Check their SHA-256.
4. `.\local-agent.ps1 install -Jarvis`, then `start`. The first start prepares the model and downloads the engine, so run
   Strata's own `launch` once by hand first: this script starts it offline.

## Undo

`.\local-agent.ps1 uninstall -Purge` stops the model, starts again what was paused, and removes the task, the key,
the OpenCode configs and links it wrote, the engine and the model. Three folders are left, made by the programs
themselves: `%LOCALAPPDATA%\Strata`, `%APPDATA%\Strata` and `~\.local\share\opencode` (OpenCode's sessions, so your
conversations). Delete them by hand. No driver, PATH, firewall, power or WSL setting was changed.

## What it keeps on disk

- OpenCode saves every conversation in `~\.local\share\opencode`, code excerpts included.
- Strata writes a conversation to `conversation-spill` when its RAM cache is full (2 GB or four conversations) and reads it back
  in about 0.15 s, so a bigger RAM cache gains little; `stop` deletes the folder.
- The server runs with Strata's offline mode on. That is the program's own promise, not a firewall rule.
