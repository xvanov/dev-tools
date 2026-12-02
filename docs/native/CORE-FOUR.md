# Core four in Jarvis (plan H)

Status: done, 2026-12-02 (H1–H9). Source: the `ia3-1` lesson repo ("Agentic Engineering Primitives", IndyDevDan,
cloned at `~/ia3-1`, `harness_engineering/core-four/`), a Pi extension that exposes an agent's **core four**:
context, model, prompt, tools. Builds on BUILD-ENRICHMENT.md (A–G), which already made each Build agent a
configured core four (profiles). Decision D34 in PLAN.md.

## Beside the core four: memory & skills, evals & Loop (D40)

The core four is the *per call* part of Jarvis's harness. Between calls, **memory & skills** decide what reaches future
context (CLAUDE.md, AGENTS.md, the auto-memory MEMORY.md, skills); after calls, **evals & Loop** grade the work and act
on the grade. Both are shown beside the core four: a fifth panel tab in Run, and sections on each Build card, with a
timeline and a per-recipe Evals summary on the Build page. See [HARNESS.md](HARNESS.md).

## The idea

Every coding agent is context + model + prompt + tools. Jarvis already **configures** all four before a
Build run (profiles: model, effort, prompt appended to `agent-prompt.md`, MCP set and allow/deny rules).
It does not **show** what actually reached the model, and in Run it can only read the model. ia3-1's
point is that the four must be visible as they really are, live, with numbers, not as the settings we
asked for.

ia3-1's own split matches ours:

- **in-loop agent** (a human drives it) = **Run**: a termhub terminal running Claude Code. Here we both
  observe and **control** the four.
- **out-loop agent** (runs on its own, human near the loop) = **Build**: one agent per task. Here we
  **observe**; control stays where it is (the profile, before the run starts).

## Concept by concept

| ia3-1 | What it does | Jarvis before | Taken? |
|---|---|---|---|
| `/context` | the active, compaction-aware conversation; per reply: in/out/cache tokens, cost, running total; header with context fill % | `src/build/track.ts`: totals per agent (main, each subagent), cost, tool calls. No context fill, no per-turn line, no compaction marker. Run: nothing | **Yes**: per-turn usage, context fill (last request's input + cache tokens against the window), compactions, for both Run and Build |
| `/system-prompt` | the effective system prompt, verbatim, with size | Only the part Jarvis appends (`agent-prompt.md` + profile text). Claude Code builds the rest and does not expose it | **Yes, verbatim**, through the capture proxy (below) |
| `/tools` | every wired tool, rendered as TypeScript declarations | Tool *calls* from the transcript; the allow/deny rules we set. Not the list the model was offered | **Yes**: the exact tool list from the request, rendered as TypeScript declarations, with which ones were used |
| `/model-stack` | models as **tiers** (perf, $ in/out, context), alias instead of brand; switch by alias | Profiles pick `haiku/sonnet/opus/fable` + effort; termhub read the model (badge since removed) | **Yes, in Run** (D35): `termhub/model-stack.json` tiers across Claude Code and opencode (~40 models), price and context from opencode's registry. Build runs Claude Code on the subscription, or opencode for an opencode model or tier (H7, D36) |
| footer | `tier  TPS \| cost \| [###---] ctx%` always visible | model badge in the termhub sidebar | **Yes**: a footer under the active terminal: tier (or the model, `(not in stack)`), effort, ctx %, cost, tokens/s, compactions |
| auto-dump on `agent_end` / shutdown | writes context.md, model.md, system-prompt.md, tools.md | end of run copies transcripts + summary.json to `<data>/build-runs/run-<id>/` | **Yes**: the run folder also gets the four (`core-four/`), which also feeds the profile eval (F) |
| `core_four` tool | the agent writes its own four to disk | — | **Yes, both harnesses** (H9): sessiond serves it over MCP (`/cf/<id>/mcp`); Claude Code sees `mcp__jarvis__core_four`, opencode `jarvis_core_four`. It writes files, so read-only Build runs go without it |
| in-loop vs out-loop | `just agent-in-loop` / `agent-out-loop` | Run / Build | Same split, used to decide where control lives |
| `/commands`, `/install` `/prime` `/explain` skills | discovery and onboarding | `pa` verbs, AGENT.md | No |

What Jarvis has that ia3-1 does not, and keeps: cost and wall-clock caps, profiles, the subscription limit
meters, profile eval (F), second opinion (G), the decision queue (D). These are the "control" side for Build.

## How we see the real prompt and tools: the capture proxy

Claude Code does not expose its system prompt or tool list, but it honours `ANTHROPIC_BASE_URL`, and it
keeps a path prefix on that URL. Verified 2026-12-01 on claude 2.1.334 with the subscription login: a
pass-through proxy at `http://127.0.0.1:<port>/cf/<session>` saw `POST /cf/<session>/v1/messages` with the
model, the system prompt (three blocks, ~10 KB) and all tools, and the reply came back normally.

- Hosted by termhub's `sessiond` (the persistent tier, so a front swap does not break it; if sessiond dies
  the terminals die with it anyway). Each Claude session started by termhub gets
  `ANTHROPIC_BASE_URL=http://127.0.0.1:<sessiond port>/cf/<session id>/anthropic` (a path without the
  upstream segment, from sessions started before, still goes to Anthropic).
