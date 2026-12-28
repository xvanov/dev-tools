'use strict';

// The Build board's API (PLAN.md D30; the page is factory.html at /factory,
// build.board.client.js at /build-board.js): one card per Build agent run, with
// its agents' timeline, tool calls, cost, messages and result.
//
//   GET  /api/build?page=1&limit=10     {runs, total, live, needs_you, today_notional_usd, today_real_usd, now}; a run carries `summaries`
//                                       (its newest tool-call sentences), `context` ({tokens, window, pct}) and, for
//                                       a second opinion's run, `second_opinion` ({group, side, runs, fused}), and `loop`
//                                       (src/build/loop.ts loopView: the Loop's state, attempts, each attempt's checks)
//                                       `timeline` (src/build/timeline.ts: the Loop lane and one lane per agent, marks
//                                       bucketed), `evals` (src/build/evals.ts forRun: the gate, second opinion, replays),
//                                       `tree` (src/build/tree.ts view: parent, depth, children, the tree's budget; null outside a tree)
//   GET  /api/build/eval                {eval_id, evals, trials, profiles, recent}: the profile eval's per-profile table
//   GET  /api/build/evals?days=30       src/build/evals.ts recent: per recipe (profile), first-try pass rate, retries,
//                                       handed back: the Loop's feedback signal over time
//   GET  /api/build/<id>/memory         src/build/memorySkills.ts view: memory files and skills that reached the agent,
//                                       and what Jarvis put in its prompt (task, Plan card, handover)
//   GET  /api/build/status            {running, needs_you, spend_notional_usd, spend_real_usd, pa_spend_usd, at}: the nav's live status, cached 5 s
//                                       (Claude runs' notional dollars and opencode runs' real ones are never added together)
//   POST /api/build/runs                {task, model?, repo?, costCapUsd?, wallCapMin?}: a run with no card
//   POST /api/build/<id>/stop           kill its session
//   POST /api/build/<id>/reply          {text} or {answers: {<question id>: answer}, text?, ask?}: answer its open
//                                       question, or all of a questionnaire's at once (needs_you kind `decisions`)
//   POST /api/build/<id>/send           {text}: type into its session
//   GET  /api/build/sessions            {sessions, cards, errors, now}: Run sessions (agent sessions opened in termhub by
//                                       hand), observed only, each with its Plan match (src/build/runSessions.ts)
//   POST /api/build/sessions/match      {machine?, session, card? | unplanned? | auto?}: the owner's correction of a match
//
// POSTs carry X-PA like every dashboard action. What an agent wrote (task,
// notes, tool arguments) is data: the page sets it with textContent only.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Req = import('http').IncomingMessage;
type Res = import('http').ServerResponse;
type Ctx = import('./types.ts').Ctx;
type Row = import('../repo/types.ts').Row;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const fs = require('fs');
const path = require('path');

const D = require('../build/decisions.ts');
const CLIENT = path.join(__dirname, 'build.board.client.js');
const HARNESS_CLIENT = path.join(__dirname, 'build.harness.client.js');
const CALLS_SHOWN = 40;

/**
 * Pure: a run row, its messages and its parsed track as the card's view. `lines` is how many tool summaries to
 * show (the Agents page's setting); they come out of the messages, which keep only the agent/Jarvis conversation.
 */
