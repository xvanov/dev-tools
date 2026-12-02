'use strict';

// Claude Code as a core-four harness (docs/native/CORE-FOUR.md, D37).
//
//   observe  The transcript (~/.claude/projects/<cwd>/<uuid>.jsonl), read incrementally: per-reply usage and
//            notional cost, the context fill (the newest reply's input + cache tokens against the window),
//            compactions (`system` lines with subtype compact_boundary), tool calls by name. Works for every
//            claude session, including ones started before capture existed. The prompt and tools come from
//            the capture proxy: a session termhub starts gets ANTHROPIC_BASE_URL=…/cf/<id>/anthropic.
//   core_four  `--mcp-config` with a file naming sessiond's MCP server for the session (/cf/<id>/mcp, mcp.ts):
//            the tool is mcp__jarvis__core_four.
//   control  Claude Code's own /model and /effort also save the choice as the default for every new session
//            (verified on 2.1.334: they write ~/.claude/settings.json), so termhub never types them. A Change
//            restarts the CLI with new flags and `--resume <id>` instead: flags never touch the saved defaults,
//            and the conversation continues in the same transcript. model, effort, agent (--agent), own system
//            prompt (--system-prompt-file), appended prompt (--append-system-prompt-file), tools switched off
//            (--disallowedTools), permission mode; the output cap is CLAUDE_CODE_MAX_OUTPUT_TOKENS in the
//            session's env spec. A changed prompt also needs `--system-prompt-snapshot off`, because the CLI
//            otherwise reuses the prompt it recorded on the first request, verbatim, on resume. Only /compact
//            is typed live (it saves nothing). The Change persists in the command line and env spec, which the
//            archive keeps, so a restore brings it back.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./types.ts').Json;
type Usage = import('./types.ts').Usage;
type Entry = import('./types.ts').Entry;
type Change = import('./types.ts').Change;
type Harness = import('./types.ts').Harness;
type Applied = import('./types.ts').Applied;

const fs = require('fs');
const os = require('os');
const path = require('path');
const capture = require('../capture.ts');
const anthropic = require('../wire/anthropic.ts');
const { argsOf } = require('../render.ts');
const { fieldsOf } = require('../change.ts');
const stackLib = require('../stack.ts');
const memoryLib = require('../memory.ts');

const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

// ---- the transcript, read incrementally ----

const TURNS_KEPT = 80;

interface Turn { id: string; at: string | null; model: string | null; usage: Usage; cost: number; text: string; tools: string[] }
interface Tally {
  file: string | null;
  offset: number;
  rest: string;
  model: string | null;
  totals: Usage;
  cost: number;
  messages: number;
  context: number;
  byId: Map<string, { usage: Usage; cost: number }>;
  turns: Turn[];
  compactions: Array<{ at: string | null; trigger: string; pre: number; post: number }>;
  tools: Record<string, number>;
  toolIds: Set<string>;
  errors: number;
  lastAt: string | null;
  /** memory files and skills that reached the agent (lib/coreFour/memory.ts) */
  memory: Json;
}

function newTally(file: string | null = null): Tally {
  return {
    file, offset: 0, rest: '', model: null, totals: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, cost: 0, messages: 0,
    context: 0, byId: new Map(), turns: [], compactions: [], tools: {}, toolIds: new Set(), errors: 0, lastAt: null,
    memory: memoryLib.newMemory(),
  };
}
function addUsage(into: Usage, u: Usage, sign: number) {
  into.in += sign * u.in; into.out += sign * u.out; into.cr += sign * u.cr; into.cw5 += sign * u.cw5; into.cw1 += sign * u.cw1;
}

/**
 * Pure (mutates the tally): feed a chunk of transcript text. A line split across chunks waits in `rest`. One
 * reply is written as several lines sharing `message.id` (one per content block), each repeating the usage:
 * the last one wins, so totals subtract what an id contributed before.
 */