- **Pass-through only.** Requests go upstream byte for byte (bar `host`, `connection` and `accept-encoding`, so the
  reply is plain SSE we can read usage from). It never changes a request: control goes through Claude
  Code's own commands, so what you see is what the model got.
- Keeps per session: the latest system prompt and tool list (deduplicated by hash, with when each changed),
  and per request: time, model, message count, token usage, time to first token, output tokens/s. Not the
  messages (the transcript has them; storing every request would grow with the square of the length).
- Off switch: `TERMHUB_CORE_FOUR=off` (no env injected at spawn; `/cf/*` still forwards for a session that
  already has the variable). If the proxy cannot reach
  upstream it answers 502 and Claude Code retries, as for any network error.

## Control in Run

Claude Code's own `/model` and `/effort` also save the choice as the default for **every new
session** (verified on 2.1.334: both write `~/.claude/settings.json`, `model` and
`modelSettings.<model>.effortLevel`). So termhub never types them. What it does:

- **compact**: types `/compact [focus]`, only while the agent is waiting on you (termhub's idle hub says
  so), so it never lands mid-turn. It saves nothing.
- **model, effort, permission mode, appended prompt, tool set** (`--tools` built-ins, `--disallowedTools`
  rules): restart. termhub closes the terminal and starts Claude Code again with the changed flags and
  `--resume <session>`, keeping every other flag (MCP config, settings file) and dropping the
  first-message prompt. Flags do not touch the saved defaults. An appended prompt goes in a file
  (`--append-system-prompt-file`) with `--system-prompt-snapshot off`: the CLI otherwise reuses the
  prompt it recorded on the first request, verbatim, on every resume. The capture shows whether the
  change landed (verified: effort and an appended prompt both reached the next request).
- A Build run's terminal is view-only in Run (the relaunch route answers 409 without `force`): Build
  tracks the session by id and its settings belong to its profile.

## Observe in Build

Each run card on the Build board has a **core four** section, read from the run's termhub when opened:
model, effort and thinking as sent, request count and speed, context fill and compactions, what fills
the window, the offered tools (used ones marked), the system prompt verbatim and the tools as
TypeScript. When a run ends, its folder `<data>/build-runs/run-<id>/core-four/` gets `context.md`,
`model.md`, `system-prompt.md`, `tools.md`, `capture.json` (ia3-1's auto-dump) and `memory.json` (Memory &
skills, HARNESS.md), so the four outlive
termhub's 30 days and are there for the profile eval (F).

## opencode, and the model stack (D35)

opencode is the multi-provider harness in Run: through OpenCode Go and its free models it reaches ~40
models (DeepSeek, GPT, Gemini, Kimi, GLM, Qwen, MiniMax, Grok, Claude Haiku…). Its own HTTP API already
gives what Claude Code hides — session totals with the **real** provider cost, per-message usage, every
model's price, context and effort variants (`/config/providers`), the tools offered per model
(`/experimental/tool`). What it does not give is the system prompt (for OpenRouter calls the capture proxy
records it exactly, H9), and its
`/api/session/:id/model` switch does not take: the terminal UI sends its own model with every message
(verified on 1.18.15: the reply still came from the old model, and a restart with
`--session <id> -m <model>` keeps the conversation's last model too).

Both gaps close with one plugin, `termhub/opencode/jarvis-core-four.js`, loaded into every opencode
session termhub starts (`OPENCODE_CONFIG_CONTENT={"plugin":[…]}` and `JARVIS_CF_URL`):

- **observe**: `experimental.chat.system.transform` + `chat.params` → the exact system prompt, agent,
  model and effort of each call, recorded in the same capture store as Claude's, for providers the proxy
  does not see (`JARVIS_PROXIED`).
- **control**: `chat.message` runs on each new user message before anything is sent; its message
  carries model, effort variant, agent, extra system text and a tool on/off map. The plugin applies the
  session's *steer* (set from the panel, held by sessiond) to it. Verified: model, agent, appended
  prompt and tools all took effect, live, with no restart.

The **model stack** (`termhub/model-stack.json`) is ia3-1's tier idea across both harnesses: claude
tiers (subscription) and opencode tiers, price and context filled from opencode's registry. The panel's
Model tab and the New terminal dialog offer them.

### ia3-1's mini example, all of it (H6, D36)

ia3-1 runs Pi on OpenRouter with its core-four extension, in-loop (`just agent-in-loop`) and out-loop
(`just agent-out-loop`). Each of its features and where it is in Jarvis:

- **OpenRouter as the provider**: `OPENROUTER_KEY` in the repo `.env`, passed by termhub to every opencode session
  as `OPENROUTER_API_KEY`.
- **The model stack** (eleven tiers, perf normalised to 100, price and context from the registry, thinking and
  `maxTokens` per tier, a tier auto-activated at start, unavailable tiers labelled with why): `termhub/model-stack.json`,
  ia3-1's tiers verbatim plus Claude Code tiers; the default is WORKHORSE (B-) (DeepSeek V4.1 Flash, $0.02/$0.20 per
  million) rather than ia3-1's WORKHORSE (A), to spend little. Switching by alias = the panel's tier buttons, or
  `POST …/core-four/control {tier}`; `reveal` = `model.md` with or without model names; the footer shows the tier.
