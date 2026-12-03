'use strict';

// Which agent harness a Build run uses, and everything opencode-specific about it (docs/native/CORE-FOUR.md,
// D36). Build is one agent per task (D30); the agent is Claude Code on the subscription unless the run's
// model is an opencode model: a `provider/model` (`openrouter/deepseek/deepseek-v4.1-flash-1017`) or an
// opencode tier of termhub's model stack (`workhorse-bm`; termhub/model-stack.json, GET /api/model-stack).
// A claude tier of the stack (`cc-sonnet`) is the Claude model it names.
//
//   resolveModel(name)          → {harness, model, variant?, maxTokens?, tier?}; a 400 for an unknown name
//   opencodeConfig(r, ctx)      pure: what the run's opencode reads from OPENCODE_CONFIG_CONTENT — the
//                               secrets guard (D41: read patterns and the opencode-secret-guard.mjs plugin), the
//                               profile's permission rules (read-only modes deny edits and every command
//                               but `pa run …` and read-only ones, READ_ONLY_BASH), MCP servers and
//                               subagents (a Claude model mapped through the stack's `equivalents`)
//   launch(r, ctx)              pure: the command line and env for the termhub session (the steer —
//                               effort, output cap — goes to termhub's plugin as JARVIS_STEER)
//   readRun(run)                the run's tracking view (track.ts summarize shape) from opencode's own
//                               store: the session whose directory is the run's folder, and its child
//                               sessions (subagents), through `opencode db` and `opencode export`
//   archive(run, dest)          the raw exports into the run folder
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CLAUDE = ['haiku', 'sonnet', 'opus', 'fable'];
const PROVIDER_MODEL = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._\-/:]*$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VARIANT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });

/** The stack's tier names known without a network call: the last stack termhub gave, and the repo's own file. */
function knownTiers(): Set<string> {
  const out = new Set<string>();
  for (const t of (stackCache?.stack?.tiers || []) as Json[]) out.add(String(t.alias));
  try {
    const file = path.join(require('../config.ts').config.toolDir, '..', 'termhub', 'model-stack.json');
    for (const t of JSON.parse(fs.readFileSync(file, 'utf8')).tiers || []) out.add(String(t.alias));
  } catch { /* no termhub checkout next to this one */ }
  return out;
}

/** Is this a model name Build can be given: a Claude model, a provider/model, or a known tier? Lowercased; null when not. */
function modelName(v: unknown): string | null {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'claude-fable-5-2' || s === 'claude-fable-5-1') return 'fable';
  if (CLAUDE.includes(s) || PROVIDER_MODEL.test(s)) return s;
  return ALIAS.test(s) && knownTiers().has(s) ? s : null;
}

/** Pure: the harness a stored run's model means. */
function harnessOf(run: { model?: unknown } | null | undefined): 'claude' | 'opencode' {
  return String(run?.model || '').includes('/') ? 'opencode' : 'claude';
}

/** Pure: what a run's cost_usd is: real provider money (opencode) or notional API-price dollars on the subscription (Claude). */
function costKind(run: { model?: unknown } | null | undefined): 'real' | 'notional' {
  return harnessOf(run) === 'opencode' ? 'real' : 'notional';
}

/** Pure: the runs' cost, the two kinds kept apart (never add real money to a notional meter). */
function splitCost(runs: Array<{ model?: unknown; cost_usd?: unknown }>): { real_usd: number; notional_usd: number } {
  const out = { real_usd: 0, notional_usd: 0 };
  for (const r of runs) out[costKind(r) === 'real' ? 'real_usd' : 'notional_usd'] += Number(r.cost_usd) || 0;
  return out;
}

/** Pure: the model names Build takes, in words, for a tool or form description (tiers from the repo's stack file). */
function modelHelp(): string {
  const tiers = [...knownTiers()];
  return `haiku, sonnet, opus or fable (Claude Code on the subscription); a model-stack tier${tiers.length ? ` (${tiers.join(', ')})` : ''}, where cc-* tiers are Claude and the rest run in opencode; or any opencode provider/model such as openrouter/deepseek/deepseek-v4.1-flash-1017 (opencode, real provider cost)`;
}

