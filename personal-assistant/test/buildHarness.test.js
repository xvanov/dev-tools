'use strict';

// The harness parts on the Build board (docs/native/HARNESS.md): the timeline (src/build/timeline.ts), Evals
// (src/build/evals.ts), Memory & skills (src/build/memorySkills.ts), the browser file's pure half
// (build.harness.client.js), and the routes on a throwaway SQLite store.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-harness-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_build_harness.sqlite');
process.env.PA_SQLITE_KEY = 'build-harness-test-key';
process.env.PA_WORKTREES_ROOT = path.join(dir, 'wt');
process.env.PA_DATA_DIR = dir;
fs.mkdirSync(process.env.PA_WORKTREES_ROOT, { recursive: true });

const T = require('../src/build/timeline.ts');
const E = require('../src/build/evals.ts');
const MS = require('../src/build/memorySkills.ts');
const L = require('../src/build/loop.ts');
const HC = require('../src/dashboard/build.harness.client.js');

const at = (min) => new Date(Date.parse('2026-12-02T10:00:00Z') + min * 60_000).toISOString();
const code = { kind: 'code', result: 'fixed', pr: 'https://github.com/o/r/pull/3', files: ['a.ts'], tested: 'npm test', branch: null, commit: null, report: null, citations: [], no_gate_reason: null };
const gate = (verdict, o = {}) => {
  const g = L.planGate({ report: code, gate: 'code', hasRepo: true, tests: [{ dir: '.', command: 'npm test' }], now: o.started || at(20) });
  g.claims = [{ check: 'pushed', ok: true, detail: 'ok' }];
  Object.assign(g.tests, { state: verdict === 'pass' ? 'pass' : 'fail', finished_at: o.tests || at(22), failed_command: verdict === 'pass' ? null : 'npm test' });
  Object.assign(g.ci, { state: verdict === 'pass' ? 'pass' : 'pending', last_poll_at: o.ci || at(25), url: 'https://ci/1' });
  return JSON.stringify({ ...g, verdict, decided_at: o.decided || at(25), reasons: verdict === 'pass' ? [] : ['local tests failed (npm test)'] });
};

