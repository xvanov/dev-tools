'use strict';

// What a Build run did and what it cost, read from Claude Code's own
// transcripts (PLAN.md D30). A session is
//
//   ~/.claude/projects/<cwd, non-alphanumerics as ->/<session>.jsonl
//   ~/.claude/projects/<cwd…>/<session>/subagents/agent-<id>.jsonl (+ .meta.json)
//
// one JSON object per line. An assistant line carries `message.id`, `model`,
// `usage` (the same message is written once per content block: keep the last
// per id) and tool_use blocks; the matching user line carries the tool_result
// (`is_error`). Per agent (the main one, each subagent) this reads tokens, a
// notional subscription cost at API list prices, tool calls (name, short args,
// ok/err, time) and a state; `tick` stores the summary on the run row (`track`
// JSON, replaced whole), enforces the cost and wall-clock caps, and on the end
// of a run copies the raw logs to <data>/build-runs/run-<id>/ (with messages.json and summary.json) for later analysis.
//
// Pure parts: parseAgent, priceOf, costOf, summarize. The rest reads files.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { config } = require('../config.ts');
const { logger } = require('../log.ts');

const log = logger('build');
const repo = () => require('../repo').buildRuns;
const MAX_CALLS = 300;

/** USD per million tokens at API list prices (input, output); cache write is 1.25x (5 min) or 2x (1 h) input, cache read 0.1x. */
const PRICES: Array<{ match: RegExp; in: number; out: number }> = [
  { match: /fable/i, in: 10, out: 50 },
  { match: /haiku/i, in: 1, out: 5 },
  { match: /opus/i, in: 5, out: 25 },
  { match: /sonnet/i, in: 3, out: 15 },
];

/** Pure: the price row for a model id, falling back to the run's alias, then sonnet. */
function priceOf(model: string | null | undefined, fallback?: string | null): { in: number; out: number } {
  for (const name of [model, fallback]) {
    const p = PRICES.find((x) => name && x.match.test(name));
    if (p) return p;
  }
  return PRICES[3] as { in: number; out: number };
}

type Usage = { in: number; out: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };

/** Pure: notional dollars for one message's usage. */
function costOf(u: Usage, model: string | null | undefined, fallback?: string | null): number {
  const p = priceOf(model, fallback);
  return (u.in * p.in + u.out * p.out + u.cacheRead * p.in * 0.1 + u.cacheWrite5m * p.in * 1.25 + u.cacheWrite1h * p.in * 2) / 1e6;
}

const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Context window in tokens per model id, first match wins. Claude Code's long-context variants carry
 * `[1m]` (or `-1m`) in the model id. The Claude 5 family (Fable, Mythos, Opus, Sonnet, Haiku 5 / 5.x) has a 1M
 * window per the Anthropic models table (checked 2026-11-18); older ids (Haiku 4.5 and before, 4.x Opus/Sonnet
 * without the suffix) are taken as 200k. `windowOf` also raises a window the transcript has already exceeded,
 * so a wrong row cannot show over 100%.
 */
const WINDOWS: Array<{ match: RegExp; tokens: number }> = [
  { match: /\[1m\]|-1m\b/i, tokens: 1_000_000 },
  { match: /(fable|mythos|opus|sonnet|haiku)-5(-\d+)?(\b|$)/i, tokens: 1_000_000 },
];
const DEFAULT_WINDOW = 200_000;

/** Pure: the context window for a model id; `used` (tokens already in context) lifts it past one it exceeds. */
function windowOf(model: string | null | undefined, used = 0): number {
  const w = WINDOWS.find((x) => model && x.match.test(model))?.tokens ?? DEFAULT_WINDOW;
  if (used <= w) return w;
  return used <= 1_000_000 ? 1_000_000 : Math.ceil(used / 1_000_000) * 1_000_000;
}