function view(r: Row, msgs: Row[], url: string | null, lines = 3, pair: Json | null = null, loop: Json | null = null, extra: { chain?: Row[]; chainMsgs?: Row[]; trials?: Row[]; profileEval?: Json | null; now?: number; tree?: Json | null } = {}): Json {
  let track: Json | null = null;
  try { track = r.track ? JSON.parse(String(r.track)) : null; } catch { track = null; }
  // The timeline and the evals (docs/native/HARNESS.md): before the calls are cut to CALLS_SHOWN.
  const timeline = require('../build/timeline.ts').build({ run: r, agents: (track?.agents as Json[]) || [], compactions: track?.context?.compactions || [], chain: extra.chain || [r], msgs: extra.chainMsgs || msgs, now: extra.now ?? Date.now() });
  const evals = require('../build/evals.ts').forRun({ loop, pair, trials: extra.trials || [], profileEval: extra.profileEval || null, profile: r.profile || null });
  const agents = ((track?.agents as Json[]) || []).map((a) => ({ ...a, calls: (a.calls || []).slice(-CALLS_SHOWN) }));
  const split = require('../build/summaries.ts').split(msgs, lines);
  msgs = split.messages;
  return {
    summaries: split.summaries.map((s: Json) => ({ at: s.at, text: s.text })),
    context: track?.context || null,
    // "scheduled: <routine name>" for a run a routine started (src/build/origin.ts); null for one somebody started.
    origin: require('../build/origin.ts').label(r.origin),
    // One of a second opinion's two runs (BUILD-ENRICHMENT G): its group, side, both runs and, once fused, the fused report.
    // The Loop (D38): what closes the run, each attempt and its checks (claims, tests, CI with a link), the total cost.
    loop,
    timeline, evals, profile: r.profile || null,
    // A run tree (D42): the run that started this one, its depth, the runs it started, the tree's shared budget.
    tree: extra.tree || null,
    second_opinion: pair ? { group: pair.group, side: require('../build/origin.ts').parseSecondOpinion(r.origin)?.side || null, runs: pair.runs, fused: pair.fused } : null,
    // Claude Code or opencode (src/build/harness.ts): an opencode run's cost is what the provider charged, a Claude run's notional.
    harness: require('../build/harness.ts').harnessOf(r),
    id: Number(r.id), card: r.commitment_id ? Number(r.commitment_id) : null, task: r.task, model: r.model, state: r.state,
    repo: r.repo_path || null, branch: r.branch || null, result: r.result || null, error: r.error || null,
    cost_usd: Number(r.cost_usd || 0), cost_cap_usd: Number(r.cost_cap_usd || 0), wall_cap_min: Number(r.wall_cap_min || 0),
    tokens: { in: Number(r.tokens_in || 0), out: Number(r.tokens_out || 0), cache_read: Number(r.tokens_cache_read || 0), cache_write: Number(r.tokens_cache_write || 0) },
    started_at: r.started_at, ended_at: r.ended_at || null, url, agents, calls_total: Number(track?.totals?.calls || 0),
    // Time parked on a human, which the wall-clock cap does not count (src/build/track.ts overCap).
    waited_ms: Number(r.waiting_ms || 0) + (r.state === 'waiting' && r.waiting_since && Number.isFinite(Date.parse(String(r.waiting_since))) ? Math.max(0, Date.now() - Date.parse(String(r.waiting_since))) : 0),
    messages: msgs.map((m) => {
      const questions = m.kind === 'ask' ? D.decode(m.body) : null; // a `blocked` row is plain text, answered like an ask
      return { id: Number(m.id), run: Number(m.run_id), from: m.dir, kind: m.kind, text: questions ? D.summary(questions) : m.body, questions, answer: m.answer || null, answered: Boolean(m.answered_at), at: m.created_at };
    }),
  };
}