function feedTally(t: Tally, chunk: string): Tally {
  const lines = (t.rest + chunk).split('\n');
  t.rest = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: Json;
    try { o = JSON.parse(line); } catch { continue; }
    const at: string | null = o.timestamp || null;
    if (at) t.lastAt = at;
    memoryLib.feedLine(t.memory, o);
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const m = o.compactMetadata || {};
      t.compactions.push({ at, trigger: String(m.trigger || 'unknown'), pre: n(m.preTokens), post: n(m.postTokens) });
      continue;
    }
    const m = o.message;
    if (!m || typeof m !== 'object') continue;
    if (o.type === 'assistant') {
      if (m.model && m.model !== '<synthetic>') t.model = m.model;
      const id = String(m.id || '');
      let turn = id ? t.turns.find((x) => x.id === id) : undefined;
      if (m.usage && id) {
        const u = anthropic.usageOf(m.usage);
        const cost = anthropic.costOf(u, m.model || t.model);
        const prev = t.byId.get(id);
        if (prev) { addUsage(t.totals, prev.usage, -1); t.cost -= prev.cost; } else t.messages++;
        addUsage(t.totals, u, 1);
        t.cost += cost;
        t.byId.set(id, { usage: u, cost });
        t.context = capture.ctxOf(u);
        if (!turn) {
          turn = { id, at, model: m.model || null, usage: u, cost, text: '', tools: [] };
          t.turns.push(turn);
          if (t.turns.length > TURNS_KEPT) t.turns.shift();
        } else { turn.usage = u; turn.cost = cost; }
      }
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c && c.type === 'text' && turn && !turn.text) turn.text = String(c.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (c && c.type === 'tool_use' && c.id && !t.toolIds.has(c.id)) {
          t.toolIds.add(c.id);
          const name = String(c.name);
          t.tools[name] = (t.tools[name] || 0) + 1;
          if (turn) turn.tools.push(name);
        }
      }
    } else if (o.type === 'user' && Array.isArray(m.content)) {
      for (const c of m.content) if (c && c.type === 'tool_result' && c.is_error) t.errors++;
    }
  }
  return t;
}

/** Pure: what the panel and the footer show from a tally. */
function tallyView(t: Tally): Json {
  const window = anthropic.windowOf(t.model, t.context);
  const round = capture.round;
  return {
    harness: 'claude',
    file: t.file,
    model: t.model,
    context: { tokens: t.context, window, pct: window ? round((100 * t.context) / window, 1) : null },
    totals: { ...capture.usageJson(t.totals), cost_usd: round(t.cost), messages: t.messages },
    compactions: t.compactions,
    tools: t.tools,
    tool_calls: Object.values(t.tools).reduce((a, b) => a + b, 0),
    tool_errors: t.errors,
    last_at: t.lastAt,
    memory: memoryLib.memoryView(t.memory),
    turns: t.turns.map((x) => ({ at: x.at, model: x.model, ...capture.usageJson(x.usage), context: capture.ctxOf(x.usage), cost_usd: round(x.cost), text: x.text, tools: x.tools })),
  };
}

/** Read what was appended to `file` since the tally last looked; restart when the file changed or shrank. */
function readTally(t: Tally | null, file: string | null): Tally {
  if (!file) return newTally(null);
  if (!t || t.file !== file) t = newTally(file);
  let fd: number | null = null;
  try {
    const size = fs.statSync(file).size;
    if (size < t.offset) t = newTally(file);
    if (size === t.offset) return t;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(size - t.offset, 64 * 1024 * 1024));
    const got = fs.readSync(fd, buf, 0, buf.length, t.offset);
    // Cut at the last newline so a multi-byte character is never split between reads.
    const nl = buf.lastIndexOf(0x0a, got - 1);
    if (nl < 0) return t;
    feedTally(t, buf.subarray(0, nl + 1).toString('utf8'));
    t.offset += nl + 1;
  } catch {
    /* gone or unreadable: keep what we had */
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return t;
}