/** Pure: a tool call's input as a short string. */
function shortArgs(name: string, input: Json | null | undefined): string {
  const i = input || {};
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? i.subagent_type ?? '';
  const s = String(typeof pick === 'string' ? pick : JSON.stringify(pick)).replace(/\s+/g, ' ').trim();
  return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

/**
 * Pure: one transcript's text as an agent summary:
 * {tokens, cost_usd, model, turns, started_at, last_at, calls: [{id, name, args, at, ok, ms}]}.
 * A line that is not JSON (a half-written last line) is skipped.
 */
function parseAgent(text: string, fallbackModel?: string | null): Json {
  const msgs = new Map<string, { model: string | null; usage: Usage }>();
  const calls: Json[] = [];
  const byId = new Map<string, Json>();
  let started: string | null = null;
  let last: string | null = null;
  let model: string | null = null;
  let turns = 0;
  let context = 0; // tokens in the context at the newest assistant message: its input + cache read + cache write
  const compactions: Json[] = []; // `system` compact_boundary lines: when, auto or manual, tokens before and after
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let o: Json;
    try { o = JSON.parse(line); } catch { continue; }
    const at: string | null = o.timestamp || null;
    if (at) { started = started || at; last = at; }
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const cm = o.compactMetadata || {};
      compactions.push({ at, trigger: String(cm.trigger || 'unknown'), pre: n(cm.preTokens), post: n(cm.postTokens) });
      continue;
    }
    const m = o.message;
    if (!m || typeof m !== 'object') continue;
    if (o.type === 'assistant') {
      if (m.model && m.model !== '<synthetic>') model = m.model;
      if (m.usage && m.id) {
        const u = m.usage;
        const cc = u.cache_creation || {};
        const w5 = n(cc.ephemeral_5m_input_tokens);
        const w1 = n(cc.ephemeral_1h_input_tokens);
        msgs.set(m.id, {
          model: m.model || null,
          usage: { in: n(u.input_tokens), out: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite5m: w5 + w1 ? w5 : n(u.cache_creation_input_tokens), cacheWrite1h: w1 },
        });
        context = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
      }
      if (Array.isArray(m.content)) {
        for (const c of m.content) {
          if (c && c.type === 'tool_use' && c.id && !byId.has(c.id)) {
            const call = { id: c.id, name: String(c.name), args: shortArgs(String(c.name), c.input), at, ok: null as boolean | null, ms: null as number | null };
            byId.set(c.id, call);
            calls.push(call);
          }
        }
      }
    } else if (o.type === 'user' && Array.isArray(m.content)) {
      turns++;
      for (const c of m.content) {
        const call = c && c.type === 'tool_result' ? byId.get(c.tool_use_id) : null;
        if (!call) continue;
        call.ok = !c.is_error;
        if (at && call.at) call.ms = Math.max(0, Date.parse(at) - Date.parse(call.at));
      }
    }
  }
  const total: Usage = { in: 0, out: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  let cost = 0;
  for (const { model: mm, usage } of msgs.values()) {
    total.in += usage.in; total.out += usage.out; total.cacheRead += usage.cacheRead;
    total.cacheWrite5m += usage.cacheWrite5m; total.cacheWrite1h += usage.cacheWrite1h;
    cost += costOf(usage, mm || model, fallbackModel);
  }
  return {
    model, turns, started_at: started, last_at: last, cost_usd: cost, messages: msgs.size, context_tokens: context, compactions,
    tokens: { in: total.in, out: total.out, cache_read: total.cacheRead, cache_write: total.cacheWrite5m + total.cacheWrite1h },
    calls,
  };
}

/**
 * Pure: the run's view from its agents' parses: totals, and per agent
 * {id, kind, type, description, model, state, tokens, cost_usd, started_at,
 * ended_at, calls (the last MAX_CALLS), call_count}.
 */
/** Pure: tool calls counted by tool name. */
function byName(calls: Json[]): Json {
  const o: Json = {};
  for (const c of calls) o[c.name] = (o[c.name] || 0) + 1;
  return o;
}

