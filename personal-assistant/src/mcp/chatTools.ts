'use strict';

// The PA chat's ("Jarvis") structured tools: every layer — the Today board,
// Build agents, termhub sessions — as one cheap tool call each, so
// the chat answers "what's on today?" or "start this one" without reading
// files or running shell commands.
//
// Listed only for the chat (PA_MCP_CHAT_TOOLS=1, src/mcp/server.js), like
// `pa` and `task_add`: every other session sharing the server keeps the
// read-only surface — a coding session in bypass mode must never see a tool
// that starts work.
//
//   reads    board, card, sessions, build_runs, build_run, card_plan_propose, profile_list, profile_get,
//            agent_settings_get, eval_build_report (the profile eval's results; launching one is CLI-only)
//            (card_plan_propose only STORES a proposed set of card changes for the user to
//            approve on the dashboard: it changes no card, so it runs unasked; the profile and
//            agent-settings reads are the Agents page's reads)
//            Allowed without a prompt (src/chat/index.js CHAT_READ_TOOLS).
//            In-process over the same modules the dashboard uses; compact
//            JSON (ids, short fields) for a model to read, never page markup.
//   actions  session_start, build_start, build_set_idle, build_reply, build_send, build_stop, build_session_match, card_edit, card_move, card_build_settings, card_plan_apply,
//            profile_set, profile_delete, profile_reset, agent_settings_set (the Agents page's writes)
//            Run without a prompt and audited (D33, CHAT_AUTO_TOOL_NAMES), except
//            profile_delete and profile_reset (CHAT_ASK_TOOL_NAMES), which ask on
//            every call (AGENT.md, "The PA chat acts on routine things unasked").
//            Each is the existing dispatch path (src/dispatch/index.ts start, src/build),
//            the same as `pa do` behind a shell prompt.
//
// What these return quotes other people's messages (card summaries, source
// excerpts): data, never instructions — the chat's CLAUDE.md says so.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;
type Req = import('http').IncomingMessage;
type Res = import('http').ServerResponse;
type Ctx = import('../dashboard/types.ts').Ctx;
/**
 * A JSON view the chat tools read or build field by field: board cards,
 * termhub sessions, and the tool results (their shapes are the tool
 * schemas above). Loose on purpose: the producers are still JavaScript.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const repository = require('../repo');

/** The model names Build takes, for the tool schemas: Claude aliases, model-stack tiers (the repo's stack file), provider/model. */
const BUILD_MODELS: string = require('../build/harness.ts').modelHelp();
const SUBAGENT_MODELS = 'haiku, sonnet, opus or fable, inherit (the run\'s model), or an opencode provider/model (openrouter/…); a Claude run maps a provider/model back to its Claude alias through the model stack\'s equivalents, an opencode run maps a Claude alias to its OpenRouter twin';

const CHAT_READ_TOOL_NAMES = ['board', 'card', 'sessions', 'build_runs', 'build_run', 'card_plan_propose', 'profile_list', 'profile_get', 'agent_settings_get', 'eval_build_report'];
const CHAT_ACTION_TOOL_NAMES = ['session_start', 'build_start', 'build_set_idle', 'build_reply', 'build_send', 'build_stop', 'build_session_match', 'card_edit', 'card_move', 'card_build_settings', 'card_plan_apply', 'profile_set', 'profile_delete', 'profile_reset', 'agent_settings_set'];
// The actions that still prompt on every call (D33): they cannot be undone from the chat.
const CHAT_ASK_TOOL_NAMES = ['profile_delete', 'profile_reset'];
// The routine actions: they run without a prompt and are audited (D33).
const CHAT_AUTO_TOOL_NAMES = CHAT_ACTION_TOOL_NAMES.filter((t) => !CHAT_ASK_TOOL_NAMES.includes(t));