/** The models a picker offers: the Claude aliases, then the stack's available opencode tiers (termhub; the repo file when it is away). */
async function modelChoices(): Promise<string[]> {
  const s = await stack();
  const tiers = s && Array.isArray(s.tiers) ? (s.tiers as Json[]).filter((t) => t.harness === 'opencode' && t.available !== false).map((t) => String(t.alias)) : [...knownTiers()].filter((t) => !t.startsWith('cc-'));
  return [...CLAUDE, ...tiers];
}

let stackCache: { at: number; stack: Json } | null = null;
/** termhub's resolved model stack (tiers with price, context, variants), cached 10 minutes; null when termhub is away. */
async function stack(): Promise<Json | null> {
  if (stackCache && Date.now() - stackCache.at < 600_000) return stackCache.stack;
  try {
    const s = await require('../dispatch/termhub.ts').api('/api/model-stack', { timeoutMs: 70_000 });
    if (s && Array.isArray(s.tiers)) stackCache = { at: Date.now(), stack: s };
    return s;
  } catch { return stackCache ? stackCache.stack : null; }
}

/** The stack's {Claude alias: opencode provider/model}: termhub's answer, else the repo's termhub/model-stack.json; null when neither has it. */
async function equivalents(): Promise<Json | null> {
  const s = await stack();
  if (s && s.equivalents && typeof s.equivalents === 'object') return s.equivalents;
  try {
    const file = path.join(require('../config.ts').config.toolDir, '..', 'termhub', 'model-stack.json');
    const e = JSON.parse(fs.readFileSync(file, 'utf8')).equivalents;
    return e && typeof e === 'object' ? e : null;
  } catch { return null; }
}

/** Pure: the closest effort variant a model offers (`variants` empty = unknown, keep the ask). */
function nearestVariant(want: string | null, variants: string[]): string | null {
  if (!want) return null;
  if (!variants.length || variants.includes(want)) return want;
  const i = VARIANT_ORDER.indexOf(want);
  const ranked = variants.filter((v) => VARIANT_ORDER.includes(v)).sort((a, b) => Math.abs(VARIANT_ORDER.indexOf(a) - i) - Math.abs(VARIANT_ORDER.indexOf(b) - i) || VARIANT_ORDER.indexOf(b) - VARIANT_ORDER.indexOf(a));
  return ranked[0] || null;
}

/** What a model name runs on. Claude names need nothing; a tier alias asks termhub's stack. */
async function resolveModel(name: unknown, st: Json | null = null): Promise<{ harness: 'claude' | 'opencode'; model: string; variant: string | null; maxTokens: number | null; tier: string | null; variants: string[]; context: number | null }> {
  const m = modelName(name);
  if (!m) throw bad(`model must be ${CLAUDE.join(', ')}, a provider/model for opencode, or a tier of the model stack`);
  const none = { variant: null, maxTokens: null, tier: null, variants: [] as string[], context: null };
  if (CLAUDE.includes(m)) return { harness: 'claude', model: m, ...none };
  const s = st || (await stack());
  const tiers: Json[] = (s && s.tiers) || [];
  if (m.includes('/')) {
    const t = tiers.find((x) => x.harness === 'opencode' && x.model === m);
    return { harness: 'opencode', model: m, ...none, variants: t?.variants || [], context: t?.context || null };
  }
  const t = tiers.find((x) => x.alias === m);
  if (!t) throw bad(s ? `no tier "${m}" in the model stack (${tiers.map((x) => x.alias).join(', ')})` : `"${m}" is not a Claude model and termhub's model stack could not be read`);
  if (t.available === false) throw bad(`tier ${m} is not available: ${t.why || 'opencode does not offer its model'}`);
  if (t.harness === 'claude') return { harness: 'claude', model: modelName(t.model) || 'sonnet', ...none };
  return { harness: 'opencode', model: String(t.model).toLowerCase(), variant: t.thinking || null, maxTokens: t.maxTokens || null, tier: t.alias, variants: t.variants || [], context: t.context || null };
}

// ---- launch ----