- **`--system-prompt` (full override)**: the steer's `systemPrompt`, applied by the plugin to the main agent's calls.
- **`/context`, `/system-prompt`, `/tools`, `/model-stack list` and the `core_four` tool**: `lib/coreFour/render.ts` and `files.ts`,
  same formats (header, per-reply token/cost line with running total, 4,000-character cap unless full, TS
  declarations); the panel's Copy as markdown, Download `<file>.md` and Download all 4 files; the `core_four` tool over MCP (`mcp.ts`).
- **The footer** (tier, average TPS, cost, context meter): as above; TPS is output tokens over reply time minus tool time.
- **Out-loop agent with its own prompt, excluded tools and a report**: Build. A Build run on an opencode model or tier
  (H7) runs in opencode with its profile as opencode config, is tracked from opencode's store with the real cost, and
  keeps the four in its run folder.
- Not taken: `/commands` and `/core-four` (the panel's tabs are the index), the `/install` `/prime` `/explain` skills
  (opencode already reads `.claude/skills`).

Verified 2026-12-02 against OpenRouter (total spend under a cent): the default tier activated on a bare `opencode`;
an own system prompt cut the 32 KB prompt to 87 characters and the model obeyed it; a 400-token cap reached the
request; a Build-style run wrote its file, called `core_four` (four files written) and Build's tracking read its
three tool calls and $0.0007 from opencode's store.

### Pi vs opencode (research, 2026-12-01)

Not interchangeable. **Pi** exposes the core four most completely from inside (`getSystemPrompt`,
`getAllTools`, and `before_provider_request` sees the exact outgoing request for any provider — a capture
proxy built in) but has no HTTP server: termhub would drive it through an extension or its stdin/stdout
RPC mode, and it has no built-in subagents or permission rules. **opencode** is the more complete product
(HTTP server and event stream that termhub already uses, subagents, per-agent permissions, MCP) but hides
the system prompt from its API and its v2 server API is still marked experimental; termhub uses its v1
routes plus the plugin. Neither replaces Claude Code on the subscription (Pi bills a Pro/Max login as
per-token extra usage; opencode's Claude provider runs Claude Code underneath). opencode can replace its system
prompt fully (an agent's `prompt` in config, or the plugin), so "hides the system prompt" is about reading it,
which the plugin covers. Decision (D36): opencode is the multi-provider harness for Run and Build.

## One core, two harnesses (D37)

Both harnesses have the same four, so the code that knows *what* the four are is shared, and each
harness only says *how* to read and change them. termhub's core-four code lives in `termhub/lib/coreFour/`:

| file | what it is | harness-specific? |
|---|---|---|
| `index.ts` | the facade sessiond and session.ts use: `harnessFor(kind)`, dumps, control, stack | no |
| `capture.ts` | the capture store: record a request summary, variants (prompt + tools by hash), views, persistence, the helper-call regex (title, summary, compaction) | no |
| `proxy.ts` | the pass-through proxy at `/cf/<session>/<upstream>/…`: forwards untouched, records via a wire format | no |
| `wire/anthropic.ts`, `wire/openai.ts` | one wire format each: request → summary (model, effort, system, tools, max tokens), SSE → usage, time to first token, tokens/s | per wire format |
| `wire/summary.ts` | the one request-summary shape both wire formats produce for the capture store | no |
| `toolsTs.ts` | JSON schema → TypeScript declarations | no |
| `change.ts` | the one **Change** both harnesses take: `{tier, model, effort, agent, systemPrompt, appendPrompt, maxTokens, tools: {name: bool}, permissionMode, clear}`, parsed and checked; `compact` is an action beside it | no |
| `stack.ts` | the model stack: load, check, resolve against a price/context registry; `equivalents` (a Claude alias → an opencode model) | no |
| `render.ts` | the four as markdown from normalised **Entries** (ia3-1's formats) | no |
| `files.ts` | assemble the four files for a live or closed session through its harness | no |
| `mcp.ts` | the `core_four` tool as a tiny MCP server at `/cf/<session>/mcp`, used by both harnesses | no |
| `memory.ts` | Memory & skills: the instruction/memory files and skills that reached an agent, from the transcript or captured prompt (HARNESS.md) | no |
| `harness/types.ts` | the **Harness** interface | — |
| `harness/claude.ts` | Claude Code: transcript tally and entries, proxy env, `--mcp-config`, relaunch (restart + `--resume`) | yes |
| `harness/opencode.ts` | opencode: API view, registry, `opencode export`, plugin env, provider keys, live steer, default tier | yes |

The **Harness** interface (each adapter implements all of it):

- `kind`, and `controls`: which Change fields apply `live`, which need a `restart`, which are `unsupported`
  (the panel and the control route read this; nothing else hard-codes a harness's abilities)
- `spawn(session, env, command)` → env and command additions at start (capture, plugin, MCP, keys, the initial
  Change: `JARVIS_STEER` or the stack's default tier)
- `view(session)` → the transcript half of the core-four view (context, turns, totals, tps)
- `current(session)` → the Change in force (from the command line and env, or the held steer)
- `entries(source)` → the normalised conversation for dumps, from a live session or a closed one
  (`{harness, agentSession, capture, cwd}`)
- `apply(session, change, actions)` → applies a Change: live (opencode: the steer) or by restart (claude: flags
  and env, `--resume`); returns what was done, or the restart to perform
- `record?(session, rec)` (opencode only) → a plugin's record of one model call, into the capture store

Parity, after D37: every Change field works on both, live on opencode and by restart-and-resume on Claude Code
(its own `/model` and `/effort` would change the global default): tier, model, effort, agent (`--agent`),
own system prompt (`--system-prompt-file`), appended prompt, output cap (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`),
tools on/off (`--disallowedTools`), permission mode (Claude only; opencode reports it unsupported). Both are
captured by the same proxy (opencode's OpenRouter traffic goes through `/cf/<id>/openrouter/…`), both get
the `core_four` tool over MCP, and both keep their Change across a sessiond restart.

One HTTP route controls both: `POST /api/sessions/:id/core-four/control` with a Change (and `compact`,
`force`). One route dumps any session, live or closed:
`GET /api/core-four/dump?harness=claude|opencode&agent_session=<id>&capture=<termhub id>&cwd=<dir>[&full=1]`
(Build keeps a finished run's four through it, for both harnesses).

## Steps

- [x] H1–H3 (termhub) (c83963a). The capture proxy in sessiond, the transcript tally, the footer and the panel
  (Context, Model, Prompt, Tools), and the Run controls (compact live; restart-and-resume for the rest).
- [x] H4 (Build) (e87df04). Compactions in `track.ts`, the core-four section on the run card
  (`GET /api/build/:id/core-four`), the end-of-run `core-four/` snapshot.
- [x] H5 (opencode + model stack) (4ac8013). The opencode plugin (prompt capture, steer), the opencode core-four
  view and live controls, the model stack and its New terminal presets.
- [x] H6 (ia3-1 parity in Run) (ec61fc1). OpenRouter key, ia3-1's stack with default tier, thinking and output caps, own
  system prompt, the four as markdown (panel, plugin `core_four` tool), tier footer with TPS.
- [x] H7 (Build on opencode) (0f8dcba). Runs on an opencode model or tier: launch with the profile as opencode config,
  tracking from opencode's store with real cost, the four in the run folder.
- [x] H8 (one core, two adapters, D37) (b2d336c, 9a565d7). `termhub/lib/coreFour/` shared, `harness/claude.ts` and
  `harness/opencode.ts`; every Change field on both; one control route, one dump route; Build treats both alike.
- [x] H9 (capture and tool parity, D37) (5632d63, 10e04d5). opencode's OpenRouter calls through the same proxy (`wire/openai.ts`:
  exact prompt and tools, OpenRouter's reported cost, time to first token); `core_four` over MCP for both; effort
  reaches the provider (the plugin applies the model's variant options in `chat.params`: setting the message's
  variant alone sent no reasoning setting); the real cost of an opencode session or Build run is OpenRouter's
  reported figure when larger than opencode's own (a live call: $0.00118 reported, $0.0003 by opencode), so the
  cost cap counts real money.