function summarize(agents: Array<{ id: string; kind: 'main' | 'subagent'; type?: string | null; description?: string | null; finished?: boolean; parent_call?: string | null; parsed: Json }>, { runLive, endedAt }: { runLive: boolean; endedAt?: string | null }): Json {
  const out = agents.map((a) => {
    const p = a.parsed;
    const done = a.kind === 'main' ? !runLive : Boolean(a.finished) || !runLive;
    return {
      id: a.id, kind: a.kind, type: a.type || null, description: a.description || null, parent_call: a.parent_call || null,
      model: p.model, state: done ? 'done' : 'running', turns: p.turns, tokens: p.tokens, cost_usd: p.cost_usd,
      started_at: p.started_at, ended_at: done ? p.last_at || endedAt || null : null,
      call_count: p.calls.length, by_name: byName(p.calls), errors: p.calls.filter((c: Json) => c.ok === false).length, calls: p.calls.slice(-MAX_CALLS),
      // Past MAX_CALLS the timeline still sees every call: per minute (src/build/timeline.ts).
      ...(p.calls.length > MAX_CALLS ? { hist: require('./timeline.ts').perMinute(p.calls) } : {}),
    };
  });
  const sum = (f: (a: Json) => number) => out.reduce((t, a) => t + f(a), 0);
  const main = agents.find((a) => a.kind === 'main');
  const used = n(main?.parsed.context_tokens);
  const win = windowOf(main?.parsed.model, used);
  return {
    agents: out,
    context: { tokens: used, window: win, pct: Math.min(100, Math.round((used / win) * 100)), model: main?.parsed.model || null, compactions: main?.parsed.compactions || [] },
    totals: {
      cost_usd: sum((a) => a.cost_usd), in: sum((a) => a.tokens.in), out: sum((a) => a.tokens.out),
      cache_read: sum((a) => a.tokens.cache_read), cache_write: sum((a) => a.tokens.cache_write), calls: sum((a) => a.call_count),
    },
  };
}

/** The transcript file of a run: the stored path, else a search of every project folder for the session id. */
function findTranscript(run: Row): string | null {
  const stored = run.transcript_path ? String(run.transcript_path) : null;
  if (stored && fs.existsSync(stored)) return stored;
  const root = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${run.claude_session}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch { /* no projects folder yet */ }
  return null;
}

const readText = (f: string): string => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const readJson = (f: string): Json => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };

const cache = new Map<string, { sig: string; parsed: Json }>();

/** A file's parse, redone only when its size or mtime changed. */
function parseFile(file: string, fallback: string | null): Json {
  let sig = '';
  try { const st = fs.statSync(file); sig = `${st.size}:${st.mtimeMs}`; } catch { return parseAgent('', fallback); }
  const hit = cache.get(file);
  if (hit && hit.sig === sig) return hit.parsed;
  const parsed = parseAgent(readText(file), fallback);
  cache.set(file, { sig, parsed });
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return parsed;
}

/** Reads a run's transcripts (the main one and every subagent's) into the summary, or null before there are any. */
function readRun(run: Row): Json | null {
  const main = findTranscript(run);
  if (!main) return null;
  const fallback = String(run.model || '');
  const agents: Parameters<typeof summarize>[0] = [{ id: 'main', kind: 'main', type: 'main', parsed: parseFile(main, fallback) }];
  const subDir = path.join(path.dirname(main), path.basename(main, '.jsonl'), 'subagents');
  let files: string[] = [];
  try { files = fs.readdirSync(subDir).filter((f: string) => f.endsWith('.jsonl')).sort(); } catch { /* none */ }
  for (const f of files) {
    const id = f.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    const meta = readJson(path.join(subDir, `${f.replace(/\.jsonl$/, '')}.meta.json`));
    agents.push({
      id, kind: 'subagent', type: meta.agentType || null, description: meta.description || null, finished: meta.finished === true,
      parent_call: meta.toolUseId || null, parsed: parseFile(path.join(subDir, f), fallback),
    });
  }
  const live = ['starting', 'running', 'waiting', 'idle'].includes(String(run.state));
  return { ...summarize(agents, { runLive: live, endedAt: run.ended_at ? String(run.ended_at) : null }), transcript: main };
}

