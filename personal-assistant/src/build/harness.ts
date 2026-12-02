'use strict';

// Which agent harness a Build run uses, and everything opencode-specific about it (docs/native/CORE-FOUR.md,
// D36). Build is one agent per task (D30); the agent is Claude Code on the subscription unless the run's
// model is an opencode model: a `provider/model` (`openrouter/deepseek/deepseek-v4.1-flash-1017`) or an
// opencode tier of termhub's model stack (`workhorse-bm`; termhub/model-stack.json, GET /api/model-stack).
// A claude tier of the stack (`cc-sonnet`) is the Claude model it names.
//
//   resolveModel(name)          → {harness, model, variant?, maxTokens?, tier?}; a 400 for an unknown name
//   opencodeConfig(r, ctx)      pure: what the run's opencode reads from OPENCODE_CONFIG_CONTENT — the
//                               profile's permission rules (read-only modes deny edits and every command
//                               but `pa run …` and read-only ones), MCP servers and subagents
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
/** Read-only commands a read-only run may still run (Claude Code's dontAsk allows the same kind). */
const READ_ONLY_BASH = ['ls*', 'cat *', 'head *', 'tail *', 'wc *', 'grep *', 'rg *', 'find *', 'pwd', 'git status*', 'git log*', 'git diff*', 'git show*', 'git branch*', 'git ls-files*', 'git rev-parse*', 'git blame*'];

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
 * named servers ({name: Claude-format config}), `pa` the run's pa command. opencode runs with --auto (every
 * permission not denied here is granted: Build's own default is bypass, in the run's worktree).
 */
function opencodeConfig(r: Json, { mcp = {}, pa = null, readOnly = false }: { mcp?: Json; pa?: string | null; readOnly?: boolean } = {}): { config: Json; notes: string[] } {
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
    if (pa) bash[`${pa} run *`] = 'allow';
  }
  for (const rule of r.tools?.allow || []) { const x = ruleOf(rule); if (x) add(x[0], x[1], 'allow'); else notes.push(`allow rule "${rule}" has no opencode meaning`); }
  for (const rule of r.tools?.deny || []) { const x = ruleOf(rule); if (x) add(x[0], x[1], 'deny'); else notes.push(`deny rule "${rule}" has no opencode meaning`); }
  if (Object.keys(bash).length) {
    // opencode matches the last pattern that fits: the catch-all first.
    permission.bash = Object.fromEntries(Object.entries(bash).sort(([a], [b]) => Number(b === '*') - Number(a === '*')));
  }
  const config: Json = { $schema: 'https://opencode.ai/config.json' };
  if (Object.keys(permission).length) config.permission = permission;
  const servers: Json = {};
  for (const [name, s] of Object.entries(mcp || {})) {
    const m = mcpOf(s);
    if (m) servers[name] = m; else notes.push(`MCP server "${name}" has no command or url`);
  }
  if (Object.keys(servers).length) config.mcp = servers;
  const agents: Json = {};
  for (const s of r.subagents || []) {
    const tools: Json = {};
    if (s.tools && s.tools.length) {
      const keep = new Set(s.tools.map((t: string) => TOOL[t] || t.toLowerCase()));
      for (const t of ['bash', 'read', 'grep', 'glob', 'list', 'edit', 'write', 'patch', 'webfetch', 'websearch', 'task', 'todowrite']) tools[t] = keep.has(t) || (t === 'write' || t === 'patch' ? keep.has('edit') : false);
    }
    const model = s.model && String(s.model).includes('/') ? s.model : null;
    if (s.model && s.model !== 'inherit' && !model) notes.push(`subagent ${s.name}: ${s.model} is a Claude model; in opencode it uses the run's model`);
    agents[s.name] = { mode: 'subagent', description: s.description, prompt: s.prompt, ...(model ? { model } : {}), ...(Object.keys(tools).length ? { tools } : {}) };
  }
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

/** opencode's CLI: OPENCODE_BIN, else ~/.opencode/bin/opencode when present (a service's PATH often lacks it), else PATH. */
function bin(): string {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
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
  // summarize sizes the window from Claude's table; an opencode model's comes from the stack.
  const r2 = await resolveModel(run.model).catch(() => null);
  if (r2 && r2.context) {
    view.context.window = r2.context;
    view.context.pct = Math.min(100, Math.round((view.context.tokens / r2.context) * 100));
  }
  view.totals.cost_is = 'opencode (real provider price)';
  return { ...view, harness: 'opencode', session: id, last_at: agents.map((a) => a.parsed.last_at).filter(Boolean).sort().pop() || null, ...(found ? { found } : {}), exports };
}

/** Keeps the raw opencode exports (main + subagents) in the run folder. */
function archive(view: Json | null, dest: string): void {
  if (!view || !Array.isArray(view.exports)) return;
  for (const ex of view.exports) {
    const id = String(ex?.info?.id || '');
    if (/^ses_[A-Za-z0-9]+$/.test(id)) fs.writeFileSync(path.join(dest, `opencode-${id}.json`), JSON.stringify(ex, null, 1));
  }
}

module.exports = { CLAUDE, modelName, harnessOf, stack, nearestVariant, resolveModel, ruleOf, mcpOf, opencodeConfig, launch, bin, findSession, parseExport, readRun, archive, READ_ONLY_BASH };