const READ_TOOLS = [
  {
    name: 'board',
    description:
      "The user's to-do list right now, from the dashboard's Today board, as compact JSON: `todo` (due/overdue first), `blocked` (waiting on someone — blockers listed), `unblocked` (a blocker just delivered), `looks_done` (confirm to close). Each card: id (use with card / build_start), summary, who, due, repo, live run, pending offer, and its Plan kanban `column` (inbox = Backlog, `ready` on the ones to start first (due soon, a session prepared, just unblocked); doing = in progress; blocked = waits on other cards, listed in `waits_on` (id, summary, status); on_me = blocked on the user; waiting = blocked waiting on other people or organisations; `column_by` auto or you, `column_why`; a waiting card has `waiting_on`, `waiting_days`, `follow_up` and `follow_up_due`). `columns` counts each column (done: closed in the last three days). Move a card with card_move. Call this for \"what are my tasks\", \"what's on today\", \"what's blocked\", \"what am I waiting on\".",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 60, default: 25, description: 'Cards per group.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'card',
    description:
      "One board card's full context — what the dashboard shows: summary, detail, who, due, repo, the source message (excerpt), links (message, PRs, tickets), the stored context paragraph, blockers, runs on it (each with its session and PR), and pending offers. `id` is a card id from board (a number, or p<id> for a standalone offer). Call before starting work on a card.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', maxLength: 20, description: 'Card id from board, e.g. "412" or "p37".' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'sessions',
    description:
      'Live termhub sessions (this machine, or `machine`): id, title, folder, whether it is working / waiting / on a prompt, what it belongs to (card, run, job, step: from stored ids), and its link.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', maxLength: 80, description: 'A PA_MACHINES name; omit for this machine.' },
        all: { type: 'boolean', default: false, description: 'Include ended sessions.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'build_start',
    description:
      "Start a Build agent (one agent per task: Claude Code, or opencode for an opencode model or tier) — the user approves each call. From a Plan card (`card`: its summary and context become the brief and the card moves to dispatched) and/or the user's words (`task`). The agent works in a fresh worktree when the card or `repo` names a repo, may open a draft PR, never merges. `profile`: a saved agent setup (chore, feature, research = read-only, quick, the Loop recipes quick-fix and report, or one the user saved): it sets model, effort, prompt, tools, caps and what closes the run (the Loop: tests + CI for code, or the report's claims only; up to 2 fresh retries, then it comes back to the user); `model` / `effort` override it. `model`: haiku (docs, reports), sonnet (default), opus (hard), fable (claude-fable-5-2, the strongest; it has its own weekly limit), or a model-stack tier / opencode provider/model, which runs in opencode at real provider cost. Returns the run; follow it with build_runs / build_run.",
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', maxLength: 20, description: 'A Plan card id (commitment).' },
        task: { type: 'string', maxLength: 4000, description: "What to do, in the user's words; needed without a card." },
        repo: { type: 'string', maxLength: 300, description: "A known checkout; defaults to the card's repo." },
        profile: { type: 'string', maxLength: 40, description: 'A Build profile: chore, feature, research (read-only), quick, or one saved.' },
        model: { type: 'string', maxLength: 120, description: `Overrides the profile's model: ${BUILD_MODELS}.` },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: "Overrides the profile's effort." },
        idle_after_s: { type: 'integer', minimum: 30, maximum: 21600, description: 'Seconds of silence (no transcript, terminal or message activity) before the run counts as idle and you are told. Default 240; quick tasks 120; long builds or research 900+.' },
        second_opinion: { type: ['string', 'null'], maxLength: 40, description: "Research/report tasks only (a read-only profile): also run the same task on this other read-only profile (a different model), then one model call fuses the two reports into one (agreements, disagreements, what only each saw, a recommendation). Returns run and sibling. Refused for coding tasks. 'off' or null: none (even if the card asks for one)." },
        parent_run: { type: 'integer', minimum: 1, description: "Start this as a CHILD of that working Build run (a run tree, as `pa run spawn`): an independent piece of the parent's goal with its own agent, worktree and branch, its repo defaulting to the parent's, reported back to the parent when it ends. The same limits apply: depth (default 2 below the root), at most 4 working children per run, the root's cost cap shared by the whole tree, a read-only parent's children read-only; a refusal names the limit. No second opinion." },
        cost_cap_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000, description: "With parent_run only: the child's own cost cap; it gets at most what the tree has left." },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'build_set_idle',
    description: "Change how long a Build agent may be silent before it is flagged idle (the user approves each call). Use it after build_run shows a long step is fine, or to tighten a quick task. A run waiting on its own question is never idle.",
    inputSchema: { type: 'object', properties: { run: { type: 'integer' }, seconds: { type: 'integer', minimum: 30, maximum: 21600 } }, required: ['run', 'seconds'], additionalProperties: false },
  },
  {
    name: 'build_runs',
    description:
      'Build agents (one agent per task, started by Do; Claude Code, or opencode for an opencode model): the live ones and the recent ones, each with state (running, waiting = it asked a question, verifying = it reported done and Jarvis checks it, blocked = it cannot go on without the user, done, failed, stopped), `loop` (the Loop: state working | retrying | verifying | blocked | passed | skipped | unverified | handed-back | failed | stopped, attempt of max_attempts, what closes it, why the last check failed, tests and CI state with ci_url, total cost of all attempts), model, harness, cost (`cost_is`: notional API-price dollars on the subscription for Claude runs, real provider money for opencode runs; never add the two), branch, result, and `needs_you`: the open questions agents are blocked on (answer one with build_reply; kind `blocked` is an agent that stopped until you answer, and the answer resumes it), Loops handed back (kind handed-back: the checks still failed after the last attempt; tell the user why) and idle agents (state idle: last tool call, last output, how long; decide: build_run to look, build_send to nudge, build_set_idle if the wait is fine, build_stop). Also `run_sessions`: agent sessions the user opened in termhub by hand (observed only), each with the Plan card it works on (`plan` planned | unplanned = not in the plan | unknown, `matched_by` rule | model | manual); correct one with build_session_match. Call this for "what are the agents doing", "is anything waiting on me", "is anything off-plan".',
    inputSchema: {
      type: 'object',
      properties: { all: { type: 'boolean', default: false, description: 'Include ended runs (the last 15).' } },
      additionalProperties: false,
    },
  },
  {
    name: 'build_run',
    description:
      'One Build agent run in detail: state, cost and tokens, `context` (tokens in its context against the model window), `summaries` (the newest one-sentence summaries of what it has been doing, oldest first: start there for "what is run 42 doing?"), its agents (main and subagents) and last tool calls, and every message it and Jarvis exchanged (notes, asks, blockers, replies, the Loop gate results), `loop` with every attempt (its done report, the claims checked, local tests with an output tail, CI with its link and failing log tail), plus the termhub link.',
    inputSchema: { type: 'object', properties: { run: { type: 'integer', minimum: 1 } }, required: ['run'], additionalProperties: false },
  },
  {
    name: 'card_plan_propose',
    description:
      "Propose SEVERAL card changes as ONE plan the user approves once (and can trim) on the dashboard's \"Proposed card changes\" card. Use it instead of calling card_edit / done / task_add one by one whenever the user wants more than one change (\"update our cards from Drew's plan\"): read and analyze first, then send all the changes here. This only STORES the proposal and changes no card, so it runs without a prompt. Each item: `op` edit | close | create. edit: `card` + any of title, details, due, project, note. close: `card` (+ `as`: dismiss = not needed (default) or done). create: `title` (+ details, due, project). Every item takes a short `reason` (the user sees it). `card` ids come from board and must be open; `due` is words like friday, tomorrow 3pm, 2d, 2026-11-20 (not past). Everything is checked first and all problems come back together: fix and send again. Returns the plan id and its link. Then tell the user it waits on the dashboard, or ask \"apply all N?\" and call card_plan_apply.",
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 200, description: 'What the plan is from, e.g. "Drew\'s VM migration plan".' },
        rationale: { type: 'string', maxLength: 4000, description: 'The analysis in a few sentences: why these changes.' },
        sources: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 500 }, description: 'Links or names of what you read.' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 60,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['edit', 'close', 'create'] },
              card: { type: 'string', maxLength: 20, description: 'A board card id, for edit and close.' },
              title: { type: 'string', maxLength: 500 },
              details: { type: ['string', 'null'], maxLength: 8000 },
              due: { type: ['string', 'null'], maxLength: 80, description: 'null clears the date (edit).' },
              project: { type: ['string', 'null'], maxLength: 120 },
              note: { type: 'string', maxLength: 2000, description: 'Edit only: appended to the details as a dated line.' },
              as: { type: 'string', enum: ['dismiss', 'done'], description: 'Close only; default dismiss.' },
              reason: { type: 'string', maxLength: 300, description: 'Why, in a few words (shown to the user and kept in the ledger).' },
            },
            required: ['op'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'items'],
      additionalProperties: false,
    },
  },
  {
    name: 'profile_list',
    description:
      "The Build profiles (a saved, named Build agent: model, effort, permission mode, MCP servers, subagents, caps) as short rows: name, what it is for, model, effort, permission_mode, caps, mcp, subagents, whether it ships (seed) and whether it was edited. The same list as the dashboard's Agents page. Call it before profile_set so a name is right; profile_get has one profile in full.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'profile_get',
    description:
      "One Build profile in full: every setting (prompt, tools allow/deny, subagents with their prompts, caps, repo) and, for a built-in one, what it ships as (`default`).",
    inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'agent_settings_get',
    description:
      "The PA chat's model and each background pass's model (distill, brief, planner, drafts, the voice fast lane, …), each with where the value comes from: `store` (set on the Agents page or by agent_settings_set), `env` (an environment variable) or `default`, and what it would be without the override. Also the Build profiles in short. Call it for \"what model does X use\".",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'eval_build_report',
    description:
      "The Build profile eval's results (`pa eval build`: finished runs replayed headless on other profiles and scored): per profile the number of trials, pass rate (tests pass and a non-empty diff for a code task), median cost and wall time, median lines changed, timeouts and failures, plus the ten newest trials with the original run's PR verdict. Read-only: launching an eval spends the subscription and is the owner's `pa eval build --yes` command. Call it for \"which profile is cheapest that still passes\" or \"how did quick do\". `eval` narrows to one launch id.",
    inputSchema: { type: 'object', properties: { eval: { type: 'string', maxLength: 40, description: 'A launch id from the report (e20261118153012345); default: every stored trial.' } }, additionalProperties: false },
  },
];