/** Pure: a Claude Code transcript (JSONL) as entries; `cost(usage, model)` prices a reply (list prices by default). */
function entriesFrom(text: string, cost: (u: Json, model: string | null) => number = (u, m) => anthropic.costOf(anthropic.usageOf(u), m)): Entry[] {
  const out: Entry[] = [];
  const byMsg = new Map<string, Entry>();
  const byTool = new Map<string, Entry['tools'][number]>();
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let o: Json;
    try { o = JSON.parse(line); } catch { continue; }
    const at = o.timestamp || null;
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      out.push({ role: 'compaction', at, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: null, tokens: n(o.compactMetadata?.preTokens) });
      continue;
    }
    const m = o.message;
    if (!m || typeof m !== 'object' || o.isMeta) continue;
    if (o.type === 'user') {
      if (typeof m.content === 'string') { out.push({ role: 'user', at, text: m.content, thinking: 0, tools: [], usage: null, cost: 0, model: null }); continue; }
      const texts: string[] = [];
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === 'text') texts.push(String(c.text || ''));
        else if (c?.type === 'image') texts.push('[image]');
        else if (c?.type === 'tool_result') {
          const call = byTool.get(c.tool_use_id);
          if (call) { call.ok = !c.is_error; call.size = (typeof c.content === 'string' ? c.content : JSON.stringify(c.content || '')).length; }
        }
      }
      if (texts.join('').trim()) out.push({ role: 'user', at, text: texts.join('\n\n'), thinking: 0, tools: [], usage: null, cost: 0, model: null });
      continue;
    }
    if (o.type !== 'assistant') continue;
    const id = String(m.id || `${at}`);
    let e = byMsg.get(id);
    if (!e) { e = { role: 'assistant', at, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: m.model || null }; byMsg.set(id, e); out.push(e); }
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type === 'text') e.text += (e.text ? '\n\n' : '') + String(c.text || '');
      else if (c?.type === 'thinking') e.thinking += Math.round(String(c.thinking || '').length / 4);
      else if (c?.type === 'tool_use') { const call = { name: String(c.name), args: argsOf(c.input), ok: null, size: 0 }; byTool.set(c.id, call); e.tools.push(call); }
    }
    if (m.usage) {
      const u = m.usage;
      e.usage = { in: n(u.input_tokens), out: n(u.output_tokens), cr: n(u.cache_read_input_tokens), cw: n(u.cache_creation_input_tokens), reasoning: 0 };
      e.cost = cost(u, m.model || null);
    }
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A closed Claude conversation's transcript: ~/.claude/projects/<any>/<uuid>.jsonl. Only a strict uuid is looked up. */
function transcriptFor(uuid: string, projects = path.join(os.homedir(), '.claude', 'projects')): string | null {
  if (!UUID.test(String(uuid || ''))) return null;
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(projects, d, `${uuid}.jsonl`);
    try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

// ---- the command line: what a restart keeps, and the Change it carries ----

const EFFORT_LEVELS = stackLib.CLAUDE_EFFORTS as string[];
/** Flags that take no value; any other flag is read as taking one when the next token is not a flag. */
const BOOLEAN_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--strict-mcp-config', '--disable-slash-commands', '--verbose', '--continue', '-c', '--fork-session', '--ide', '--debug', '-d', '--print', '-p', '--bare', '--chrome', '--no-chrome']);
/** Flags whose values run until the next flag (commander variadics). */
const VARIADIC_FLAGS = new Set(['--mcp-config', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--add-dir', '--tools', '--plugin-dir', '--betas', '--file']);
/** The flags a Change owns: removed from the old command, then set from the Change. */
const OWNED = new Set(['--model', '--effort', '--agent', '--permission-mode', '--dangerously-skip-permissions', '--system-prompt', '--system-prompt-file', '--append-system-prompt', '--append-system-prompt-file', '--system-prompt-snapshot', '--disallowedTools', '--disallowed-tools']);
const MAX_TOKENS_ENV = 'CLAUDE_CODE_MAX_OUTPUT_TOKENS';

/** Pure: split a command line into tokens, keeping quotes (the tokens are written back as typed). */
function tokenize(s: string): string[] {
  const out: string[] = [];
  const re = /\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+)+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) { if (m[1]) out.push(m[1]); }
  return out;
}
const unquote = (t: string) => t.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');

/**
 * Pure: a claude command line taken apart: the text before and after the claude invocation, the flags kept
 * (everything not OWNED, minus positionals: the first-message prompt) and the OWNED flags' values, unquoted.
 */
function parseCommand(command: string): { s: string; head: string; exeTok: string; tail: string; keep: string[]; had: Record<string, string[]> } {
  const s = String(command || 'claude');
  const exe = /(^|[\\/\s"'])claude(?:\.exe|\.cmd)?(?=$|[\s"'])/i.exec(s);
  const start = exe ? exe.index + exe[0].length : s.length;
  const op = /\s(?:&&|\|\||;|\|)(?=\s|$)/.exec(s.slice(start));
  const end = op ? start + op.index : s.length;
  const toks = tokenize(s.slice(start, end));
  const keep: string[] = [];
  const had: Record<string, string[]> = {};
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i] as string;
    if (!tok.startsWith('-')) continue; // a positional: the first-message prompt
    const [flag, inline] = tok.split(/=(.*)/s) as [string, string | undefined];
    const values: string[] = [];
    if (inline === undefined && !BOOLEAN_FLAGS.has(flag)) {
      while (i + 1 < toks.length && !(toks[i + 1] as string).startsWith('-')) {
        values.push(toks[++i] as string);
        if (!VARIADIC_FLAGS.has(flag)) break;
      }
    }
    if (OWNED.has(flag)) { had[flag] = inline !== undefined ? [unquote(inline)] : values.map(unquote); continue; }
    keep.push(tok, ...values);
  }
  const head = s.slice(0, start - (exe ? exe[0].length - (exe[1] || '').length : 0));
  const exeTok = exe ? exe[0].slice((exe[1] || '').length) : 'claude';
  return { s, head, exeTok, tail: s.slice(end), keep, had };
}

const denyOf = (had: Record<string, string[]>): string[] => [...(had['--disallowedTools'] || []), ...(had['--disallowed-tools'] || [])]
  .flatMap((v) => v.split(',')).map((x) => x.trim()).filter(Boolean);
const q = (v: string) => `"${v.replace(/(["\\$`])/g, '\\$1')}"`;

