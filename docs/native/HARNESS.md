# The harness in Jarvis: core four, memory & skills, evals & Loop

Status: live, 2026-12-02. Decision D40 in PLAN.md. Builds on CORE-FOUR.md (D34, D37) and the Loop (D38);
the secrets guard (D41) and child runs (D42) are summarised at the end.

## The model

A **harness** is the control plane around a model: everything that decides what the model sees, what it can do,
and whether its work counts. The owner's framing (synthesised with IndyDevDan's "core four") splits it by *when*
it acts:

| part | when | what it is | in Jarvis |
|---|---|---|---|
| **Core four** | per call | context, model, system prompt, tools: what one model call gets | termhub's capture proxy and transcript tally (`termhub/lib/coreFour/`); CORE-FOUR.md |
| **Memory & skills** | between calls | what the harness loads into *future* context and prompt: instruction and memory files (CLAUDE.md, AGENTS.md, the auto-memory MEMORY.md), skills (packaged instructions loaded on demand), and what Jarvis itself carries from one attempt to the next | detected per session (below) |
| **Evals & Loop** | after calls | grading that decides whether the work counts, and the loop that acts on the grade: retry with a fresh agent, or hand back | the Loop's gate (D38), second opinion, `pa eval build`, CI |

Jarvis names them the same everywhere: **Core four (per call) · Memory & skills (between calls) · Evals & Loop
(after calls)**.

## Where each part shows

**Run (termhub), per terminal.** The core-four panel (click the footer under an agent terminal) has the four tabs
Context, Model, Prompt, Tools, and a fifth, **Memory & skills**: the memory files that reached the agent with their
kind (user, project, local, auto-memory, nested), how they got there (loaded at start, loaded when the agent touched
that folder, read by the agent, in the system prompt) and their size; memory the agent wrote (a Write or Edit to a
memory file); skills offered and used. View only.

**Build (`/factory`), per run card:**

- **Timeline**: a Loop lane and one lane per agent (the main one, each subagent) on one time axis from the first
  attempt's start to the end (or now). The Loop lane shows each attempt in sequence: working, verifying (Jarvis
  checks), blocked (waiting on you); marks for an attempt starting (and why: a retry after failed checks, or a
  continuation after your answer), the done report, local tests and CI finishing, the verdict, a block and its
  answer, the hand-back. Agent lanes show tool calls (red when one failed), compactions and the agent's questions.
  Hover, focus or tap a mark to read it. Marks are bucketed (90 slots across the axis; a slot says how many calls
  and which tools), and an agent with more calls than the 300 kept in detail keeps a per-minute count, so a
  three-hour run draws as fast as a short one. `src/build/timeline.ts`, computed with the board's data.
- **Core four (per call)**: as before (CORE-FOUR.md).
- **Memory & skills (between calls)**: the harness side from termhub's view (or the run folder's
  `core-four/memory.json` once termhub forgot the session), and **what Jarvis put in the first prompt**: the task,
  the Plan card's summary and detail, where it works, the Loop's handover from earlier attempts, and Jarvis's
  standing instructions with the profile's prompt, each with its size (`GET /api/build/<id>/memory`,
  `src/build/memorySkills.ts`).
- **Evals (after calls)**: one list of the grading signals for the run: the Loop gate's verdict, its claims, local
  tests and CI (with the link) for the latest attempt, the second opinion's fused report, `pa eval build` replays of
  this run, and how the run's profile scores in replays; plus a line on the run's recipe from the summary below.
  `src/build/evals.ts forRun`, on each run in `GET /api/build`.

**Build, above the runs: Evals & Loop.** Per recipe (the first attempt's profile), over the last 7, 30 or 90 days:
Loops, **first-try pass rate** (Loops whose first agent passed the code gate, of those that got a code verdict),
passed after a retry, retries used, handed back, unchecked (skipped or unverified), replay pass rate, cost. This is
the feedback signal to watch over time: a falling first-try rate or more hand-backs says a recipe's prompt, model
or tools need work. `GET /api/build/evals?days=30`, `src/build/evals.ts summarize`.

## How memory and skills are detected (and the limits)

Nothing is configured here: the harness's own records are read.

- **Claude Code**: its transcript. `attachment` lines of type `instructions` list the CLAUDE.md files loaded at
  start with path, kind (User, Project, Local, AutoMem, Managed) and content; `nested_memory` is a CLAUDE.md loaded
  when the agent works under its folder; `skill_listing` names the skills offered, `invoked_skills` and `Skill` tool
  calls the ones used. A Read of a memory-like file (CLAUDE.md, AGENT(S).md, MEMORY.md, `~/.claude/projects/*/memory/*.md`,
  `.claude/rules/*.md`) counts as read on purpose, a Write or Edit as memory written. Older transcripts put the files
  in the first user message as "Contents of <path> (…):", which is read too. Parsed incrementally with the core-four
  tally (`termhub/lib/coreFour/memory.ts`).
- **opencode**: its captured system prompt carries "Instructions from: <path>" blocks (AGENTS.md, CLAUDE.md, the
  config's `instructions`), and the skills offered are listed in its `skill` tool's description or (opencode 1.18) the
  system prompt. A `skill` tool call counts as used, by name: the Jarvis plugin's `tool.execute.before` sends the
  call's `name` and call id to the capture (`<data dir>/core-four/<id>.json` `skills`, once per call id), and the
  opencode transcript names the ones still in its message window. A session whose plugin predates this shows a
  call with no name as "(skill tool)".
- **Jarvis's own memory**: Build injects the Plan card's summary and detail (the PA's distilled memory of the ask)
  and, on a retry or continuation, the Loop's handover. It does **not** inject the PA's memory pages or claims into
  Build agents; the PA chat (Ask) uses those, not Build.

Limits, stated plainly:

- Sizes are characters; tokens are estimated as characters / 4. A file read by the agent is sized from the tool's
  reply, which may be a slice of the file.
- Subagents' memory is not read (only the main transcript); a Build run started with lean flags
  (`--setting-sources project,local`, `--disable-slash-commands`) gets no user CLAUDE.md and no skill listing, so
  "0 offered" is correct there, not a gap.
- termhub keeps a session's view 30 days; Build keeps `memory.json` in the run folder at the end of the run. A run
  that ended before this shipped has none, and its prompt file may be gone.
- Evals are what already graded the run: the timeline and the summary never call a model.
- The first-try rate counts only Loops with a code verdict; report runs (gate off, non-code) count as unchecked.

## Guards and child runs (D41, D42)

Two more controls around every Build run, set by Jarvis rather than the model:

- **Secrets guard** (D41, `src/build/secretGuard.ts`): on unless the run's profile sets `secretGuard: off`. The
  agent cannot read `.env` files, keys and credential files with its tools or print them with shell commands;
  programs it runs still load them. Claude Code gets `Read()` deny rules and a PreToolUse hook, opencode
  `permission.read` patterns and a plugin (`src/build/opencode-secret-guard.mjs`). A guard against habit, not a
  sandbox.
- **Child runs** (D42, `src/build/tree.ts`): an agent splits work with `pa run spawn`; `pa run children|wait|budget`
  follow it. Depth at most `PA_BUILD_MAX_DEPTH` (2), at most `PA_BUILD_MAX_CHILDREN` (4) working children per run,
  the root's cost cap shared by the tree (a child is refused under `PA_BUILD_MIN_CHILD_USD`, $0.25, left). Each child
  is an ordinary run with its own Loop; the Build board nests it under its parent.