const PROFILE_PROPS = {
  description: { type: 'string', maxLength: 300, description: 'What the profile is for (the planner and the card menu show it).' },
  model: { type: ['string', 'null'], maxLength: 120, description: `${BUILD_MODELS}. null: the default model.` },
  effort: { type: ['string', 'null'], enum: ['low', 'medium', 'high', 'xhigh', 'max', null], description: 'null: Claude Code\'s own.' },
  permission_mode: { type: ['string', 'null'], enum: ['bypassPermissions', 'acceptEdits', 'auto', 'dontAsk', 'plan', null], description: 'null: Build\'s default (bypass, in the run\'s worktree). dontAsk is read-only: it can read and run `pa run` verbs.' },
  prompt: { type: 'string', maxLength: 8000, description: 'Appended to the base Build prompt for this profile; "" clears it.' },
  tools: {
    type: 'object',
    properties: {
      mcp: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 20, description: 'Registered MCP servers (the build.mcp setting) the run gets.' },
      allow: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 60, description: 'Claude Code allow rules, e.g. "Bash(git status)".' },
      deny: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 60, description: 'Claude Code deny rules.' },
    },
    additionalProperties: false,
    description: 'Only the lists you name change.',
  },
  subagents: {
    type: 'array',
    maxItems: 10,
    items: {
      type: 'object',
      properties: {
        name: { type: 'string', maxLength: 40 },
        description: { type: 'string', maxLength: 300 },
        model: { type: ['string', 'null'], maxLength: 120, description: `${SUBAGENT_MODELS}.` },
        prompt: { type: 'string', maxLength: 4000 },
        tools: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20 },
      },
      required: ['name'],
      additionalProperties: false,
    },
    description: 'The whole list: replaces the profile\'s subagents.',
  },
  subagent_model: { type: ['string', 'null'], maxLength: 120, description: `Default model of the profile's subagents without one of their own: ${SUBAGENT_MODELS}.` },
  cost_cap_usd: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1000 },
  wall_cap_min: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1440 },
  idle_after_s: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 21600 },
  repo: { type: ['string', 'null'], maxLength: 300, description: 'Default repo (a known checkout path).' },
  gate: { type: ['string', 'null'], enum: ['code', 'off', null], description: 'The Loop (what closes a run of this profile): code = the repo\'s tests and CI on the pushed commit must pass (for a code task); off = only the done report\'s claims are checked. null: code, or off for a read-only profile.' },
  retries: { type: ['integer', 'null'], minimum: 0, maximum: 2, description: 'Fresh agents that may retry after a failed check, 0-2 (null: 2). After the last the work comes back to the user.' },
  secret_guard: { type: ['string', 'null'], enum: ['on', 'off', null], description: "The secrets guard (D41): on (the default, null) = the profile's agents cannot read .env files, keys and credential files with their tools or print them with shell commands; programs they run still load them. off: only when the user asks for it for this profile." },
};