/**
 * Pure: the command that brings a claude session back with `change` applied (a field left out keeps the old
 * flag, null drops it). Everything else on the old command line is kept (MCP config, settings file, --tools…)
 * except the first-message prompt: the conversation is resumed, not started again. `files` are where a changed
 * system or appended prompt was written (they go by file: the text may hold quotes no shell agrees on). The
 * --resume itself is added by restoreClaudeCommand (lib/restore.ts).
 */
function relaunchCommand(command: string, agentSessionId: string, change: Change, files: { system?: string | null; append?: string | null } = {}): string {
  const { injectAfterClaudeExe, restoreClaudeCommand } = require('../../restore.ts');
  const { head, exeTok, tail, keep, had } = parseCommand(command);
  const old = (f: string): string | null => had[f]?.[0] ?? null;
  const pick = (v: string | null | undefined, f: string): string | null => (v === undefined ? old(f) : v);
  const flags: string[] = [];
  const model = pick(change.model, '--model');
  if (model) flags.push('--model', model);
  const effort = pick(change.effort, '--effort');
  if (effort) flags.push('--effort', effort);
  const agent = pick(change.agent, '--agent');
  if (agent) flags.push('--agent', agent);
  const mode = change.permissionMode !== undefined ? change.permissionMode : old('--permission-mode') || (had['--dangerously-skip-permissions'] ? 'bypassPermissions' : null);
  if (mode === 'bypassPermissions') flags.push('--dangerously-skip-permissions');
  else if (mode) flags.push('--permission-mode', mode);
  const prompt = (v: string | null | undefined, file: string | null | undefined, inlineFlag: string, fileFlag: string) => {
    if (v === undefined) {
      if (had[inlineFlag]) flags.push(inlineFlag, q(String(old(inlineFlag))));
      if (had[fileFlag]) flags.push(fileFlag, `"${old(fileFlag)}"`);
    } else if (v && file) flags.push(fileFlag, `"${file}"`);
  };
  prompt(change.systemPrompt, files.system, '--system-prompt', '--system-prompt-file');
  prompt(change.appendPrompt, files.append, '--append-system-prompt', '--append-system-prompt-file');
  if (change.systemPrompt !== undefined || change.appendPrompt !== undefined) flags.push('--system-prompt-snapshot', 'off');
  else if (had['--system-prompt-snapshot']) flags.push('--system-prompt-snapshot', String(old('--system-prompt-snapshot')));
  const deny = change.tools === undefined ? denyOf(had) : Object.keys(change.tools || {}).filter((k) => (change.tools as Record<string, boolean>)[k] === false);
  let cmd = `${head}${exeTok} ${[...keep, ...flags].join(' ')}`.trim();
  // Last among the flags and as one comma-joined value: a variadic flag would swallow what follows it.
  if (deny.length) cmd += ` --disallowedTools "${deny.join(',')}"`;
  cmd += tail;
  return restoreClaudeCommand(injectAfterClaudeExe(cmd, ''), agentSessionId).replace(/\s{2,}/g, ' ').trim();
}

