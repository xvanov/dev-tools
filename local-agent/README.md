# local-agent

A coding agent that runs on this machine: [Strata](https://github.com/Niko1221/Strata) serves
Qwen4-35B-A3B from the GPU, RAM and SSD together, and [OpenCode](https://opencode.ai) is the agent.
Prompts and code stay on the machine. Windows, one user, one request at a time.

## Use

```powershell
cd C:\repos\dev-tools\local-agent
.\local-agent.ps1 start          # about a minute
.\local-agent.ps1 code C:\repos\some-repo
.\local-agent.ps1 stop
```

| Command | What it does |
|---|---|
| `start` | pauses what shares the graphics card, loads the model, waits until it answers |
| `stop` | unloads the model and starts again what `start` paused |
| `status` | is it up, memory, GPU (`-Json` for programs) |
| `code [dir] [args]` | OpenCode in a folder, starting the model if needed; `code . run "fix the tests"` is one-shot |
| `bench` | speed and memory, about a minute; leave the machine alone meanwhile, the model uses the CPU too |
| `logs` | the end of the server's and the engine's log |
| `install [-Jarvis]` | API key, OpenCode config, the on-demand task; `-Jarvis` see below |
| `uninstall [-Purge]` | undo `install`; `-Purge` also removes the engine and the model |

`start` pauses `pa-voice`, audio capture, voice dictation and Ollama: with them on the card there is not
enough graphics memory. While Ollama is off, Jarvis's voice fast lane uses `azure/pa`, a cloud model.
`-KeepOthers` leaves them running.

OpenCode asks before it edits a file or runs a command. `--auto` turns that off: use it only in a repo
whose state you can throw away. OpenCode has no sandbox.

## In Jarvis

- **Build page → Local model**: state, last speed, Start and Stop. `pa local-model status|start|stop` does the same.
- **Model stack**: the `local` tier in termhub, for a session on this model. Start the model first.

`install -Jarvis` makes the tier work: it links OpenCode to `~/.opencode/bin` and writes the local provider to
`~/.config/opencode/opencode.json`, unless a file is already there. It records what it made in
`jarvis-links.json`, and `uninstall` removes only that. In a Jarvis session other providers can be picked;
`local-agent code` offers the local model only.

## Settings

`config.json` here; a `config.json` in `%LOCALAPPDATA%\local-agent` overrides its keys for one machine.
Run `install` again after a change to the port, alias or context. The server always listens on 127.0.0.1 and
always needs the key: the script fixes both, and no setting changes them.

| Setting | Value | Why |
|---|---|---|
| quantization | UD-IQ4_XS, 32 GB | fits 64 GB of RAM with room for an editor and a browser |
| context | 32K, int8 KV | the cache stays on the GPU. OpenCode's own prompt takes about 8K of it |
| drafting | MTP | the model's own draft head; about 80% of its guesses are kept |
| expert cache | automatic | Strata fills the free graphics memory and keeps 512 MiB in reserve |
| GPU share of uncached experts | 20% (`pcie-frac=0.2`) | left alone, the engine moves this work to the GPU when the CPU is busy and does not move it back: 24 tok/s for the rest of the session |
| thinking | low | `high` is a variant in OpenCode |

## Measured

RTX 3000 Ada Laptop 8 GB, Core Ultra 9 185H, 64 GB DDR5, 2026-12-31. `bench.py`: three coding prompts of 220 tokens
each and one prompt of 6,455 tokens. `evaluate.py`: ten small coding tasks with hidden tests.

| | Strata, these settings | llama.cpp b13876, best for each column |
|---|---|---|
| Generation | 33 to 35 tok/s (three runs in one session; 40.5 once after a fresh start) | 33.0 |
| Generation after the long prompt | 25 to 27 tok/s | not compared |
| Reading a prompt | 844 to 868 tok/s | 524 |
| Coding tasks, thinking off | 10 of 10 in 90 s; 9 of 10 in an earlier run | 9 of 10 in 139 s |
| Coding tasks, thinking low | 9 of 10 in 535 s, before the GPU share was fixed | not run |
| Graphics memory free, lowest | 681 MiB | 160 (at 33.0 tok/s), 1,009 (at 524) |
| RAM available, lowest | 19 GB | 26 to 27 GB |

llama.cpp's two best numbers come from different settings: 33.0 tok/s read prompts at 275, and 524 generated at 25.6.
Its runs were one each, before a restart of the machine, with more memory free.

The GPU is held back by this laptop, not by the model: under load it reports "SW Thermal Slowdown" at 55 °C and runs
near 850 MHz of 3,105, at 16 W of 35 W. The Windows power mode did not change that. A performance mode in Lenovo
Vantage may; it has not been tried.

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
- Strata writes a conversation to `conversation-spill` when its 2 GB RAM cache is full; `stop` deletes the folder.
- The server runs with Strata's offline mode on. That is the program's own promise, not a firewall rule.