/** Claude Code tool names → opencode's. */
const TOOL = { Bash: 'bash', Read: 'read', Grep: 'grep', Glob: 'glob', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', WebFetch: 'webfetch', WebSearch: 'websearch', Task: 'task', TodoWrite: 'todowrite', NotebookEdit: 'edit', LS: 'list' } as Record<string, string>;
const PERMISSIONED = new Set(['bash', 'edit', 'webfetch', 'websearch', 'task', 'read', 'glob', 'grep', 'list']);
/**
 * A read-only run's bash rules (Claude Code's dontAsk allows the same kind of thing). How opencode reads them
 * (checked against its permission code and docs, 1.18): every command of a compound line (`a && b | c`, and each
 * `$(…)`) is checked on its own; `*` matches any text, spaces included, and a pattern ending in ` *` also
 * matches the bare command; there is no "most specific wins": the LAST pattern that matches decides. So the
 * order here is the rule:
 *   1. `*` deny (first: everything not named below is refused);
 *   2. ALLOW: commands that only read or print — listing, reading, searching, sizes, versions, git inspection;
 *   3. DENY, after the allows: the flags that turn an allowed command into one that writes or runs other code
 *      (find -exec/-ok/-delete/-fprint/-fls, fd --exec, rg --pre, sed -i and a sed script's w/e commands,
 *      git --output/--ext-diff, git grep -O, sort -o, tree -o, file -C) and any output redirect (`>`, which opencode keeps in the checked text);
 *   4. `pa run *` allow, last, so the agent can always report (opencodeConfig adds it).
 * Not here on purpose: anything that runs code (awk, xargs, node, python, sh, make, npm …), and every
 * command that changes files or git state. A false refusal costs the agent a retry; a false allow costs a
 * write a read-only run promised not to make, so the deny side is broad (`sed *e *` also refuses
 * `sed -n '/use /p'`, and `*>*` any command with a `>` in it, `rg '=>'` too; the agent has other ways to read).
 */
const READ_ONLY_BASH = [
  'pwd', 'ls', 'ls *', 'tree', 'tree *', 'cat *', 'head *', 'tail *', 'wc *', 'stat *', 'file *', 'du *', 'df *',
  'grep *', 'egrep *', 'rg *', 'fd *', 'find *', 'jq *', 'sed -n *', 'sort *', 'cut *', 'diff *', 'cmp *', 'basename *', 'dirname *', 'realpath *', 'readlink *',
  'which *', 'type *', 'command -v *', 'echo', 'echo *', 'printf *', 'date', 'whoami', 'uname', 'uname *',
  'node --version', 'node -v', 'npm --version', 'npm -v', 'npm ls *', 'npm view *', 'git --version', 'python --version', 'python3 --version', 'opencode --version', 'claude --version',
  'git status *', 'git log *', 'git diff *', 'git show *', 'git ls-files *', 'git ls-tree *', 'git rev-parse *', 'git rev-list *', 'git blame *', 'git grep *',
  'git describe *', 'git shortlog *', 'git cat-file *', 'git merge-base *', 'git name-rev *', 'git for-each-ref *', 'git reflog', 'git reflog show *', 'git stash list *',
  // branch, tag, remote and config also write with other flags: only their listing forms, exactly.
  'git branch', 'git branch -a', 'git branch -r', 'git branch -v', 'git branch -vv', 'git branch -av', 'git branch --show-current', 'git branch --list',
  'git tag', 'git tag -l', 'git tag --list', 'git remote', 'git remote -v', 'git remote get-url *',
  'git config --get *', 'git config --get-all *', 'git config --get-regexp *', 'git config --list', 'git config -l',
];
/** Denied after the allows (the last match wins): what makes an allowed command write or run something. No space
 *  before the flag (`find *-exec*`, not `find * -exec*`): `find -exec …` with no path must be caught too. */
const READ_ONLY_DENY = [
  'find *-exec*', 'find *-ok*', 'find *-delete*', 'find *-fprint*', 'find *-fls*',
  'fd *-x*', 'fd *-X*', 'fd *--exec*',
  'rg *--pre*',
  'sed *-i*', 'sed *--in-place*', 'sed *w *', 'sed *W *', 'sed *e *',
  'git *--output*', 'git grep *-O*', 'git grep *--open-files-in-pager*', 'git *--ext-diff*',
  'sort *-o*', 'sort *--output*', 'tree *-o *', 'file *-C*', 'file *--compile*',
  '*>*',
];

/** Pure: one Claude Code rule (`Bash(npm test:*)`, `WebFetch`) as [tool, pattern | null]; null when it has no opencode meaning. */
function ruleOf(rule: string): [string, string | null] | null {
  const m = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(String(rule).trim());
  if (!m) return null;
  const tool = TOOL[m[1] as string] || (PERMISSIONED.has(String(m[1]).toLowerCase()) ? String(m[1]).toLowerCase() : null);
  if (!tool) return null;
  const pat = m[2] == null ? null : m[2].replace(/:\*$/, ' *');
  return [tool, pat];
}

/** Pure: a Claude-format MCP server ({command, args, env} or {type: http|sse, url, headers}) as opencode's. */
function mcpOf(s: Json): Json | null {
  if (s && typeof s.command === 'string') return { type: 'local', command: [s.command, ...(Array.isArray(s.args) ? s.args.map(String) : [])], ...(s.env ? { environment: s.env } : {}), enabled: true };
  if (s && typeof s.url === 'string') return { type: 'remote', url: s.url, ...(s.headers ? { headers: s.headers } : {}), enabled: true };
  return null;
}

/**
 * Pure: the run's opencode config. `r` is the resolved profile (src/build/profiles.ts resolve), `mcp` the
 * named servers ({name: Claude-format config}), `pa` the run's pa command, `equivalents` the model stack's
 * {Claude alias: opencode provider/model} (GET /api/model-stack). opencode runs with --auto (every
 * permission not denied here is granted: Build's own default is bypass, in the run's worktree).
 */
function opencodeConfig(r: Json, { mcp = {}, pa = null, readOnly = false, equivalents = null }: { mcp?: Json; pa?: string | null; readOnly?: boolean; equivalents?: Json | null } = {}): { config: Json; notes: string[] } {
  const notes: string[] = [];
  const permission: Json = {};
  const bash: Json = {};
  const add = (tool: string, pat: string | null, how: 'allow' | 'deny') => {
    if (tool === 'bash' && pat) bash[pat] = how;
    else if (tool === 'bash') bash['*'] = how;
    else permission[tool] = how;
  };
  if (readOnly) {
    permission.edit = 'deny';
    bash['*'] = 'deny';
    for (const p of READ_ONLY_BASH) bash[p] = 'allow';
  }
  for (const rule of r.tools?.allow || []) { const x = ruleOf(rule); if (x) add(x[0], x[1], 'allow'); else notes.push(`allow rule "${rule}" has no opencode meaning`); }
  for (const rule of r.tools?.deny || []) { const x = ruleOf(rule); if (x) add(x[0], x[1], 'deny'); else notes.push(`deny rule "${rule}" has no opencode meaning`); }
  if (readOnly) {
    // After the allows, the profile's too: opencode lets the last matching pattern decide (READ_ONLY_BASH).
    for (const p of READ_ONLY_DENY) { delete bash[p]; bash[p] = 'deny'; }
    if (pa) { delete bash[`${pa} run *`]; bash[`${pa} run *`] = 'allow'; }
  }
  if (Object.keys(bash).length) {
    // opencode matches the last pattern that fits: the catch-all first, the rest in the order written.
    permission.bash = Object.fromEntries(Object.entries(bash).sort(([a], [b]) => Number(b === '*') - Number(a === '*')));
  }
  // The secrets guard (D41, src/build/secretGuard.ts): opencode's own read patterns, then a plugin that checks bash,
  // grep and read calls with the same rules as Claude Code's hook (it acts only with JARVIS_SECRET_GUARD=1, set by Build).
  const SG = require('./secretGuard.ts');
  if (r.secretGuard !== false && permission.read !== 'deny') permission.read = SG.opencodeReadRules();
  const config: Json = { $schema: 'https://opencode.ai/config.json' };
  if (Object.keys(permission).length) config.permission = permission;
  if (r.secretGuard !== false) config.plugin = [SG.opencodePlugin()];
  // termhub's `jarvis` MCP server (core_four) writes files, so a read-only run goes without it, as Claude Code's
  // dontAsk and plan modes deny it (no allow rule for mcp__jarvis__core_four in profiles.ts launchFlags).
  if (readOnly) config.tools = { 'jarvis_*': false };
  const servers: Json = {};
  for (const [name, s] of Object.entries(mcp || {})) {
    const m = mcpOf(s);
    if (m) servers[name] = m; else notes.push(`MCP server "${name}" has no command or url`);
  }
  if (Object.keys(servers).length) config.mcp = servers;
  // Subagent models: a provider/model as is; a Claude alias through the stack's `equivalents` (the same model on
  // OpenRouter), else the run's model with a note. The profile's subagent model is the default for subagents
  // without their own (Claude Code's CLAUDE_CODE_SUBAGENT_MODEL), opencode's built-in ones (general, explore) too.
  const subModel = (m: unknown, who: string): string | null => {
    const v = String(m ?? '').trim();
    if (!v || v === 'inherit') return null;
    if (v.includes('/')) return v;
    const eq = equivalents && typeof equivalents[v] === 'string' ? String(equivalents[v]) : null;
    if (!eq) notes.push(`${who}: ${v} is a Claude model with no opencode equivalent in the model stack; in opencode it uses the run's model`);
    return eq;
  };
  const fallback = subModel(r.subagentModel, 'subagent model');
  const agents: Json = {};
  for (const s of r.subagents || []) {
    const tools: Json = {};
    if (s.tools && s.tools.length) {
      const keep = new Set(s.tools.map((t: string) => TOOL[t] || t.toLowerCase()));
      for (const t of ['bash', 'read', 'grep', 'glob', 'list', 'edit', 'write', 'patch', 'webfetch', 'websearch', 'task', 'todowrite']) tools[t] = keep.has(t) || (t === 'write' || t === 'patch' ? keep.has('edit') : false);
    }
    const model = s.model === 'inherit' ? null : s.model ? subModel(s.model, `subagent ${s.name}`) : fallback;
    agents[s.name] = { mode: 'subagent', description: s.description, prompt: s.prompt, ...(model ? { model } : {}), ...(Object.keys(tools).length ? { tools } : {}) };
  }
  if (fallback) for (const name of ['general', 'explore']) if (!agents[name]) agents[name] = { model: fallback };
  if (Object.keys(agents).length) config.agent = agents;
  return { config, notes };
}

/** Pure: the run's opencode command and session env. The opening prompt rides --prompt, as dispatch does. */
function launch(m: { model: string; variant: string | null; maxTokens: number | null; tier: string | null }, { promptPath, config, effort = null, variants = [] }: { promptPath: string; config: Json; effort?: string | null; variants?: string[] }): { command: string; env: Record<string, string>; variant: string | null } {
  const variant = nearestVariant(effort || m.variant, variants);
  const steer: Json = {};
  if (variant) steer.variant = variant;
  if (m.maxTokens) steer.maxTokens = m.maxTokens;
  if (m.tier) steer.tier = m.tier;
  const env: Record<string, string> = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  if (Object.keys(steer).length) env.JARVIS_STEER = JSON.stringify(steer);
  const prompt = `Read ${promptPath.replace(/\\/g, '/')} for your full instructions, then do the task it describes.`;
  return { command: `opencode --auto -m ${m.model} --prompt "${prompt.replace(/"/g, '')}"`, env, variant };
}

// ---- tracking: opencode's own store ----

/** opencode's CLI: OPENCODE_BIN (environment or .env), else ~/.opencode/bin/opencode when present (a service's PATH often lacks it), else PATH.
 *  termhub/lib/opencodeBin.ts repeats this order: change both. */
function bin(): string {
  const set = require('../config.ts').env('OPENCODE_BIN');
  if (set) return set;
  const home = path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  return fs.existsSync(home) ? home : 'opencode';
}
function cli(args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin(), args, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err: Error | null, out: string) => (err ? reject(err) : resolve(String(out))));
  });
}
const sql = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
async function query(q: string): Promise<Json[]> {
  const out = await cli(['db', q, '--format', 'json']);
  const i = out.indexOf('[');
  return i >= 0 ? JSON.parse(out.slice(i)) : [];
}