/** A prompt file this harness wrote (<termhub data>/core-four/<agent session>.<kind>.md); null if it is not one. */
function promptPath(agentSessionId: string, kind: 'system' | 'append'): string | null {
  return /^[A-Za-z0-9-]{1,64}$/.test(agentSessionId) ? path.join(capture.captureDir(), `${agentSessionId}.${kind}.md`) : null;
}
function writePrompt(agentSessionId: string, kind: 'system' | 'append', text: string): string | null {
  const f = promptPath(agentSessionId, kind);
  if (!f) return null;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  } catch {
    return null;
  }
}
/** The text of a prompt flag: inline, or a file under termhub's capture folder (never any other file). */
function readPrompt(had: Record<string, string[]>, inlineFlag: string, fileFlag: string): string | null {
  const inline = had[inlineFlag];
  if (inline) return String(inline[0] ?? '');
  const f = had[fileFlag]?.[0];
  if (!f || path.dirname(path.resolve(f)) !== capture.captureDir()) return null;
  try { return fs.readFileSync(f, 'utf8'); } catch { return null; }
}

/** Pure but for the prompt files: the Change in force, read back from a command line and env spec. */
function changeFromCommand(command: string, envSpec: Json | null, stack: Json | null = null): Change {
  const { had } = parseCommand(command);
  const first = (f: string): string | null => had[f]?.[0] ?? null;
  const st: Change = {};
  const model = first('--model');
  const effort = first('--effort');
  if (model) st.model = model;
  if (effort) st.effort = effort;
  const agent = first('--agent');
  if (agent) st.agent = agent;
  const sys = readPrompt(had, '--system-prompt', '--system-prompt-file');
  if (sys) st.systemPrompt = sys;
  const app = readPrompt(had, '--append-system-prompt', '--append-system-prompt-file');
  if (app) st.appendPrompt = app;
  const max = Number(envSpec?.env?.[MAX_TOKENS_ENV]);
  if (Number.isInteger(max) && max > 0) st.maxTokens = max;
  const deny = denyOf(had);
  if (deny.length) st.tools = Object.fromEntries(deny.map((k) => [k, false]));
  const mode = first('--permission-mode') || (had['--dangerously-skip-permissions'] ? 'bypassPermissions' : null);
  if (mode) st.permissionMode = mode;
  // The tier this is, when the model and effort are exactly one of the stack's claude tiers.
  const t = model ? ((stack || stackLib.loadStack()).tiers || []).find((x: Json) => x.harness === 'claude' && x.model === model && (x.thinking || null) === effort) : null;
  if (t) st.tier = t.alias;
  return st;
}

/** Pure: an env spec with the output cap set (a number), removed (null) or left as it was (undefined). */
function withMaxTokens(spec: Json | null, v: number | null | undefined): Json | null {
  if (v === undefined) return spec || null;
  const env: Json = { ...((spec && spec.env) || {}) };
  if (v === null) delete env[MAX_TOKENS_ENV]; else env[MAX_TOKENS_ENV] = String(v);
  const unset: string[] = (spec && spec.unset) || [];
  return Object.keys(env).length || unset.length ? { env, unset } : null;
}

// ---- the core_four tool: an MCP config file per session ----

/** termhub's own --mcp-config files end so (Build's are build-<run>.mcp.json): told apart when a command is reused. */
const MCP_SUFFIX = '.jarvis-mcp.json';
const OUR_MCP_FLAG = /\s--mcp-config(?:=|\s+)(?:"[^"]*\.jarvis-mcp\.json"|'[^']*\.jarvis-mcp\.json'|[^\s"']*\.jarvis-mcp\.json)(?=\s|$)/g;

/**
 * Pure: a claude command with exactly one termhub --mcp-config: any earlier one (a restart or a restore reuses
 * the old command, which names the old session's file) removed, then `file` added, quoted as the prompt files
 * are (the command is typed into bash or pwsh). It goes last, before any `&& …`: --mcp-config takes several
 * values, so placed before the first-message prompt it would swallow it. Claude Code reads every --mcp-config
 * it is given, also with Build's --strict-mcp-config (verified on 2.1.334).
 */
function withMcpConfig(command: string, file: string | null): string {
  const s = String(command || '').replace(OUR_MCP_FLAG, '');
  if (!file) return s;
  const { tail } = parseCommand(s);
  const at = s.length - tail.length;
  return `${s.slice(0, at)} --mcp-config "${file}"${s.slice(at)}`;
}

/** Write a session's MCP config (the jarvis server at `url`) under termhub's data dir; its path, or null. */
function writeMcpConfig(id: string, url: string): string | null {
  if (!capture.ID.test(id)) return null;
  const f = path.join(capture.captureDir(), `${id}${MCP_SUFFIX}`);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { jarvis: { type: 'http', url } } }));
    return f;
  } catch {
    return null;
  }
}

// ---- the harness ----