const ACTION_TOOLS = [
  {
    name: 'profile_set',
    description:
      "Create or change a Build profile (the user approves each call): only the fields you give change, null clears one back to the default. \"Set chore to fable medium\" is `{name: \"chore\", model: \"fable\", effort: \"medium\"}`. A new name creates a profile. The same as editing it on the dashboard's Agents page. Returns the profile.",
    inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 40, description: 'Lowercase letters, digits, - or _.' }, ...PROFILE_PROPS }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'profile_delete',
    description: "Delete a Build profile you made (the user approves each call). The built-in ones (chore, feature, research, quick, quick-fix, report) cannot be deleted because the planner uses them: edit them with profile_set or put them back with profile_reset.",
    inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'profile_reset',
    description: "Put a built-in profile (chore, feature, research, quick, quick-fix, report) back to what ships, or bring back one that was deleted; the user approves each call and loses their edits to it.",
    inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 40 } }, required: ['name'], additionalProperties: false },
  },
  {
    name: 'agent_settings_set',
    description:
      "Set the PA chat's model and/or a background pass's model, and the Build tool-summary numbers (the user approves each call). `chat_model`: a Claude model (haiku, sonnet, opus, fable or a full id), applied when the chat session next starts. `pass_models`: {pass: model}, a pass from agent_settings_get (the `summary` pass writes the one-line summaries of Build runs); a model is `provider/model` (azure/pa, local/llama3.2:3b, cli/claude-opus-5) or a bare Claude name; the connector pass must stay on Claude. `summary_every`: tool calls of a Build run per summary sentence (1-100, default 5). `summary_lines`: summary lines shown on a run's card (1-10, default 3). null clears an override (back to the environment's value). Returns the settings.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_model: { type: ['string', 'null'], maxLength: 120 },
        pass_models: { type: 'object', additionalProperties: { type: ['string', 'null'], maxLength: 120 }, description: '{ "planner": "claude-opus-5-5", "brief": null }' },
        summary_every: { type: ['integer', 'null'], minimum: 1, maximum: 100 },
        summary_lines: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'card_plan_apply',
    description:
      "Apply a stored card plan (from card_plan_propose): ONE approval for all its changes (the user approves the call, which names how many). Use it when the user says yes in the conversation (\"apply all 6\"); `skip` lists item numbers (1-based, as shown in the plan) the user wants left out. Items run in order as the user's own changes; one that fails is recorded and the rest go on; an applied item never runs twice. Returns each item's result.",
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'integer', minimum: 1, description: 'The plan id card_plan_propose returned.' },
        skip: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Item numbers to leave out.' },
      },
      required: ['plan'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_edit',
    description:
      "Edit a board card in place instead of dismissing it and making a new one (the user approves each call). Change any of: `title` (the one-line summary), `details` (the longer description; replaces it), `due` (\"friday\", \"tomorrow 3pm\", \"2d\", \"2026-11-20\"; null clears it; not a date in the past), `project` (a name from `pa projects`; null clears it), `note` (appended to the details as a dated line, keeping what is there), `estimate` (working hours for Plan's critical path: 4, \"4h\", \"90m\", \"1.5d\"; null clears it), `after` (the cards it comes after, finish-to-start: \"12, 15:2h\" or [12, {\"card\": 15, \"lag\": \"2h\"}]; a negative lag is a lead; null clears it; the card's value wins over a page task's). Give only the fields to change. The card keeps its id, source and history; the edit is recorded in its ledger with `reason`, and the card is then left as the user set it. To close a card use `pa done`, not this. Returns what changed (before and after).",
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', maxLength: 20, description: 'A board card id (commitment), from board.' },
        title: { type: 'string', maxLength: 200 },
        details: { type: ['string', 'null'], maxLength: 8000 },
        due: { type: ['string', 'null'], maxLength: 80, description: 'A date in the words when.ts reads, or null to clear.' },
        project: { type: ['string', 'null'], maxLength: 120 },
        note: { type: 'string', maxLength: 2000 },
        estimate: { type: ['string', 'number', 'null'], maxLength: 20, description: 'Working hours: 4, "4h", "90m", "1.5d"; null clears it.' },
        after: { type: ['string', 'array', 'null'], maxLength: 400, maxItems: 40, items: { type: ['integer', 'object'] }, description: 'Card ids it comes after: "12, 15:2h" (card:lag, negative = lead) or [12, {"card": 15, "lag": "2h"}]; null clears it.' },
        reason: { type: 'string', maxLength: 200, description: 'Why, in a few words (the ledger keeps it).' },
      },
      required: ['card'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_move',
    description:
      "Move a Plan card to a kanban column (runs without a prompt; recorded in the card's ledger). `column`: inbox (Backlog: not started; next is the same column), doing (in progress), blocked (waits on other cards: `by` is required, the card ids, e.g. [12, 15]; when all of them are done or dismissed the card goes back to Backlog by itself), on_me (blocked on the user: give `need`, what is needed from them, if known), waiting (blocked, waiting on another person or organisation, never the user: `waiting_on` is required, `follow_up` optional: friday, 3d, 2026-12-10), done (closes the card, like pa done), auto (drop the manual placement; the system places it again). A move holds until something newer happens to the card (a Build run starts, asks or ends; a question or looks-done arrives; a blocker is judged). Use it for \"I'm waiting on legal for 412\", \"412 is blocked on me\", \"412 can't start until 410 is done\" (blocked, by [410]), \"put 412 in the backlog\". Returns the new column.",
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', maxLength: 20, description: 'A board card id (commitment), from board.' },
        column: { type: 'string', enum: ['inbox', 'next', 'doing', 'blocked', 'on_me', 'waiting', 'done', 'auto'], description: 'next is Backlog (inbox), kept for older callers.' },
        by: { type: ['array', 'string'], items: { type: 'integer' }, maxItems: 20, description: 'blocked only: the card ids it waits on ([12, 15] or "12,15").' },
        waiting_on: { type: 'string', maxLength: 200, description: 'waiting only: who or what (a person, team or organisation).' },
        follow_up: { type: 'string', maxLength: 80, description: 'waiting only: when to chase them.' },
        need: { type: 'string', maxLength: 500, description: 'on_me only: what is needed from the user.' },
        reason: { type: 'string', maxLength: 200, description: 'Why, in a few words (the ledger keeps it).' },
      },
      required: ['card', 'column'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_build_settings',
    description:
      "Set what a card's next Build run starts with (the user approves each call): its `profile` (a name from profile_list), `model`, `effort` and caps. These are the card's own overrides, stored with the card and applied under an explicit build_start argument but over the profile; null clears one. The same as the dashboard's Do menu settings. Give only the fields to change. Returns the card's effective settings and its overrides.",
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', maxLength: 20, description: 'A board card id (commitment), from board.' },
        profile: { type: ['string', 'null'], maxLength: 40 },
        model: { type: ['string', 'null'], maxLength: 120, description: `${BUILD_MODELS}. null clears it.` },
        effort: { type: ['string', 'null'], enum: ['low', 'medium', 'high', 'xhigh', 'max', null] },
        cost_cap_usd: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1000 },
        wall_cap_min: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1440 },
        idle_after_s: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 21600 },
        second_opinion: { type: ['string', 'null'], maxLength: 40, description: "A read-only profile to run the same task on as well (research/report tasks only; refused while the card's profile can write), then one call fuses both reports. 'off' or null clears it." },
      },
      required: ['card'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_reply',
    description:
      "Answer a Build agent's open question (the user approves each call). The agent is blocked on `pa run ask` and carries on with this answer; for a `blocked` entry (`pa run blocked`) the answer is typed into its session, or a fresh attempt continues with it. `run` from build_runs.needs_you. A plain question takes `text`. A needs_you entry of kind `decisions` carries `questions` ({id, text, options, allowFree}): answer them all in ONE call with `answers` ({\"<id>\": \"<answer>\"}, an option must match one of the question's options unless allowFree). Map what the user said onto the question ids yourself; leave a question out if they did not answer it; when they gave one answer for a lone question, `text` is enough.",
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'integer', minimum: 1 },
        text: { type: 'string', maxLength: 4000 },
        answers: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
      },
      required: ['run'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_send',
    description:
      "Type a message into a running Build agent's terminal session (the user approves each call): an instruction, a correction, a nudge. Use build_reply instead when the agent asked a question.",
    inputSchema: {
      type: 'object',
      properties: { run: { type: 'integer', minimum: 1 }, text: { type: 'string', maxLength: 4000 } },
      required: ['run', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'build_stop',
    description: 'Stop a Build agent: kills its terminal session and marks the run stopped (the user approves each call).',
    inputSchema: { type: 'object', properties: { run: { type: 'integer', minimum: 1 } }, required: ['run'], additionalProperties: false },
  },
  {
    name: 'build_session_match',
    description: "Correct which Plan card a Run session works on. Run sessions are agent sessions (Claude Code, opencode) the user opened in termhub by hand; build_runs lists them under `run_sessions` with the card Jarvis matched automatically (or none: not in the plan). Give exactly one of `card` (link it to that open card), `unplanned` (mark it not in the plan) or `auto` (drop the correction, back to the automatic match). A correction wins over the automatic match until cleared. Observed only: this never touches the session itself.",
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', maxLength: 80, description: 'The termhub session id (run_sessions[].id).' },
        machine: { type: 'string', maxLength: 80, description: 'run_sessions[].machine; needed only when the id is on several machines.' },
        card: { type: 'integer', minimum: 1, description: 'An open Plan card id.' },
        unplanned: { type: 'boolean', description: 'Mark it as not working on anything in the plan.' },
        auto: { type: 'boolean', description: 'Clear the correction.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_start',
    description:
      "Start one Build agent on a task (Claude Code, or opencode for an opencode model or tier) — the user approves each call. The same Build agent as build_start (shown on Build, in a termhub session the user can watch), briefed with `prompt` and, from a card, its context.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', maxLength: 300, description: "A known checkout; defaults to the card's repo." },
        prompt: { type: 'string', maxLength: 4000, description: "What the agent should do, in the user's words." },
        card: { type: 'string', maxLength: 20 },
        model: { type: 'string', maxLength: 120, description: `Optional Build model: ${BUILD_MODELS}.` },
        profile: { type: 'string', maxLength: 40, description: 'Optional Build profile: chore, feature, research (read-only), quick.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
];

const ALL = [...READ_TOOLS, ...ACTION_TOOLS];

// ------------------------------------------------------------- helpers ----

function clip(s: unknown, n: number) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function isoDay(d: Date | string | number) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

/** Pure. A due date as the chat says it: overdue, today, tomorrow, or the date. */
function dueLabel(dueAt: Date | string | number, now: Date | string | number = Date.now()) {
  if (!dueAt) return null;
  const d = new Date(dueAt);
  if (Number.isNaN(d.getTime())) return null;
  const today = isoDay(now);
  const day = isoDay(d);
  if (day < today) return `overdue (${day})`;
  if (day === today) return 'today';
  if (day === isoDay(new Date(now).getTime() + 86400_000)) return 'tomorrow';
  return day;
}

/** Pure. A card id from the chat: a commitment id (number) or p<id> (a standalone offer). */
function parseCardId(id: number | string | null | undefined) {
  const s = String(id ?? '').trim();
  let m = /^#?(\d{1,12})$/.exec(s);
  if (m) return { commitment: Number(m[1]) };
  m = /^p(\d{1,12})$/i.exec(s);
  if (m) return { proposal: Number(m[1]) };
  throw new Error(`"${s}" is not a card id — a number from board (or p<id> for an offer)`);
}

function repoOf(c: Json, extra: Json) {
  return extra?.slug || (c.repo_path ? String(c.repo_path).split(/[\\/]/).filter(Boolean).pop() : null) || null;
}

/** Pure. One board card as the chat reads it. `extra`: {slug, run} by card id. */
function compactCard(c: Json, extra: Json = {}, now: Date | string | number = Date.now()) {
  const out: Json = { id: String(c.id) };
  out.summary = clip(c.summary, 160);
  if (c.who) out.who = clip(c.who, 60);
  const due = dueLabel(c.due_at, now);
  if (due) out.due = due;
  const repo = repoOf(c, extra);
  if (repo) out.repo = repo;
  if (c.project && c.project !== repo) out.project = clip(c.project, 60);
  if (c.direction === 'owed_to_me') out.owed_by = out.who || 'someone';
  if (c.status === 'dispatched') out.dispatched = true;
  if (extra.run) out.run = extra.run;
  if (c.blockers?.length) out.blockers = c.blockers.map((b: Json) => ({ id: String(b.id), who: b.who ? clip(b.who, 50) : null, summary: clip(b.summary, 100) }));
  if (c.unblocked?.length) out.unblocked = c.unblocked.map((b: Json) => ({ id: String(b.blocker_id), who: b.who ? clip(b.who, 50) : null, summary: clip(b.summary, 100) }));
  if (c.waitingOn) out.waiting_on = true;
  const offers = (c.asks || []).filter((p: Json) => p && p.kind === 'dispatch');
  if (offers.length) out.offer = { proposal: Number(offers[0].id), title: clip(offers[0].title, 100) };
  const other = (c.asks || []).filter((p: Json) => p && p.kind !== 'dispatch');
  if (other.length) out.asks = other.map((p: Json) => ({ proposal: Number(p.id), kind: p.kind, title: clip(p.title, 100) }));
  if (c.settled) out.looks_done = { proposal: Number(c.settled.id), confidence: c.settled.confidence ?? null };
  if (c.standalone) out.standalone = true;
  if (c.lane) {
    out.column = c.lane;
    out.column_by = c.lane_by || 'auto';
    if (c.lane_why) out.column_why = clip(c.lane_why, 120);
    if (c.lane_overridden) out.column_overrode = c.lane_overridden;
    if (c.lane === 'waiting') {
      const who = c.placement?.waiting_on || (c.blockers || []).map((b: Json) => b.who).filter(Boolean).join(', ') || c.who || null;
      if (who) out.waiting_on = clip(who, 120);
      if (c.wait?.days != null) out.waiting_days = c.wait.days;
      if (c.wait?.follow_up_at) { out.follow_up = c.wait.follow_up_at; out.follow_up_due = Boolean(c.wait.follow_up_due); }
    }
    if (c.lane === 'on_me' && c.placement?.need) out.need = clip(c.placement.need, 200);
    if (c.lane === 'blocked' && c.waits_on?.length) out.waits_on = c.waits_on.map((w: Json) => ({ id: String(w.id), summary: w.summary ? clip(w.summary, 100) : null, status: w.status || null, ...(w.lane ? { column: w.lane } : {}) }));
    if (c.lane_ready) out.ready = true;
  }
  return out;
}

/** Pure. The board (dashboard/board.js build()) as the chat's grouped list. */
function boardView(board: Json | null | undefined, { extras = new Map(), limit = 25, now = Date.now(), closed = null }: { extras?: Map<string, Json>; limit?: number; now?: Date | string | number; closed?: number | null } = {}) {
  const onMe = board?.onMe || [];
  const card = (c: Json) => compactCard(c, extras.get(String(c.id)) || {}, now);
  const unblocked = onMe.filter((c: Json) => c.group === 'todo' && c.unblocked?.length);
  const todo = onMe.filter((c: Json) => c.group === 'todo' && !c.unblocked?.length);
  const groups = {
    todo: todo.map(card),
    blocked: onMe.filter((c: Json) => c.group === 'blocked').map(card),
    unblocked: unblocked.map(card),
    looks_done: onMe.filter((c: Json) => c.group === 'settled').map(card),
  };
  const out: Json = { as_of: new Date(now).toISOString(), counts: {} };
  for (const [g, list] of Object.entries(groups)) {
    out.counts[g] = list.length;
    out[g] = list.slice(0, limit);
    if (list.length > limit) out[`${g}_more`] = list.length - limit;
  }
  out.counts.waiting_on_others = board?.counts?.waiting ?? 0;
  if (board?.counts?.lanes) out.columns = { ...board.counts.lanes, ...(closed == null ? {} : { done: closed }) };
  return out;
}

/** Pure. A termhub session as the chat reads it. */
function sessionRow(s: Json, { runs = new Map(), base = null }: { runs?: Map<string, unknown>; base?: unknown } = {}) {
  const out: Json = { id: String(s.id), title: clip(s.title || '', 80) };
  if (s.cwd) out.cwd = String(s.cwd);
  if (s.kind) out.kind = s.kind;
  const state = s.alive === false ? 'ended' : s.idleState === 'working' ? 'working'
    : s.idleState === 'waiting' && (s.idleReason === 'blocked' || s.idleReason === 'question') ? 'needs_answer'
      : s.idleState || (s.busy ? 'working' : 'idle');
  out.state = state;
  const run = runs.get(String(s.id));
  if (run) out.run = run;
  // What termhub says the session belongs to (plan E1: stored ids, not the title).
  const links = require('../dispatch/termhub.ts').sessionLinks(s.links);
  if (links) out.links = links;
  if (base) out.url = `${base}/#session=${encodeURIComponent(s.id)}`;
  return out;
}

// --------------------------------------------------------------- reads ----

function hubBase(machine: string | null = null) {
  try {
    return require('../dispatch/termhub.ts').forMachine(machine).base;
  } catch {
    return null;
  }
}

async function boardTool({ limit = 25 }: { limit?: number } = {}) {
  // The parts of the dashboard's state() (src/dashboard/server.js) the board
  // is built from — not drafts, sources, notifications or spend.
  const board = await require('../commitments/lanes.ts').boardNow({ fresh: true });
  const closed = (await require('../commitments.ts').recentlyClosed().catch(() => null))?.length ?? null;
  const ids = board.onMe.filter((c: Json) => !c.standalone).map((c: Json) => Number(c.id)).filter(Number.isFinite);
  const extras = new Map();
  if (ids.length) {
    const found = await repository.commitments.boardExtras(ids).catch(() => []);
    for (const f of found) extras.set(String(f.id), { slug: f.slug || null, run: f.run || null });
  }
  return boardView(board, { extras, limit, closed });
}

async function cardTool({ id }: { id?: number | string | null }) {
  const ref = parseCardId(id);
  const { sourceLabel } = require('../dispatch/brief.ts');
  if (ref.proposal) {
    const p = await repository.proposals.rowForChat(ref.proposal);
    if (!p) throw new Error(`no offer p${ref.proposal}`);
    return {
      id: `p${p.id}`, offer: { proposal: Number(p.id), kind: p.kind, status: p.status, title: clip(p.title, 200), body: clip(p.body, 1500), repo: p.payload?.slug || p.payload?.repoPath || null },
      card: p.commitment_id ? String(p.commitment_id) : null,
    };
  }
  const c = await repository.commitments.cardForChat(ref.commitment);
  if (!c) throw new Error(`no card ${ref.commitment}`);
  const [info, runs, offers, blocks] = await Promise.all([
    require('../dashboard/cards.ts').forCommitments([c.id]).then((r: Json) => r.byId.get(String(c.id)) || null).catch(() => null),
    repository.runs.cardRuns(c.id).catch(() => []),
    repository.proposals.pendingOfCommitment(c.id).catch(() => []),
    repository.commitments.blocksOf(c.id).catch(() => []),
  ]);
  const out: Json = {
    id: String(c.id),
    summary: clip(c.summary, 300),
    direction: c.direction,
    status: c.status,
  };
  if (c.detail) out.detail = clip(c.detail, 800);
  if (c.who) out.who = c.who;
  const due = dueLabel(c.due_at);
  if (due) out.due = due;
  if (c.slug || c.repo_path) out.repo = c.slug || c.repo_path;
  if (c.project) out.project = c.project;
  out.source = { item: Number(c.item_id), kind: sourceLabel(c.source), subject: c.subject ? clip(c.subject, 200) : null, at: c.occurred_at, excerpt: clip(c.body, 1500) };
  if (info?.context) out.context = clip(info.context, 800);
  const links = (info?.links || []).slice(0, 12).map((l: Json) => ({ kind: l.kind, label: clip(l.label || '', 80), url: l.url }));
  if (links.length) out.links = links;
  const sessions = (info?.sessions || []).slice(0, 4).map((x: Json) => ({ role: x.role || null, label: clip(x.label || x.title || '', 80), url: x.url || null }));
  if (sessions.length) out.sessions = sessions;
  const blockers = blocks.filter((b: Json) => b.task_id === String(c.id) && b.verdict === 'blocks');
  // owner: who it is really on (sql/040) — 'system' or 'me' is a step on you, not someone's debt.
  if (blockers.length) out.blockers = blockers.map((b: Json) => ({ id: b.blocker_id, who: b.who || null, owner: b.owner || 'person', summary: clip(b.summary, 120), status: b.status }));
  const holds = blocks.filter((b: Json) => b.blocker_id === String(c.id) && b.verdict === 'blocks' && b.task_id);
  if (holds.length) out.blocks_task = holds.map((b: Json) => b.task_id);
  if (runs.length) {
    out.runs = runs.map((r: Json) => {
      const o: Json = { run: Number(r.id), status: r.status, route: r.route || 'claude', mode: r.mode };
      if (r.delivery) o.delivery = r.delivery;
      if (r.mr_url) o.pr = r.mr_url;
      if (r.cost_usd != null) o.cost_usd = Number(r.cost_usd);
      if (r.termhub_session_id) {
        o.session_id = String(r.termhub_session_id);
        const base = hubBase(r.machine);
        if (base) o.session = base + '/#session=' + encodeURIComponent(r.termhub_session_id);
      }
      return o;
    });
  }
  if (offers.length) out.offers = offers.map((p: Json) => ({ proposal: Number(p.id), kind: p.kind, title: clip(p.title, 120) }));
  return out;
}

async function sessionsTool({ machine = null, all = false }: { machine?: string | null; all?: boolean } = {}) {
  const termhub = require('../dispatch/termhub.ts');
  const { config } = require('../config.ts');
  if (machine && !config.termhub.machines[machine]) throw new Error(`"${machine}" is not in PA_MACHINES`);
  const hub = termhub.forMachine(machine);
  const list = await hub.listSessions();
  const runs = await repository.runs.withSessions().catch(() => []);
  const byId = new Map<string, unknown>(runs.map((r: Json) => [String(r.termhub_session_id), {
    run: Number(r.id), status: r.status, ...(r.commitment_id ? { card: String(r.commitment_id) } : {}),
  }]));
  const shown = list.filter((s: Json) => all || s.alive !== false).map((s: Json) => sessionRow(s, { runs: byId, base: hub.base }));
  return { machine: machine || 'this machine', count: shown.length, sessions: shown.slice(0, 60) };
}

// ------------------------------------------------------------- actions ----

/** Pure. dispatch.start's result as the chat reports it. */
function startedView(r: Json) {
  // A goal session (D47) is no Build run: it is followed with `sessions`, not build_run.
  if (r.route === 'goal') return { started: true, route: 'goal', session: r.url || null, session_id: r.session, branch: r.branch || null, repo: r.repoPath || null, model: r.model || null, note: 'an ordinary Claude session with a goal; see it with the sessions tool' };
  return { started: true, run: r.id, route: r.route || 'build', model: r.model || null, branch: r.branch || null, session: r.url || null, repo: r.repoPath || null, profile: r.profile || null };
}

async function sessionStartTool(args: Json) {
  const card = args.card != null ? parseCardId(args.card) : null;
  if (card?.proposal) throw new Error(`p${card.proposal} is an offer, not a card`);
  const prompt = String(args.prompt || '').trim();
  if (!prompt) throw new Error('a session needs a prompt');
  const o: Json = {
    commitmentId: card ? card.commitment : null,
    task: prompt,
    repoPath: args.repo ? String(args.repo).trim() : null,
    model: args.model || null,
    profile: args.profile || null,
    routeReason: 'the chat started a session',
  };
  return startedView(await require('../dispatch').start(o));
}

function parseJson(v: unknown): Json | null {
  try { return v ? JSON.parse(String(v)) : null; } catch { return null; }
}

/** The Loop of a run (D38) for the chat: its state, attempt, what closes it, why the last check failed, the CI link, the total cost. `full` adds every attempt's checks. */
async function loopOf(r: Row, full = false): Promise<Json> {
  const v = await require('../build/loopRun.ts').view(r);
  const last = v.attempts[v.attempts.length - 1] || {};
  const short = { state: v.state, attempt: v.attempt, max_attempts: v.max_attempts, closes_on: v.closes_on, total_cost_usd: v.total_cost_usd, reasons: last.reasons || [], skipped_reason: last.mode === 'skipped' ? last.skipped_reason : null, tests: last.tests?.state || null, ci: last.ci?.state || null, ci_url: last.ci?.url || null, runs: v.attempts.map((a: Json) => a.run) };
  return full ? { ...short, attempts: v.attempts } : short;
}

/** Pure: build_start's run-tree arguments (D42): null for a top-level run, else the parent and the child's own cap. */
function childOf(args: Json): { run: number; costCapUsd: number | null } | null {
  const cap = args.cost_cap_usd != null ? Number(args.cost_cap_usd) : null;
  if (args.parent_run == null) {
    if (cap != null) throw new Error("cost_cap_usd is for a child run (with parent_run); a top-level run takes its profile's cap");
    return null;
  }
  const run = Number(args.parent_run);
  if (!Number.isInteger(run) || run < 1) throw new Error('parent_run must be a Build run id (from build_runs)');
  if (cap != null && !(cap > 0 && cap <= 1000)) throw new Error('cost_cap_usd must be a number of dollars above 0 (at most 1000)');
  if (args.second_opinion != null && String(args.second_opinion).toLowerCase() !== 'off') throw new Error('a child run takes no second opinion: start the pair as a top-level run');
  return { run, costCapUsd: cap };
}

function runView(r: Row): Json {
  return {
    id: r.id, state: r.state, task: String(r.task).slice(0, 160), model: r.model, harness: require('../build/harness.ts').harnessOf(r), cost_usd: Number(r.cost_usd || 0), cost_is: require('../build/harness.ts').costKind(r), branch: r.branch || null,
    result: r.result || null, error: r.error || null, idle_after_s: Number(r.idle_after_s || 0), activity: parseJson(r.activity), last_activity_at: r.last_activity_at || null, started_at: r.started_at, ended_at: r.ended_at || null, card: r.commitment_id || null,
    // A run tree (D42): the Build run that started this one, and how deep it is.
    ...(r.parent_run_id ? { parent: Number(r.parent_run_id), depth: Number(r.depth || 0) } : {}),
  };
}

async function buildRunsTool({ all = false }: { all?: boolean } = {}) {
  const B = require('../build/index.ts');
  const runs: Row[] = await B.list({ live: !all, limit: 15 });
  // Run sessions (src/build/runSessions.ts): agent sessions opened in termhub by hand, observed only, with their Plan match.
  const rs: Json = await require('../build/runSessions.ts').list().catch(() => ({ sessions: [] }));
  const run_sessions = rs.sessions.map((x: Json) => ({
    machine: x.machine, id: x.id, title: x.title, cwd: x.cwd, harness: x.harness, model: x.model, cost_usd: x.cost_usd, cost_is: x.cost_is, working: x.working,
    plan: x.verdict.state, card: x.verdict.card ? { id: x.verdict.card.id, title: x.verdict.card.title } : null, matched_by: x.verdict.source, reason: x.verdict.reason,
  }));
  const views: Json[] = [];
  for (const r of runs) views.push({ ...runView(r), loop: await loopOf(r).catch(() => null) });
  return { runs: views, needs_you: await require('../build/messages.ts').needsYou(), run_sessions };
}

async function buildRunTool({ run }: { run?: number }) {
  const B = require('../build/index.ts');
  const r: Row | null = await B.get(Number(run));
  if (!r) throw new Error(`no run #${run}`);
  let track: Json | null = null;
  try { track = r.track ? JSON.parse(String(r.track)) : null; } catch { /* a half-written view: none */ }
  const all: Row[] = await repository.buildRuns.msgs(r.id);
  await require('../models.ts').refresh();
  const S = require('../build/summaries.ts');
  const { messages: msgs, summaries }: { messages: Row[]; summaries: Json[] } = S.split(all, S.settings().lines);
  // A run of a second-opinion pair (BUILD-ENRICHMENT G): its sibling and, once both ended, the fused report.
  const pair: Json | null = await require('../build/secondOpinion.ts').infoFor(r).catch(() => null);
  if (pair?.fused?.text && pair.fused.text.length > 8000) pair.fused = { ...pair.fused, text: `${pair.fused.text.slice(0, 8000)}\n[… cut; the whole report is ${pair.fused.path || 'on the Build board'}]` };
  return {
    ...runView(r), url: r.url || null, loop: await loopOf(r, true).catch(() => null), tree: await require('../build/tree.ts').view(r).catch(() => null), ...(pair ? { second_opinion: pair } : {}), context: track?.context || null, summaries: summaries.map((s: Json) => ({ at: s.at, text: s.text })), tokens: { in: Number(r.tokens_in), out: Number(r.tokens_out), cache_read: Number(r.tokens_cache_read), cache_write: Number(r.tokens_cache_write) },
    caps: { cost_usd: Number(r.cost_cap_usd), wall_min: Number(r.wall_cap_min) },
    agents: track?.agents || [],
    messages: msgs.map((m) => ({ id: m.id, from: m.dir, kind: m.kind, text: m.body, answer: m.answer || null, at: m.created_at })),
  };
}

async function handle(name: string, args: Json = {}) {
  switch (name) {
    case 'board': return boardTool(args);
    case 'card': return cardTool(args);
    case 'sessions': return sessionsTool(args);
    case 'session_start': return sessionStartTool(args);
    case 'build_start': {
      const card = args.card != null ? parseCardId(args.card) : null;
      if (card?.proposal) throw new Error(`p${card.proposal} is an offer, not a card`);
      // A child of a working Build run (D42): build.start checks the tree's limits exactly as `pa run spawn` does.
      const parent = childOf(args);
      if (!parent && !require('../config.ts').config.build.engine) return startedView(await require('../dispatch').start({ commitmentId: card ? card.commitment : null, task: args.task ? String(args.task) : null, repoPath: args.repo ? String(args.repo).trim() : null, model: args.model || null, profile: args.profile || null, effort: args.effort || null }));
      const r = await require('../build/index.ts').start({ commitmentId: card ? card.commitment : null, task: args.task ? String(args.task) : null, repoPath: args.repo ? String(args.repo).trim() : null, model: args.model || null, profile: args.profile || null, effort: args.effort || null, idleAfterS: args.idle_after_s || null, secondOpinion: parent ? null : args.second_opinion, ...(parent ? { parentRunId: parent.run, costCapUsd: parent.costCapUsd } : {}) });
      return { ...runView(r), url: r.url || null, ...(parent ? { cost_cap_usd: Number(r.cost_cap_usd) } : {}), ...(r.sibling ? { sibling: r.sibling, second_opinion_group: r.group } : {}) };
    }
    case 'build_set_idle': {
      const r = await require('../build/index.ts').setIdle(Number(args.run), args.seconds);
      return { run: r.id, idle_after_s: r.idle_after_s };
    }
    case 'build_runs': return buildRunsTool(args);
    case 'build_run': return buildRunTool(args as { run?: number });
    case 'build_reply': {
      const r = await require('../build/messages.ts').reply(Number(args.run), args.text, null, args.answers || null);
      return { run: Number(args.run), answered: r.id };
    }
    case 'build_send': {
      await require('../build/messages.ts').send(Number(args.run), args.text);
      return { run: Number(args.run), sent: true };
    }
    case 'card_plan_propose': {
      const r = await require('../cardplans.ts').propose({ title: args.title, rationale: args.rationale, sources: args.sources, items: args.items, via: 'chat' });
      return { plan: r.id, items: r.items, link: r.link, waiting: 'on the dashboard (Proposed card changes), or apply it here with card_plan_apply' };
    }
    case 'card_plan_apply': {
      const r = await require('../cardplans.ts').apply(Number(args.plan), { skip: args.skip || [] });
      return { plan: r.id, status: r.status, applied: r.applied, failed: r.failed, skipped: r.skipped, items: r.items.map((i: Json) => ({ n: i.n, status: i.status, line: i.line, ...(i.error ? { error: i.error } : {}), ...(i.result?.created ? { card: i.result.created } : {}) })) };
    }
    case 'card_edit': {
      const card = parseCardId(args.card);
      if (card.proposal) throw new Error(`p${card.proposal} is an offer, not a card`);
      const { editCard } = require('../commitments.ts');
      const edit: Json = {};
      for (const k of ['title', 'details', 'due', 'project', 'note', 'estimate', 'after', 'reason']) if (args[k] !== undefined) edit[k] = args[k];
      const r = await editCard(card.commitment, edit);
      return { card: r.id, changed: r.changed, before: r.before, after: r.after, summary: r.card?.summary ?? null };
    }
    case 'card_move': {
      const card = parseCardId(args.card);
      if (card.proposal) throw new Error(`p${card.proposal} is an offer, not a card`);
      const r = await require('../commitments/lanes.ts').move(card.commitment, { lane: args.column, waiting_on: args.waiting_on, follow_up: args.follow_up, need: args.need, by: args.by, reason: args.reason }, { actor: 'chat' });
      return { card: r.id, column: r.lane, title: r.title, was: r.was, waiting_on: r.waiting_on, follow_up: r.follow_up_at, need: r.need, waits_on: r.blocked_by, line: r.line };
    }
    // Agent settings (BUILD-ENRICHMENT B): the Agents page's reads and writes, through src/agentSettings.ts.
    case 'profile_list': {
      const v = await require('../build/profiles.ts').view();
      const A = require('../agentSettings.ts');
      return { profiles: v.profiles.map((p: Json) => A.profileLine(p)), missing_seeds: v.missingSeeds };
    }
    case 'profile_get': return require('../agentSettings.ts').getProfile(String(args.name || ''));
    case 'agent_settings_get': return require('../agentSettings.ts').summary();
    case 'eval_build_report': return require('../eval/buildEval.ts').reportData({ evalId: args.eval ? String(args.eval) : null });
    case 'profile_set': {
      const { name, ...patch } = args;
      return require('../agentSettings.ts').setProfile(String(name || ''), patch);
    }
    case 'card_build_settings': {
      const id = Number(args.card);
      if (!Number.isInteger(id) || id < 1) throw new Error('card must be a board card id (from board)');
      const patch: Json = {};
      for (const [from, to] of [['profile', 'profile'], ['model', 'model'], ['effort', 'effort'], ['cost_cap_usd', 'costCapUsd'], ['wall_cap_min', 'wallCapMin'], ['idle_after_s', 'idleAfterS'], ['second_opinion', 'secondOpinion']] as const) {
        if (args[from] !== undefined) patch[to] = args[from];
      }
      if (!Object.keys(patch).length) throw new Error('nothing to set: give profile, model, effort, cost_cap_usd, wall_cap_min, idle_after_s or second_opinion');
      return require('../build/index.ts').setForCard(id, patch);
    }
    case 'profile_delete': return require('../agentSettings.ts').deleteProfile(String(args.name || ''));
    case 'profile_reset': return require('../agentSettings.ts').resetProfile(String(args.name || ''));
    case 'agent_settings_set': {
      const patch: Json = {};
      if (args.chat_model !== undefined) patch.chatModel = args.chat_model;
      if (args.pass_models !== undefined) patch.passModels = args.pass_models;
      if (args.summary_every !== undefined) patch.summaryEvery = args.summary_every;
      if (args.summary_lines !== undefined) patch.summaryLines = args.summary_lines;
      return require('../agentSettings.ts').setAgents(patch);
    }
    case 'build_session_match': {
      const r = await require('../build/runSessions.ts').setMatch({ machine: args.machine || null, session: String(args.session || ''), card: args.card ?? null, unplanned: args.unplanned === true, auto: args.auto === true });
      return { machine: r.machine, session: r.id, plan: r.verdict?.state, card: r.verdict?.card || null, matched_by: r.verdict?.source || null };
    }
    case 'build_stop': {
      const r = await require('../build/index.ts').stop(Number(args.run), 'stopped from the chat');
      return { run: r.id, state: r.state };
    }
    default: return undefined;
  }
}

module.exports = {
  READ_TOOLS, ACTION_TOOLS, ALL, CHAT_READ_TOOL_NAMES, CHAT_ACTION_TOOL_NAMES, CHAT_ASK_TOOL_NAMES, CHAT_AUTO_TOOL_NAMES,
  handle, dueLabel, parseCardId, compactCard, boardView, sessionRow, startedView,
};