/** The run's main opencode session: the first top-level one opened in the run's folder. */
async function findSession(cwd: string): Promise<string | null> {
  const rows = await query(`select id from session where directory = ${sql(cwd)} and parent_id is null order by time_created limit 1`);
  return rows[0]?.id || null;
}

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const iso = (ms: unknown) => (n(ms) ? new Date(n(ms)).toISOString() : null);
function shortArgs(input: Json): string {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.filePath ?? input.pattern ?? input.url ?? input.description ?? Object.values(input)[0];
  return String(v ?? '').replace(/\s+/g, ' ').slice(0, 120);
}

/** Pure: one `opencode export` as track.ts parseAgent's shape (real cost, not list prices). */
function parseExport(ex: Json): Json {
  const info = ex?.info || {};
  const calls: Json[] = [];
  const compactions: Json[] = [];
  let turns = 0;
  let context = 0;
  let model: string | null = info.model ? `${info.model.providerID}/${info.model.id}` : null;
  let messages = 0;
  let started: string | null = iso(info.time?.created);
  let last: string | null = iso(info.time?.updated);
  for (const m of ex?.messages || []) {
    const i = m.info || {};
    for (const p of m.parts || []) {
      if (p.type === 'compaction') compactions.push({ at: iso(i.time?.created), trigger: p.auto ? 'auto' : 'manual', pre: null, post: null });
      if (p.type === 'tool') {
        const t = p.state?.time || {};
        calls.push({ id: p.callID || p.id, name: String(p.tool), args: shortArgs(p.state?.input), at: iso(t.start) || iso(i.time?.created), ok: p.state?.status === 'completed' ? true : p.state?.status === 'error' ? false : null, ms: n(t.end) > n(t.start) ? n(t.end) - n(t.start) : null });
      }
    }
    if (i.role === 'user') turns++;
    if (i.role !== 'assistant') continue;
    messages++;
    if (i.modelID) model = `${i.providerID}/${i.modelID}`;
    const tk = i.tokens || {};
    const ctx = n(tk.input) + n(tk.cache?.read) + n(tk.cache?.write);
    if (ctx) context = ctx;
    last = iso(i.time?.completed || i.time?.created) || last;
  }
  const t = info.tokens || {};
  return {
    model, turns, started_at: started, last_at: last, cost_usd: n(info.cost), messages, context_tokens: context, compactions,
    tokens: { in: n(t.input), out: n(t.output) + n(t.reasoning), cache_read: n(t.cache?.read), cache_write: n(t.cache?.write) },
    calls,
  };
}