/** Newest write (ms) among a run's transcript and its subagents', or null before there is one. */
function activityMs(run: Row): number | null {
  const main = findTranscript(run);
  if (!main) return null;
  let t = 0;
  const stat = (f: string) => { try { t = Math.max(t, fs.statSync(f).mtimeMs); } catch { /* gone */ } };
  stat(main);
  const subDir = path.join(path.dirname(main), path.basename(main, '.jsonl'), 'subagents');
  try { for (const f of fs.readdirSync(subDir)) stat(path.join(subDir, f)); } catch { /* none */ }
  return t || null;
}

/**
 * Keeps an ended run: its raw transcripts (main + subagents), its build_msg rows
 * and a summary.json under <data>/build-runs/run-<id>/. Claude Code prunes its
 * own transcripts (cleanupPeriodDays); this copy is the durable one. Idempotent.
 */
async function archive(run: Row, view: Json | null, full: Json | null = null): Promise<string | null> {
  const dest = path.join(config.dataDir, 'build-runs', `run-${run.id}`);
  try {
    fs.mkdirSync(dest, { recursive: true });
    require('./harness.ts').archive(full, dest); // an opencode run's raw sessions (main + subagents)
    const main = findTranscript(run);
    if (main) {
      fs.copyFileSync(main, path.join(dest, path.basename(main)));
      const sub = path.join(path.dirname(main), path.basename(main, '.jsonl'));
      if (fs.existsSync(sub)) fs.cpSync(sub, path.join(dest, path.basename(sub)), { recursive: true });
    }
    const msgs: Row[] = await repo().msgs(run.id);
    fs.writeFileSync(path.join(dest, 'messages.json'), JSON.stringify(msgs, null, 2));
    const agents = (view?.agents as Json[]) || [];
    const by: Json = {};
    for (const a of agents) for (const [k, v] of Object.entries(a.by_name || {})) by[k] = (by[k] || 0) + Number(v);
    const ended = run.ended_at ? Date.parse(String(run.ended_at)) : Date.now();
    const summary = {
      run: Number(run.id), card: run.commitment_id || null, task: run.task, model: run.model, harness: require('./harness.ts').harnessOf(run), profile: run.profile || null, effort: run.effort || null, permission_mode: run.permission_mode || null, origin: require('./origin.ts').label(run.origin), routine: require('./origin.ts').parse(run.origin)?.routine ?? null, repo: run.repo_path || null, branch: run.branch || null, base_sha: run.base_sha || null,
      state: run.state, result: run.result || null, error: run.error || null, started_at: run.started_at, ended_at: run.ended_at || null,
      elapsed_s: Math.max(0, Math.round((ended - Date.parse(String(run.started_at))) / 1000)),
      tokens: { in: Number(run.tokens_in || 0), out: Number(run.tokens_out || 0), cache_read: Number(run.tokens_cache_read || 0), cache_write: Number(run.tokens_cache_write || 0) },
      cost_usd: Number(view?.totals?.cost_usd ?? run.cost_usd ?? 0), agents: agents.length,
      tool_calls: by, tool_calls_total: Object.values(by).reduce((t: number, v) => t + Number(v), 0),
      errors: agents.reduce((t, a) => t + Number(a.errors || 0), 0), messages: msgs.length, archived_at: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dest, 'summary.json'), JSON.stringify(summary, null, 2));
    await require('./coreFour.ts').snapshot(run, view, dest);
    return dest;
  } catch (err) {
    log.warn('could not archive the run', { run: run.id, message: (err as Error).message });
    return null;
  }
}

/** Every archived run's summary.json (ended since an ISO date, if given), by run id. */
function exportSummaries(since: string | null = null): Json[] {
  const root = path.join(config.dataDir, 'build-runs');
  const out: Json[] = [];
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    const s = readJson(path.join(root, d, 'summary.json'));
    if (!s.run) continue;
    if (since && String(s.ended_at || s.started_at) < since) continue;
    out.push(s);
  }
  return out.sort((a, b) => a.run - b.run);
}