/** The board's data: one page of runs, what needs you, today's spend (notional for Claude runs, real for opencode ones). */
async function data(url: URL): Promise<Json> {
  const repo = require('../repo').buildRuns;
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const [rows, total, live]: [Row[], number, number] = await Promise.all([repo.list({ limit, offset: (page - 1) * limit }), repo.count(), repo.count({ open: true })]);
  const msgs: Row[] = await repo.msgsFor(rows.map((r) => r.id));
  const by = new Map<string, Row[]>();
  for (const m of msgs) by.set(String(m.run_id), [...(by.get(String(m.run_id)) || []), m]);
  const base = require('../dispatch/termhub.ts');
  const hub = await base.sessionUrl('x').then((u: string) => u.replace(/#session=x$/, '')).catch(() => null);
  await require('../models.ts').refresh();
  const lines = require('../build/summaries.ts').settings().lines;
  // A second opinion's two runs may sit on different pages: each pair is read whole.
  const O = require('../build/origin.ts');
  const SO = require('../build/secondOpinion.ts');
  const pairs = new Map<string, Json>();
  for (const g of new Set(rows.map((r) => O.parseSecondOpinion(r.origin)?.group).filter(Boolean) as string[])) {
    const both: Row[] = await repo.byOrigin(O.likeSecondOpinion(g));
    pairs.set(g, SO.groupInfo(g, both, await repo.msgsFor(both.map((x) => x.id))));
  }
  // Each run's Loop (D38): the chain of attempts it belongs to, read once per Loop.
  const Lp = require('../build/loop.ts');
  const chains = new Map<string, Json>();
  const chainRows = new Map<string, Row[]>();
  for (const k of new Set(rows.map((r) => String(r.loop_id || r.id)))) {
    const chain: Row[] = await repo.loopChain(k);
    chainRows.set(k, chain);
    chains.set(k, Lp.loopView(chain));
  }
  // The timeline's Loop lane needs every attempt's messages (blocked, done), also of attempts on other pages.
  const onPage = new Set(rows.map((r) => String(r.id)));
  const others = [...chainRows.values()].flat().map((r) => r.id).filter((id) => !onPage.has(String(id)));
  const chainMsgs: Row[] = msgs.concat(others.length ? await repo.msgsFor(others) : []);
  // Evals: this page's runs replayed by `pa eval build`, and each profile's replay pass rate.
  const trials: Row[] = await require('../repo').buildEvals.list({ limit: 2000 }).catch(() => []);
  const replayed = new Map<string, Row[]>();
  for (const t of trials) if (onPage.has(String(t.run_id))) replayed.set(String(t.run_id), [...(replayed.get(String(t.run_id)) || []), t]);
  const profileEval = new Map<string, Json>(require('../eval/buildEval.ts').summarize(trials).map((p: Json) => [String(p.profile), p]));
  const T = require('../build/tree.ts');
  const trees = new Map<string, Json | null>();
  for (const r of rows) trees.set(String(r.id), await T.view(r).catch(() => null));
  const now = Date.now();
  const runs = rows.map((r) => {
    const k = String(r.loop_id || r.id);
    const chain = chainRows.get(k) || [r];
    const ids = new Set(chain.map((x) => String(x.id)));
    return view(r, by.get(String(r.id)) || [], r.session_id && hub ? `${hub}#session=${encodeURIComponent(String(r.session_id))}` : null, lines, pairs.get(O.parseSecondOpinion(r.origin)?.group || '') || null, chains.get(k) || null,
      { chain, chainMsgs: chainMsgs.filter((m) => ids.has(String(m.run_id))), trials: replayed.get(String(r.id)) || [], profileEval: r.profile ? profileEval.get(String(r.profile)) || null : null, now, tree: trees.get(String(r.id)) || null });
  });
  const since = Date.now() - 24 * 3600_000;
  const recent: Row[] = await repo.list({ limit: 100 });
  const today = require('../build/harness.ts').splitCost(recent.filter((r) => Date.parse(String(r.started_at)) >= since));
  return { runs, total, live, page, limit, needs_you: await require('../build/messages.ts').needsYou(), today_notional_usd: today.notional_usd, today_real_usd: today.real_usd, now: new Date().toISOString() };
}

const STATUS_TTL_MS = 5000;
let statusCache: { at: number; value: Json } | null = null;

/**
 * What the global nav shows on every page: Build runs running (starting or working), ones that need you (an
 * open question, or idle), and today's Build spend (runs started since local midnight: notional for Claude runs, real
 * for opencode ones); `pa_spend_usd`
 * is Jarvis's own model calls today (llm_spend) for the tooltip. Cached a few seconds: every open page asks.
 */
async function status(now = Date.now()): Promise<Json> {
  if (statusCache && now - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  const repo = require('../repo').buildRuns;
  const live: Row[] = await repo.list({ live: true, limit: 50 });
  const needs: Row[] = await require('../build/messages.ts').needsYou();
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const recent: Row[] = await repo.list({ limit: 100 });
  const spend = require('../build/harness.ts').splitCost(recent.filter((r) => Date.parse(String(r.started_at)) >= midnight.getTime()));
  const pa = await require('../budget.ts').spentToday().catch(() => 0);
  const value = {
    running: live.filter((r) => r.state === 'starting' || r.state === 'running').length,
    needs_you: needs.length,
    spend_notional_usd: Math.round(spend.notional_usd * 100) / 100,
    spend_real_usd: Math.round(spend.real_usd * 100) / 100,
    pa_spend_usd: Math.round(Number(pa || 0) * 100) / 100,
    at: new Date(now).toISOString(),
  };
  statusCache = { at: now, value };
  return value;
}

async function route(req: Req, res: Res, url: URL, { send, readJson }: { send: Ctx['send']; readJson: Ctx['readJson'] }): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/build/status') {
    send(res, 200, await status());
    return true;
  }
  // The profile eval's table (BUILD-ENRICHMENT F): read-only. Launching an eval is the CLI's `pa eval build --yes`.
  if (req.method === 'GET' && url.pathname === '/api/build/eval') {
    send(res, 200, await require('../eval/buildEval.ts').reportData({ evalId: url.searchParams.get('eval') || null }));
    return true;
  }
  // Evals (src/build/evals.ts): per recipe, how often the Loop's gate passed first time, retries, hand-backs.
  if (req.method === 'GET' && url.pathname === '/api/build/evals') {
    const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
    send(res, 200, await require('../build/evals.ts').recent({ days }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/build-harness.js') {
    send(res, 200, fs.readFileSync(HARNESS_CLIENT, 'utf8'), 'text/javascript; charset=utf-8');
    return true;
  }
  // The Plan page's "Build agents need you" card (buildasks.client.js): just the open asks, no run list.
  if (req.method === 'GET' && url.pathname === '/api/build/needs') {
    send(res, 200, { needs_you: await require('../build/messages.ts').needsYou() });
    return true;
  }
  // Run sessions (src/build/runSessions.ts): read-only, termhub's lists plus the stored verdicts.
  if (req.method === 'GET' && url.pathname === '/api/build/sessions') {
    send(res, 200, await require('../build/runSessions.ts').list());
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/build-board.js') {
    send(res, 200, fs.readFileSync(CLIENT, 'utf8'), 'text/javascript; charset=utf-8');
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/build') {
    send(res, 200, await data(url));
    return true;
  }
  // A run's core four as observed (src/build/coreFour.ts, D34): read-only, from the run's termhub.
  // `?variant=<hash>` is one captured prompt + tool list in full. Above the POST guard: it is a read.
  const cf = req.method === 'GET' ? /^\/api\/build\/(\d+)\/core-four$/.exec(url.pathname) : null;
  if (cf) {
    const run = await require('../repo').buildRuns.byId(Number(cf[1]));
    if (!run) { send(res, 404, { error: 'no such run' }); return true; }
    const v = await require('../build/coreFour.ts').view(run, url.searchParams.get('variant'));
    send(res, v ? 200 : 404, v || { error: 'termhub has no core-four data for this run' });
    return true;
  }
  // Memory & skills of a run (src/build/memorySkills.ts): read-only, from termhub's view, the archive and the prompt file.
  const mem = req.method === 'GET' ? /^\/api\/build\/(\d+)\/memory$/.exec(url.pathname) : null;
  if (mem) {
    const run = await require('../repo').buildRuns.byId(Number(mem[1]));
    if (!run) { send(res, 404, { error: 'no such run' }); return true; }
    send(res, 200, await require('../build/memorySkills.ts').view(run));
    return true;
  }
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/build/')) return false;
  if (req.headers['x-pa'] !== '1') {
    send(res, 403, { error: 'missing X-PA header' });
    return true;
  }
  const body: Json = await readJson(req);
  const B = require('../build/index.ts');
  const M = require('../build/messages.ts');
  try {
    if (url.pathname === '/api/build/runs') {
      if (!String(body.task || '').trim()) return send(res, 400, { error: 'say what the agent should do' }), true;
      if (!require('../config.ts').config.build.engine) {
        send(res, 200, await require('../dispatch').start({ task: String(body.task).trim(), model: body.model || null, repoPath: body.repo ? String(body.repo).trim() : null }));
        return true;
      }
      const run = await B.start({ task: String(body.task).trim(), model: body.model || null, repoPath: body.repo ? String(body.repo).trim() : null, costCapUsd: body.costCapUsd || null, wallCapMin: body.wallCapMin || null, idleAfterS: body.idleAfterS || null });
      send(res, 200, { id: run.id, model: run.model, state: run.state, url: run.url, branch: run.branch, timings: run.timings });
      return true;
    }
    if (url.pathname === '/api/build/sessions/match') {
      const r = await require('../build/runSessions.ts').setMatch({ machine: body.machine || null, session: String(body.session || ''), card: body.card ?? null, unplanned: body.unplanned === true, auto: body.auto === true });
      send(res, 200, r);
      return true;
    }
    const m = /^\/api\/build\/(\d+)\/(stop|reply|send)$/.exec(url.pathname);
    if (!m) return false;
    const id = Number(m[1]);
    if (m[2] === 'stop') {
      const r = await B.stop(id);
      send(res, 200, { id: r.id, state: r.state });
    } else if (m[2] === 'reply') {
      await M.reply(id, body.text, body.ask ?? null, body.answers || null);
      send(res, 200, { id, answered: true });
    } else {
      await M.send(id, body.text);
      send(res, 200, { id, sent: true });
    }
    return true;
  } catch (e) {
    const err = e as Error & { status?: number };
    send(res, err.status || 400, { error: err.message });
    return true;
  }
}

module.exports = { route, data, view, status, resetStatus: () => { statusCache = null; } };