const exportCache = new Map<string, { updated: number; ex: Json }>();
async function exportOf(id: string, updated: number): Promise<Json | null> {
  const hit = exportCache.get(id);
  if (hit && hit.updated === updated) return hit.ex;
  const out = await cli(['export', id], 60_000);
  const i = out.indexOf('{');
  const ex = i >= 0 ? JSON.parse(out.slice(i)) : null;
  exportCache.set(id, { updated, ex });
  if (exportCache.size > 100) exportCache.delete(exportCache.keys().next().value as string);
  return ex;
}

/**
 * A run's tracking view from opencode's store (null before its session exists): the main session and
 * its children (subagent sessions), summarised like a Claude run (track.ts summarize). `sessionId` is
 * the stored one (run.claude_session), else it is looked up by the run's folder and returned as `found`.
 */
async function readRun(run: Row): Promise<Json | null> {
  const T = require('./track.ts');
  let id = run.claude_session ? String(run.claude_session) : null;
  let found: string | null = null;
  if (!id || !id.startsWith('ses_')) {
    if (!run.cwd) return null;
    id = await findSession(String(run.cwd));
    if (!id) return null;
    found = id;
  }
  const rows = await query(`select id, parent_id, title, agent, time_updated from session where id = ${sql(id)} or parent_id = ${sql(id)} order by time_created`);
  const agents: Json[] = [];
  const exports: Json[] = [];
  for (const r of rows) {
    const ex = await exportOf(String(r.id), n(r.time_updated));
    if (!ex) continue;
    exports.push(ex);
    const main = r.id === id;
    agents.push({ id: main ? 'main' : String(r.id), kind: main ? 'main' : 'subagent', type: main ? 'main' : r.agent || null, description: main ? null : r.title || null, finished: !main, parent_call: null, parsed: parseExport(ex) });
  }
  if (!agents.length) return null;
  const live = ['starting', 'running', 'waiting', 'idle'].includes(String(run.state));
  const view = T.summarize(agents, { runLive: live, endedAt: run.ended_at ? String(run.ended_at) : null });
  // summarize sizes the window from Claude's table; an opencode model's comes from the stack, else opencode's own
  // model registry, else it is unknown (null) rather than Claude's 200k.
  const r2 = await resolveModel(run.model).catch(() => null);
  const win = (r2 && r2.context) || registryContext(String(run.model || ''));
  view.context.window = win;
  view.context.pct = win ? Math.min(100, Math.round((view.context.tokens / win) * 100)) : null;
  view.totals.cost_is = 'opencode (real provider price)';
  return { ...view, harness: 'opencode', session: id, last_at: agents.map((a) => a.parsed.last_at).filter(Boolean).sort().pop() || null, ...(found ? { found } : {}), exports };
}