/** Pure: why a live run must stop now (cost or wall-clock cap), or null. */
function overCap(run: Row, totals: Json | null, now = Date.now()): string | null {
  const cost = n(totals?.cost_usd);
  const cap = n(run.cost_cap_usd);
  if (cap > 0 && cost >= cap) return `cost cap reached: $${cost.toFixed(2)} of $${cap.toFixed(2)}`;
  // Time spent waiting on a human (decision queue) is not the agent's: finished asks plus the one in progress.
  const since = Date.parse(String(run.waiting_since));
  const waited = n(run.waiting_ms) + ((run.state === 'waiting' || run.state === 'blocked') && Number.isFinite(since) ? Math.max(0, now - since) : 0);
  const minutes = (now - Date.parse(String(run.started_at)) - waited) / 60_000;
  const wall = n(run.wall_cap_min);
  if (wall > 0 && minutes >= wall) return `time cap reached: ${Math.round(minutes)} of ${wall} min`;
  return null;
}

/**
 * One pass over the recent runs: live ones get their numbers refreshed and
 * their caps enforced; one that just ended gets a last read and its logs kept.
 */
async function tick(now = Date.now()): Promise<{ updated: number; stopped: number }> {
  const B = require('./index.ts');
  const runs: Row[] = await repo().list({ limit: 25 });
  let updated = 0;
  let stopped = 0;
  for (const run of runs) {
    // Working (caps apply) vs not ended (the Loop's verifying and blocked: numbers refreshed, no caps, not archived yet).
    const working = B.LIVE.includes(String(run.state));
    const live = B.OPEN.includes(String(run.state));
    if (!live && !run.claude_session && !run.ended_at) continue;
    if (!live && fs.existsSync(path.join(config.dataDir, 'build-runs', `run-${run.id}`, 'summary.json'))) continue;
    // An opencode run (src/build/harness.ts) is read from opencode's own store; its session id is found by folder once.
    const H = require('./harness.ts');
    const oc = H.harnessOf(run) === 'opencode';
    const full: Json | null = oc ? await H.readRun(run).catch((err: Error) => { log.warn('could not read the opencode run', { run: run.id, message: err.message }); return null; }) : readRun(run);
    if (oc && full?.found) { await repo().update(run.id, { claude_session: full.found }); run.claude_session = full.found; }
    let view: Json | null = full ? (({ exports: _e, found: _f, ...rest }) => rest)(full) : null;
    // opencode's own cost undercounts OpenRouter; termhub's proxy keeps what the provider reported (harness.withReportedCost).
    if (oc && view) view = H.withReportedCost(view, await require('./coreFour.ts').view(run).catch(() => null));
    if (!view) {
      if (!live) { await archive(run, null); continue; }
      if (working) {
        const why = overCap(run, null, now);
        if (why) { await B.stop(run.id, why); stopped++; }
      }
      continue;
    }
    const t = view.totals;
    const track = { ...view, final: !live };
    await repo().update(run.id, {
      cost_usd: t.cost_usd, tokens_in: t.in, tokens_out: t.out, tokens_cache_read: t.cache_read, tokens_cache_write: t.cache_write, track: JSON.stringify(track),
    });
    updated++;
    // Tool summaries (src/build/summaries.ts): never awaited while the run is live, so a slow or failing model
    // cannot hold up this pass; the one flush after the run ended is awaited so messages.json keeps it.
    const sm = require('./summaries.ts');
    if (live) void sm.maybe(run, view, { final: false });
    else await sm.maybe(run, view, { final: true });
    if (!live) { await archive(run, view, full); continue; }
    if (!working) continue;
    const why = overCap(run, t, now);
    if (why) {
      log.warn('stopping a run over its cap', { run: run.id, why });
      await B.stop(run.id, why);
      stopped++;
    }
  }
  return { updated, stopped };
}

module.exports = { parseAgent, priceOf, costOf, summarize, shortArgs, findTranscript, readRun, archive, activityMs, exportSummaries, overCap, tick, PRICES, windowOf, WINDOWS };