const RESTART_FIELDS = ['model', 'effort', 'agent', 'systemPrompt', 'appendPrompt', 'maxTokens', 'tools'] as const;

const harness: Harness = {
  kind: 'claude',
  controls: {
    tier: 'restart', model: 'restart', effort: 'restart', agent: 'restart', systemPrompt: 'restart', appendPrompt: 'restart',
    maxTokens: 'restart', tools: 'restart', permissionMode: 'restart', compact: 'live',
  },

  spawn(session, env, command) {
    const id = String(session.id);
    const url = capture.proxyUrlFor(id, 'anthropic');
    const add: Json = {};
    if (url && !env.ANTHROPIC_BASE_URL) add.ANTHROPIC_BASE_URL = url;
    const mcpUrl = capture.mcpUrlFor(id);
    const file = mcpUrl ? writeMcpConfig(id, mcpUrl) : null;
    return { env: add, command: withMcpConfig(command, file), capturing: !!url && (env.ANTHROPIC_BASE_URL || add.ANTHROPIC_BASE_URL) === url };
  },

  async view(session) {
    const file = session.transcriptFile();
    session._cfTally = readTally(session._cfTally || null, file);
    return file ? tallyView(session._cfTally) : null;
  },

  current(session) {
    return changeFromCommand(String(session.command || ''), session.envSpec || null);
  },

  async entries(src) {
    const file = src.session ? src.session.transcriptFile() : transcriptFor(String(src.agentSession || ''));
    if (!src.session && !file) {
      throw Object.assign(new Error(UUID.test(String(src.agentSession || '')) ? 'no transcript for that Claude session under ~/.claude/projects' : 'agent_session: a Claude session uuid'), { status: UUID.test(String(src.agentSession || '')) ? 404 : 400 });
    }
    let text = '';
    try { text = file ? fs.readFileSync(file, 'utf8') : ''; } catch { /* not written yet */ }
    const entries = entriesFrom(text);
    const model = [...entries].reverse().find((e) => e.model)?.model || null;
    return { entries, model, effort: null, window: anthropic.windowOf(model), prices: null, file, port: null };
  },

  async apply(session, change, actions): Promise<Applied> {
    if (!session.agentSessionId) return { done: [], error: 'only a claude session termhub started (it knows the conversation id) can be changed', status: 400 };
    const fields = fieldsOf(change);
    if (actions.compact) {
      if (fields.length || change.clear || actions.restart) return { done: [], error: 'compact goes on its own: it is typed into the session', status: 400 };
      const focus = typeof actions.compact === 'string' ? actions.compact.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500) : '';
      session.write(`/compact${focus ? ` ${focus}` : ''}`);
      session.write('\r');
      return { done: ['/compact typed'] };
    }
    if (!fields.length && !change.clear && !actions.restart) return { done: [], error: 'nothing to change', status: 400 };
    const c: Change = { ...change };
    if (c.clear) for (const k of RESTART_FIELDS) if ((c as Json)[k] === undefined) (c as Json)[k] = null;
    if (c.model && !/^[A-Za-z0-9._\-[\]]{1,60}$/.test(c.model)) return { done: [], error: 'model: a Claude model (haiku, sonnet, opus or a full id), not provider/model', status: 400 };
    if (c.effort && !EFFORT_LEVELS.includes(c.effort)) return { done: [], error: `effort: one of ${EFFORT_LEVELS.join(', ')}`, status: 400 };
    const id = String(session.agentSessionId);
    const files: { system?: string | null; append?: string | null } = {};
    if (c.systemPrompt) { files.system = writePrompt(id, 'system', c.systemPrompt); if (!files.system) return { done: [], error: 'could not write the system prompt', status: 500 }; }
    if (c.appendPrompt) { files.append = writePrompt(id, 'append', c.appendPrompt); if (!files.append) return { done: [], error: 'could not write the appended prompt', status: 500 }; }
    const command = relaunchCommand(String(session.command || ''), id, c, files);
    const envSpec = withMaxTokens(session.envSpec || null, c.maxTokens);
    return { done: [`restarted with ${fields.length ? fields.join(', ') : change.clear ? 'everything cleared' : 'the same settings'}`], restart: { command, envSpec } };
  },
};

module.exports = { harness, newTally, feedTally, tallyView, readTally, entriesFrom, transcriptFor, tokenize, parseCommand, relaunchCommand, changeFromCommand, withMaxTokens, withMcpConfig, EFFORT_LEVELS, MAX_TOKENS_ENV };