/**
 * Pure: a run view whose real cost is the provider's own figure when termhub's proxy saw one (`cf`: termhub's
 * core-four view of the run's session; its `capture.reported` sums the cost OpenRouter reported on each reply).
 * opencode prices from its registry and undercounted OpenRouter 4 to 7 times in live runs, which would let a run
 * pass its cost cap. The larger figure wins (calls the proxy does not see still count); the same rule as
 * termhub's view (termhub/lib/coreFour/index.ts withReportedCost).
 */
function withReportedCost(view: Json, cf: Json | null): Json {
  const r = cf?.capture?.reported;
  const own = n(view?.totals?.cost_usd);
  if (!r || !view?.totals || n(r.cost_usd) <= own) return view;
  return { ...view, totals: { ...view.totals, cost_usd: n(r.cost_usd), cost_harness_usd: own, cost_is: `reported by the provider (${n(r.calls)} call${n(r.calls) === 1 ? '' : 's'})` } };
}

let registry: { file: string; mtime: number; data: Json } | null = null;
/** A provider/model's context window from opencode's cached model registry (<cache>/opencode/models.json, models.dev); null when unknown. */
function registryContext(model: string): number | null {
  const i = model.indexOf('/');
  if (i <= 0) return null;
  try {
    const file = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'opencode', 'models.json');
    const mtime = fs.statSync(file).mtimeMs;
    if (!registry || registry.file !== file || registry.mtime !== mtime) registry = { file, mtime, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    const c = Number(registry.data?.[model.slice(0, i)]?.models?.[model.slice(i + 1)]?.limit?.context);
    return c > 0 ? c : null;
  } catch { return null; }
}

/** Keeps the raw opencode exports (main + subagents) in the run folder. */
function archive(view: Json | null, dest: string): void {
  if (!view || !Array.isArray(view.exports)) return;
  for (const ex of view.exports) {
    const id = String(ex?.info?.id || '');
    if (/^ses_[A-Za-z0-9]+$/.test(id)) fs.writeFileSync(path.join(dest, `opencode-${id}.json`), JSON.stringify(ex, null, 1));
  }
}

module.exports = { CLAUDE, modelName, harnessOf, costKind, splitCost, modelHelp, modelChoices, knownTiers, stack, equivalents, nearestVariant, resolveModel, ruleOf, mcpOf, opencodeConfig, launch, bin, findSession, parseExport, readRun, withReportedCost, registryContext, archive, READ_ONLY_BASH, READ_ONLY_DENY };