// ---- the timeline ----
{
  const first = { id: 7, attempt: 1, state: 'failed', model: 'sonnet', profile: 'feature', started_at: at(0), ended_at: at(25), gate_result: gate('fail'), error: 'checks failed' };
  const second = { id: 9, attempt: 2, loop_id: 7, state: 'done', model: 'sonnet', profile: 'feature', started_at: at(26), ended_at: at(60), gate_result: gate('pass', { started: at(50), tests: at(52), ci: at(58), decided: at(58) }) };
  const calls = Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, name: i % 2 ? 'Bash' : 'Read', args: 'x', at: new Date(Date.parse(at(27)) + i * 4000).toISOString(), ok: i === 10 ? false : true, ms: 300 }));
  const agents = [{ id: 'main', kind: 'main', state: 'done', started_at: at(26), ended_at: at(50), call_count: 500, errors: 1, calls }, { id: 'a1', kind: 'subagent', type: 'Explore', description: 'look', state: 'done', started_at: at(30), ended_at: at(35), calls: [] }];
  const msgs = [
    { run_id: 7, kind: 'done', body: 'fixed it', created_at: at(20) },
    { run_id: 9, kind: 'blocked', body: 'which key?', answer: 'staging', created_at: at(40), answered_at: at(45) },
    { run_id: 9, kind: 'ask', body: 'sqlite?', created_at: at(30) },
  ];
  const v = T.build({ run: second, agents, compactions: [{ at: at(33), trigger: 'auto', pre: 150000, post: 20000 }], chain: [second, first], msgs, now: Date.parse(at(70)), buckets: 60 });
  assert.strictEqual(v.t0, at(0), 'the axis starts at the first attempt');
  assert.strictEqual(v.t1, at(60));
  assert.strictEqual(v.attempts, 2);
  assert.deepStrictEqual(v.lanes.map((l) => l.id), ['loop', 'main', 'a1']);
  const loop = v.lanes[0];
  assert.strictEqual(loop.label, 'loop · 2 attempts');
  const cls = loop.segs.map((s) => s.cls);
  assert.deepStrictEqual(cls, ['work', 'verify', 'work cur', 'verify', 'block'], 'attempts in sequence: working, verifying; the block inside attempt 2');
  assert.ok(loop.segs[2].l > loop.segs[1].l, 'attempt 2 comes after attempt 1');
  const tips = loop.marks.map((m) => m.tip).join(' | ');
  assert.match(tips, /attempt 2 \(#9\) starts: a fresh agent retries: local tests failed/);
  assert.match(tips, /checks failed/);
  assert.match(tips, /blocked, needs you: which key\?/);
  assert.match(tips, /you answered: staging/);
  assert.match(tips, /CI: pass/);
  assert.ok(!/tool call/.test(tips), 'Loop events bucketed together are listed, never counted as tool calls');
  const tight = T.build({ run: first, chain: [first], msgs, now: Date.parse(at(70)), buckets: 2 });
  assert.ok(!/tool call/.test(tight.lanes[0].marks.map((m) => m.tip).join(' ')));
  const main = v.lanes[1];
  assert.ok(main.marks.length <= 60, 'marks are bucketed');
  const total = main.marks.reduce((t, m) => t + m.n, 0);
  assert.strictEqual(total, 500 + 2, 'every call counted (+ the compaction and the ask)');
  assert.ok(main.marks.some((m) => m.cls === 'bad'), 'a bucket with a failed call is red');
  assert.ok(main.marks.some((m) => /context compacted \(auto\): 150k → 20k/.test(m.tip)));
  assert.ok(main.marks.some((m) => /asked you: sqlite\?/.test(m.tip)));
  assert.match(main.marks.find((m) => m.n > 1).tip, /tool calls .*Bash×\d+, Read×\d+|Read×\d+, Bash×\d+/);
  assert.strictEqual(v.lanes[2].label, 'Explore: look');

  // Per-minute history covers calls older than the detailed list.
  const hist = T.perMinute(calls);
  assert.strictEqual(hist.reduce((t, h) => t + h[1], 0), 500);
  assert.strictEqual(hist.reduce((t, h) => t + h[2], 0), 1);
  const v2 = T.build({ run: second, agents: [{ ...agents[0], calls: calls.slice(-100), hist }], chain: [second], now: Date.parse(at(70)) });
  assert.strictEqual(v2.lanes[1].marks.reduce((t, m) => t + m.n, 0), 500, 'detailed + per-minute = all calls, none twice');

  // A live run with no Loop: the axis ends now and the lane pulses.
  const live = T.build({ run: { id: 3, state: 'running', started_at: at(0) }, agents: [{ id: 'main', kind: 'main', state: 'running', started_at: at(0), calls: [] }], now: Date.parse(at(5)) });
  assert.strictEqual(live.t1, at(5));
  assert.ok(live.lanes[1].live);
  assert.strictEqual(T.build({ run: { id: 1, state: 'running', started_at: null }, now: NaN }), null);
}

// ---- evals: one run ----
{
  const chain = [
    { id: 7, attempt: 1, state: 'failed', gate_result: gate('fail'), done_report: JSON.stringify(code), loop_gate: 'code', loop_retries: 2, cost_usd: 1 },
    { id: 9, attempt: 2, loop_id: 7, state: 'done', gate_result: gate('pass'), done_report: JSON.stringify(code), cost_usd: 0.5 },
  ];
  const loop = L.loopView(chain);
  const e = E.forRun({ loop, pair: { group: 'g1', runs: [{ id: 1, side: 'a', profile: 'research' }, { id: 2, side: 'b', profile: 'research-opus' }], fused: { partial: false, model: 'opus' } }, trials: [{ eval_id: 'e1', profile: 'quick', passed: 0, status: 'ok', tests: 'fail', cost_usd: 0.2 }], profileEval: { profile: 'feature', scored: 4, passed: 3, pass_rate: 0.75 }, profile: 'feature' });
  assert.strictEqual(e.verdict, 'pass');
  const by = Object.fromEntries(e.signals.map((s) => [s.label, s]));
  assert.match(by['Loop gate'].detail, /passed after 2 attempts .* 1 retry used/);
  assert.strictEqual(by.CI.url, 'https://ci/1');
  assert.strictEqual(by['Local tests'].state, 'pass');
  assert.strictEqual(by['Second opinion'].url, '#group-g1');
  assert.strictEqual(by['Replay on quick'].state, 'fail');
  assert.match(by['Profile feature in replays'].detail, /3\/4 replays passed \(75%\)/);
  assert.deepStrictEqual(E.forRun({}), { verdict: null, signals: [] });
}

// ---- evals: the summary per recipe ----
{
  const now = Date.parse(at(60 * 24));
  const row = (id, o) => ({ id, attempt: 1, profile: 'feature', state: 'done', started_at: at(0), cost_usd: 1, ...o });
  const runs = [
    row(1, { gate_result: gate('pass') }), // first try
    row(2, { state: 'failed', gate_result: gate('fail') }), row(3, { attempt: 2, loop_id: 2, gate_result: gate('pass') }), // after a retry
    row(4, { state: 'failed', gate_result: gate('fail') }), row(5, { attempt: 2, loop_id: 4, state: 'failed', gate_result: gate('fail') }), // handed back
    row(6, { profile: 'report', gate_result: JSON.stringify({ ...JSON.parse(gate('pass')), mode: 'skipped' }) }),
    row(7, { profile: null, state: 'running', gate_result: null }),
    row(8, { started_at: at(-60 * 24 * 40), gate_result: gate('pass') }), // outside the window
    row(9, { attempt: 2, loop_id: 99, gate_result: gate('pass') }), // its first attempt is not in the rows
  ];
  const s = E.summarize(runs, { now, days: 30, replays: [{ profile: 'feature', passed: 2, scored: 3, pass_rate: 2 / 3 }] });
  const f = s.profiles.find((p) => p.profile === 'feature');
  assert.deepStrictEqual([f.loops, f.gated, f.first_try, f.after_retry, f.handed_back, f.retries], [3, 3, 1, 1, 1, 3]);
  assert.strictEqual(Math.round(f.first_try_rate * 100), 33);
  assert.deepStrictEqual(f.replay, { passed: 2, scored: 3, pass_rate: 2 / 3 });
  const r = s.profiles.find((p) => p.profile === 'report');
  assert.deepStrictEqual([r.loops, r.gated, r.skipped, r.first_try_rate], [1, 0, 1, null], 'a skipped gate is not a first-try pass');
  assert.strictEqual(s.profiles.find((p) => p.profile === '(no profile)').open, 1);
  assert.strictEqual(s.total.loops, 5);

  // The browser's pure half.
  const rows = HC.summaryRows(s);
  assert.strictEqual(rows[rows.length - 1].recipe, 'all recipes');
  assert.strictEqual(rows.find((x) => x.recipe === 'feature').first, '33% (1/3)');
  assert.strictEqual(rows.find((x) => x.recipe === 'feature').hot, 'bad', 'hand-backs are flagged');
  assert.strictEqual(rows.find((x) => x.recipe === 'report').first, '–');
  assert.match(HC.recipeLine('feature', s), /^feature: first try passes 33% \(1\/3\) · 3 retries · 1 handed back · 3 loops, last 30 days$/);
  assert.strictEqual(HC.recipeLine('nope', s), null);
  assert.strictEqual(HC.rateText(0, 0), '–');
}

// ---- memory: Jarvis's part of the prompt ----
{
  const prompt = '# Jarvis task #4\n\nYou are a Claude Code agent.\n\n## The task\n\nfix the parser\n\n## Context\n\n' + 'card detail '.repeat(20) + '\n\n## Where you work\n\nIn /wt/x on branch b.\n\n## You continue earlier work (attempt 2 of at most 3)\n\n' + 'what failed '.repeat(30) + '\n## How to work\n\n1. do it\n';
  const p = MS.promptParts(prompt);
  assert.deepStrictEqual(p.parts.map((x) => x.kind), ['task', 'card', 'where', 'handover', 'instructions'], 'each section, the rest is instructions');
  assert.strictEqual(p.parts.reduce((t, x) => t + x.chars, 0) >= prompt.length - 60, true);
  assert.deepStrictEqual(MS.promptParts('## The task\n\nx\n\n## Context\n\n\n').parts.map((x) => x.kind), ['task', 'instructions'], 'an empty Context is left out');
  assert.strictEqual(HC.memoryRows({ files: [{ path: '/r/CLAUDE.md', kind: 'project', how: 'loaded', chars: 2000, tokens_est: 500 }] })[0].size, '2,000 chars ≈500 tokens');
}

// ---- the routes ----
const { available } = require('../src/db/sqlite.ts');
(async () => {
  if (!available()) {
    if (process.env.CI) throw new Error('the SQLite driver is not installed in CI');
    return console.log('SKIP build harness API: no SQLite driver');
  }
  const db = require('../src/db');
  const repo = require('../src/repo');
  const termhub = require('../src/dispatch/termhub.ts');
  termhub.sessionUrl = async (id) => `http://hub/#session=${id}`;
  const hub = { api: async () => { const e = new Error('no'); e.status = 404; throw e; } };
  termhub.forMachine = () => hub;
  const server = require('../src/dashboard/server.ts');
  const call = (method, url) => new Promise((resolve, reject) => {
    const { Readable } = require('stream');
    const req = Readable.from([]);
    Object.assign(req, { method, url, headers: { host: '127.0.0.1:7300' } });
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = String(b || ''); resolve(this); } };
    server.handle(req, res).catch(reject);
  });
  try {
    await require('../src/db/migrate.ts').migrate();
    const a = await repo.buildRuns.insert({ task: 'fix', model: 'sonnet', profile: 'feature', costCapUsd: 5, wallCapMin: 120 });
    await repo.buildRuns.update(a.id, { state: 'failed', ended_at: new Date().toISOString(), gate_result: gate('fail'), done_report: JSON.stringify(code), session_id: 's-a' });
    const b = await repo.buildRuns.insert({ task: 'fix', model: 'sonnet', costCapUsd: 5, wallCapMin: 120, profile: 'feature', loopId: a.id, attempt: 2, prevRunId: a.id });
    await repo.buildRuns.update(b.id, { state: 'done', ended_at: new Date().toISOString(), gate_result: gate('pass'), done_report: JSON.stringify(code), session_id: 's-b',
      track: JSON.stringify({ agents: [{ id: 'main', kind: 'main', state: 'done', started_at: new Date().toISOString(), ended_at: new Date().toISOString(), calls: [{ id: 'c', name: 'Bash', args: 'ls', at: new Date().toISOString(), ok: true }] }], totals: { calls: 1 } }) });
    fs.writeFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${b.id}.PROMPT.md`), '## The task\n\nfix\n\n## Context\n\n' + 'x'.repeat(100) + '\n');

    const board = JSON.parse((await call('GET', '/api/build')).body);
    const rb = board.runs.find((r) => r.id === b.id);
    assert.strictEqual(rb.timeline.attempts, 2, 'the board carries the timeline with both attempts');
    assert.deepStrictEqual(rb.timeline.lanes.map((l) => l.id), ['loop', 'main']);
    assert.strictEqual(rb.evals.verdict, 'pass');
    assert.strictEqual(rb.profile, 'feature');

    const ev = await call('GET', '/api/build/evals?days=7');
    assert.strictEqual(ev.status, 200);
    const s = JSON.parse(ev.body);
    assert.deepStrictEqual([s.days, s.total.loops, s.total.after_retry], [7, 1, 1]);

    const mem = await call('GET', `/api/build/${b.id}/memory`);
    assert.strictEqual(mem.status, 200);
    const m = JSON.parse(mem.body);
    assert.strictEqual(m.harness, null, 'termhub had nothing');
    assert.match(m.note, /termhub has no memory view/);
    assert.deepStrictEqual(m.jarvis.parts.map((p) => p.kind), ['task', 'card', 'instructions']);
    // Kept in the run folder: read from there once termhub forgets.
    fs.mkdirSync(path.join(dir, 'build-runs', `run-${b.id}`, 'core-four'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build-runs', `run-${b.id}`, 'core-four', 'memory.json'), JSON.stringify({ files: [{ path: '/r/CLAUDE.md' }], skills: { available: [], invoked: [] } }));
    const m2 = JSON.parse((await call('GET', `/api/build/${b.id}/memory`)).body);
    assert.deepStrictEqual([m2.source, m2.harness.files[0].path], ['archive', '/r/CLAUDE.md']);
    assert.strictEqual((await call('GET', '/api/build/99999/memory')).status, 404);

    const js = await call('GET', '/build-harness.js');
    assert.strictEqual(js.status, 200);
    assert.match(js.headers['Content-Type'], /javascript/);
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'factory.html'), 'utf8');
    assert.ok(html.indexOf('<script src="build-harness.js">') > 0 && html.indexOf('<script src="build-harness.js">') < html.indexOf('<script src="build-board.js">'), 'the harness file loads before the board');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'build.harness.client.js'), 'utf8');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'textContent only');
    console.log('build harness ok');
  } finally {
    await db.close?.();
  }
})().catch((err) => { console.error(err); process.exit(1); });
