'use strict';

// The Loop (src/build/loop.ts, loopRun.ts; PLAN.md D38): the structured done report, the gate's decisions,
// the run state machine, the handover, the Loop's view, and a run's whole life on a throwaway SQLite store
// with a real git repo (a local bare origin) and a stubbed termhub and GitHub: a code task whose tests fail,
// a fresh attempt on the same branch that fixes them, a Loop handed back after its last attempt, a non-code
// report, a legacy done, and a blocked agent answered in its session and after its session died.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-loop-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_build_loop.sqlite');
process.env.PA_SQLITE_KEY = 'build-loop-test-key';
process.env.PA_WORKTREES_ROOT = path.join(dir, 'wt');
process.env.PA_DATA_DIR = dir;
process.env.PA_TOASTS = '0';
process.env.PA_NTFY = 'off';
process.env.PA_CHAT_NUDGE = '0';
process.env.PA_LOOP_CI_SETTLE_S = '0';
process.env.PA_LOOP_CI_POLL_S = '0.001';
delete process.env.JARVIS_RUN_ID;

const L = require('../src/build/loop.ts');

// ---- pure: the done report ------------------------------------------------------------

const code = L.parseReport({ kind: 'PR', result: ' fixed the parser ', pr: 'https://github.com/o/r/pull/3', files: 'a.ts, b.ts', tested: 'npm test' });
assert.deepStrictEqual([code.kind, code.result, code.files, code.no_gate_reason], ['code', 'fixed the parser', ['a.ts', 'b.ts'], null]);
const nc = L.parseReport({ kind: 'report', summary: 'the answer', why: 'research only', citations: ['src/a.ts:12-30'] });
assert.deepStrictEqual([nc.kind, nc.no_gate_reason, nc.citations], ['non-code', 'research only', ['src/a.ts:12-30']]);
assert.throws(() => L.parseReport({ kind: 'non-code', result: 'x' }), /no_gate_reason/, 'non-code says why tests and CI do not apply');
assert.throws(() => L.parseReport({ result: 'x' }), /kind code .* or non-code/);
assert.throws(() => L.parseReport({ kind: 'magic', result: 'x' }), /kind must be code or non-code/);
assert.throws(() => L.parseReport({ kind: 'code' }), /give result/);
assert.throws(() => L.parseReport({ kind: 'code', result: 'x', pr: 'not a url' }), /pull request's URL/);
assert.throws(() => L.parseReport({ kind: 'code', result: 'x', commit: 'zz' }), /commit sha/);
assert.throws(() => L.parseReport('text'), /JSON object/);
assert.deepStrictEqual([L.legacyReport('https://x/pull/1').legacy, L.resultLine(code), L.resultLine(nc)], [true, 'https://github.com/o/r/pull/3', 'the answer']);

// ---- pure: settings, the plan, the decision ---------------------------------------------

assert.deepStrictEqual(L.gateSettings({}), { gate: 'code', retries: 2 });
assert.deepStrictEqual(L.gateSettings({ loop_gate: 'off', loop_retries: 5 }), { gate: 'off', retries: 2 }, 'at most 2 retries');
assert.deepStrictEqual(L.gateSettings({ loop_retries: 1, origin: 'second-opinion:ab12:a' }), { gate: 'code', retries: 0 }, 'a second opinion is never retried');
assert.match(L.closesOn({ loop_gate: 'code', loop_retries: 1 }), /tests \+ CI .* 1 retry$/);

const now = '2026-12-02T00:00:00.000Z';
assert.strictEqual(L.planGate({ report: code, gate: 'code', hasRepo: true, tests: [], now }).mode, 'code');
const skipNc = L.planGate({ report: nc, gate: 'code', hasRepo: true, tests: [], now });
assert.deepStrictEqual([skipNc.mode, skipNc.skipped_reason, skipNc.tests.state, skipNc.ci.state], ['skipped', 'the agent judged it non-code: research only', 'n/a', 'n/a']);
assert.match(L.planGate({ report: code, gate: 'off', hasRepo: true, tests: [], now }).skipped_reason, /recipe/);
assert.match(L.planGate({ report: code, gate: 'code', hasRepo: false, tests: [], now }).skipped_reason, /no repository/);
assert.strictEqual(L.planGate({ report: L.legacyReport('x'), gate: 'code', hasRepo: true, tests: [], now }).mode, 'unverified');

const g = (over) => { const x = L.planGate({ report: code, gate: 'code', hasRepo: true, tests: [{ dir: '.', command: 'npm test' }], now }); x.claims = []; return Object.assign(x, { tests: { ...x.tests, ...(over.tests || {}) }, ci: { ...x.ci, ...(over.ci || {}) } }, over.claims ? { claims: over.claims } : {}); };
assert.strictEqual(L.decide({ ...g({}), claims: null }).verdict, 'pending', 'claims not checked yet');
assert.strictEqual(L.decide(g({})).verdict, 'pending');
assert.strictEqual(L.decide(g({ tests: { state: 'pass' }, ci: { state: 'pending' } })).verdict, 'pending', 'waits for CI');
assert.strictEqual(L.decide(g({ tests: { state: 'pass' }, ci: { state: 'pass' } })).verdict, 'pass', 'both green');
assert.strictEqual(L.decide(g({ tests: { state: 'none' }, ci: { state: 'none' } })).verdict, 'pass', 'no test command and no CI do not block (and are shown)');
assert.deepStrictEqual(L.decide(g({ tests: { state: 'preexisting' }, ci: { state: 'pass' } })).retryable, false, 'red at the start commit too: back to the owner, not a retry');
assert.deepStrictEqual(L.decide(g({ tests: { state: 'fail', failed_command: 'npm test' }, ci: { state: 'pending' } })), { verdict: 'fail', reasons: ['local tests failed (npm test)'], retryable: true }, 'red tests fail at once');
assert.strictEqual(L.decide(g({ tests: { state: 'running' }, ci: { state: 'fail', failed: ['ci / linux'] } })).verdict, 'pending', 'a red CI waits for the local tests (their output is the handover)');
assert.deepStrictEqual(L.decide(g({ tests: { state: 'pass' }, ci: { state: 'fail', failed: ['ci / linux'] } })).reasons, ['CI failed: ci / linux']);
assert.deepStrictEqual(L.decide(g({ tests: { state: 'pass' }, ci: { state: 'error', note: 'CI still running after 45 min' } })).retryable, false, 'a CI that never finished is not the agent\'s to fix');
assert.strictEqual(L.decide(g({ claims: [{ check: 'pushed', ok: false, detail: 'not on origin' }], tests: { state: 'pass' } })).reasons[0], 'pushed: not on origin');
assert.strictEqual(L.decide({ ...skipNc, claims: [] }).verdict, 'pass', 'a skipped gate passes on its claims');
assert.strictEqual(L.decide({ ...skipNc, claims: [{ check: 'citations', ok: false, detail: 'x' }] }).verdict, 'fail');

assert.strictEqual(L.nextAction({ verdict: 'pending', retryable: true, retriesUsed: 0, retries: 2 }), 'wait');
assert.strictEqual(L.nextAction({ verdict: 'pass', retryable: true, retriesUsed: 2, retries: 2 }), 'pass');
assert.strictEqual(L.nextAction({ verdict: 'fail', retryable: true, retriesUsed: 1, retries: 2 }), 'retry');
assert.strictEqual(L.nextAction({ verdict: 'fail', retryable: true, retriesUsed: 2, retries: 2 }), 'hand-back');
assert.strictEqual(L.nextAction({ verdict: 'fail', retryable: false, retriesUsed: 0, retries: 2 }), 'hand-back');

// ---- pure: the state machine ------------------------------------------------------------

assert.ok(L.canMove('running', 'verifying') && L.canMove('verifying', 'done') && L.canMove('verifying', 'failed'));
assert.ok(L.canMove('running', 'blocked') && L.canMove('blocked', 'running') && L.canMove('blocked', 'stopped'));
assert.ok(!L.canMove('verifying', 'running'), 'a reported run does not go back to work: a fresh attempt does');
assert.ok(!L.canMove('done', 'running') && !L.canMove('failed', 'verifying'));
for (const s of L.OPEN) assert.ok(L.STATES.includes(s));

// ---- pure: the test plan, citations, links ------------------------------------------------

const pkgs = { '.': null, 'personal-assistant': 'node ../scripts/run-tests.js', termhub: 'node ../scripts/run-tests.js', docs: null, other: 'jest' };
const plan = (o) => L.testPlan({ repoPath: '/r/dev-tools', changed: [], setting: null, base: 'abc1234', pkgTest: (d) => pkgs[d] ?? null, ...o });
assert.deepStrictEqual(plan({ changed: ['personal-assistant/src/a.ts', 'docs/x.md', 'other/y.js', 'README.md'] }), [
  { dir: 'other', command: 'npm test' },
  { dir: 'personal-assistant', command: 'npm test -- --changed --since abc1234' },
], 'a monorepo: each changed package, changed-files mode against the start commit');
assert.deepStrictEqual(plan({ setting: { tests: { 'dev-tools': 'make check BASE={{base}}' } } }), [{ dir: '.', command: 'make check BASE=abc1234' }]);
assert.deepStrictEqual(plan({ setting: { tests: { '/r/dev-tools': '' } } }), [], 'the setting can say none');
assert.deepStrictEqual(L.testPlan({ repoPath: '/r/app', changed: [], setting: null, base: null, pkgTest: (d) => (d === '.' ? 'vitest' : null) }), [{ dir: '.', command: 'npm test' }]);
assert.deepStrictEqual(['src/a.ts:12', 'src/a.ts:12-30', 'docs/x.md#L4', 'https://x.test/a', 'plain.md'].map(L.citationPath), ['src/a.ts', 'src/a.ts', 'docs/x.md', null, 'plain.md']);
assert.strictEqual(L.ciUrl('o/r', 'abc', 'https://github.com/o/r/pull/3'), 'https://github.com/o/r/pull/3/checks');
assert.strictEqual(L.ciUrl('o/r', 'abc', null), 'https://github.com/o/r/commit/abc/checks');

// ---- pure: the handover and the view ------------------------------------------------------

const failedGate = JSON.stringify({ ...g({ tests: { state: 'fail', tail: 'FAIL parser.test.js\nexpected 2, got 3', failed_command: 'npm test' }, ci: { state: 'fail', failed: ['ci / linux'], sha: 'abcdef1234567', url: 'https://ci', tail: 'Error: boom' } }), verdict: 'fail', reasons: ['local tests failed (npm test)', 'CI failed: ci / linux'] });
const first = { id: 7, attempt: 1, model: 'sonnet', profile: 'feature', state: 'failed', task: 'fix the parser', done_report: JSON.stringify(code), gate_result: failedGate, cost_usd: 0.5, loop_gate: 'code', loop_retries: 2, error: 'checks failed' };
const h = L.handover({ task: 'fix the parser', attempt: 2, attempts: 3, chain: [first], why: 'gate', diffStat: ' a.ts | 2 +-' });
for (const want of ['attempt 2 of at most 3', 'SAME worktree and branch', 'fix the parser', 'Attempt 1 (run #7', 'Files it listed: a.ts, b.ts', 'expected 2, got 3', 'CI failed on abcdef123456', 'Error: boom', 'a.ts | 2 +-', 'pa run done']) assert.ok(h.includes(want), `the handover says ${want}`);
const hb = L.handover({ task: 't', attempt: 2, attempts: 4, chain: [{ ...first, state: 'stopped', gate_result: null }], why: 'blocked', answer: 'use the staging key', blockedOn: 'which API key?' });
assert.ok(hb.includes('which API key?') && hb.includes('use the staging key') && !hb.includes('Exactly what failed'));

const v1 = L.loopView([{ ...first, state: 'running', gate_result: null, done_report: null }]);
assert.deepStrictEqual([v1.state, v1.attempt, v1.max_attempts, v1.retries_used], ['working', 1, 3, 0]);
const second = { id: 9, attempt: 2, loop_id: 7, model: 'sonnet', state: 'verifying', cost_usd: 0.25, gate_result: JSON.stringify({ ...g({}), verdict: 'pending' }), done_report: JSON.stringify(code) };
const v2 = L.loopView([second, first]);
assert.deepStrictEqual([v2.loop, v2.state, v2.attempt, v2.retries_used, v2.total_cost_usd, v2.attempts.map((a) => a.run)], [7, 'verifying', 2, 1, 0.75, [7, 9]]);
assert.strictEqual(L.loopView([first, { ...second, state: 'running' }]).state, 'retrying');
assert.strictEqual(L.loopView([first]).state, 'handed-back');
assert.strictEqual(L.loopView([{ ...first, state: 'done', gate_result: JSON.stringify({ ...skipNc, verdict: 'pass' }) }]).state, 'skipped');
assert.strictEqual(L.loopView([{ ...first, state: 'done', gate_result: null }]).state, 'unverified');
assert.match(L.loopLine(v2), /^loop verifying \(attempt 2 of 3, \$0\.75 in all; closes on tests \+ CI/);

// ---- the board's pure half: the loop chip and an attempt's check lines ----------------------

const BB = require('../src/dashboard/build.board.client.js');
assert.deepStrictEqual(BB.loopChip({ ...v2, state: 'retrying' }).slice(0, 2), ['loop: retrying (fresh agent) · attempt 2/3', 's-running']);
assert.deepStrictEqual(BB.loopChip({ ...v1, state: 'handed-back' })[1], 's-failed');
assert.strictEqual(BB.loopChip(null), null);
assert.ok(BB.isOpen({ state: 'verifying' }) && BB.isOpen({ state: 'blocked' }) && !BB.isLive({ state: 'verifying' }));
const lines = BB.attemptLines(L.loopView([first]).attempts[0]);
assert.ok(lines.some((l) => l.cls === 'bad' && /local tests: fail/.test(l.text)));
assert.ok(lines.some((l) => l.cls === 'bad' && /CI: fail \(ci \/ linux\)/.test(l.text) && l.url === 'https://ci'));
assert.deepStrictEqual(BB.attemptLines({ kind: 'legacy', claims: [] }).map((l) => l.cls), ['warn']);

// ---- the life of a Loop ---------------------------------------------------------------------

const { available } = require('../src/db/sqlite.ts');

async function main() {
  if (!available()) {
    if (process.env.CI) throw new Error('the SQLite driver is not installed in CI');
    return console.log('SKIP build loop lifecycle: no SQLite driver');
  }
  const repo = require('../src/repo');
  const B = require('../src/build/index.ts');
  const R = require('../src/build/loopRun.ts');
  const M = require('../src/build/messages.ts');
  const termhub = require('../src/dispatch/termhub.ts');
  const notifyMod = require('../src/notify/notify.ts');

  let nextSession = 0;
  const created = [];
  const killed = [];
  const typed = [];
  let alive = new Set();
  termhub.createSession = async (o) => { const id = `s${++nextSession}`; created.push({ id, ...o }); alive.add(id); return { id }; };
  termhub.answerTrust = async () => true;
  termhub.sessionUrl = async (id) => `http://hub/#session=${id}`;
  termhub.killSession = async (id) => { killed.push(id); alive.delete(id); return true; };
  termhub.listSessions = async () => [...alive].map((id) => ({ id }));
  termhub.say = async (id, text) => { typed.push([id, text]); };
  require('../src/dispatch/trust.ts').ensureTrusted = () => {};
  const notices = [];
  notifyMod.notify = async (n) => { notices.push(n); return null; };
  let ci = { state: 'pass', names: ['ci / linux'], failed: [] };
  R.setDeps({
    sessions: async () => [...alive].map((id) => ({ id })),
    say: async (id, text) => { typed.push([id, text]); },
    kill: async (id) => { killed.push(id); alive.delete(id); },
    notify: async (n) => { notices.push(n); },
    commitChecks: async () => ci,
    slugOf: async () => 'o/r',
    ciLog: async () => 'Error: the CI log tail',
    gh: async () => { throw new Error('no gh here'); },
    setting: async () => ({ tests: { main: 'node test.js' } }),
  });

  // A repo whose test fails while a file `broken` exists, with a local bare origin.
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = path.join(dir, 'origin.git');
  const main = path.join(dir, 'main');
  fs.mkdirSync(main);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({ name: 'main', scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(main, 'test.js'), "const ok = !require('fs').existsSync(__dirname + '/broken'); console.log(ok ? 'ok' : 'FAIL: broken is there'); process.exit(ok ? 0 : 1);\n");
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'remote', 'add', 'origin', origin);
  git(main, 'push', '-q', '-u', 'origin', 'main');

  /** Steps the Loop until the run leaves `verifying` (the tests run in the background between steps). */
  const settle = async (id) => {
    for (let i = 0; i < 60; i++) {
      await R.sweep();
      while (R._inflight.size) await new Promise((r) => setTimeout(r, 20));
      const r = await repo.buildRuns.byId(id);
      if (r.state !== 'verifying') return r;
    }
    throw new Error(`run #${id} never left verifying`);
  };
  const work = (wt, file, msg) => {
    fs.writeFileSync(path.join(wt, file), msg);
    git(wt, 'add', file);
    git(wt, 'commit', '-q', '-m', msg);
    git(wt, 'push', '-q', '-u', 'origin', 'HEAD');
  };

  try {
    await require('../src/db/migrate.ts').migrate();

    // 1. A code task: attempt 1 reports done with red tests; a fresh attempt on the same branch fixes them.
    const r1 = await B.start({ task: 'fix the thing', repoPath: main, model: 'sonnet' });
    assert.deepStrictEqual([r1.state, r1.loop_gate, Number(r1.loop_retries), Number(r1.attempt)], ['running', 'code', 2, 1]);
    const prompt1 = fs.readFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${r1.id}.PROMPT.md`), 'utf8');
    assert.match(prompt1, /This run closes on: tests \+ CI \(code tasks\) · 2 retries/);
    assert.ok(!prompt1.includes('You continue earlier work'));
    work(r1.worktree_path, 'broken', 'half a fix');
    let a1 = await B.done(r1.id, { kind: 'code', result: 'half a fix', files: ['broken'], tested: 'ran it' });
    assert.strictEqual(a1.state, 'verifying', 'a structured done does not end the run: the Loop checks it');
    await assert.rejects(() => B.done(r1.id, { kind: 'code', result: 'again' }), /already verifying/);
    a1 = await settle(r1.id);
    assert.strictEqual(a1.state, 'failed');
    assert.match(a1.error, /checks failed: local tests failed \(node test\.js\); attempt 2 is run #\d+/);
    const g1 = JSON.parse(a1.gate_result);
    assert.deepStrictEqual([g1.verdict, g1.tests.state, g1.claims.every((c) => c.ok)], ['fail', 'fail', true], g1.claims.map((c) => c.detail).join('; '));
    assert.match(g1.tests.tail, /FAIL: broken is there/);
    assert.ok(killed.includes(a1.session_id), 'the failed attempt\'s session is closed');
    const chain = await repo.buildRuns.loopChain(r1.id);
    assert.strictEqual(chain.length, 2);
    const r2 = chain[1];
    assert.deepStrictEqual([r2.state, Number(r2.attempt), Number(r2.loop_id), Number(r2.prev_run_id), r2.worktree_path, r2.branch, r2.base_sha], ['running', 2, r1.id, r1.id, r1.worktree_path, r1.branch, r1.base_sha], 'the fresh attempt works on the same worktree and branch');
    const prompt2 = fs.readFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${r2.id}.PROMPT.md`), 'utf8');
    for (const want of ['You continue earlier work (attempt 2 of at most 3)', 'FAIL: broken is there', 'broken', 'the earlier attempt used']) assert.ok(prompt2.includes(want), `attempt 2's prompt has ${want}`);
    assert.ok(fs.existsSync(r1.worktree_path), 'the worktree survives the hand-over');
    assert.strictEqual(await B.sweepWorktrees(new Set()), 0, 'the worktree sweep leaves a folder an open attempt uses');
    assert.ok(fs.existsSync(r1.worktree_path));

    git(r2.worktree_path, 'rm', '-q', 'broken');
    work(r2.worktree_path, 'fixed', 'the fix');
    const v = await B.done(r2.id, { kind: 'code', result: 'fixed it', files: ['fixed'], tested: 'node test.js' });
    assert.strictEqual(v.state, 'verifying');
    const a2 = await settle(r2.id);
    assert.strictEqual(a2.state, 'done', a2.error || a2.gate_result);
    const loop = await R.view(a2);
    assert.deepStrictEqual([loop.state, loop.attempts.length, loop.retries_used, loop.attempts[1].tests.state, loop.attempts[1].ci.state], ['passed', 2, 1, 'pass', 'pass']);
    assert.strictEqual(loop.attempts[1].ci.url, 'https://github.com/o/r/commit/' + JSON.parse(a2.gate_result).ci.sha + '/checks');

    // 2. The last attempt fails: handed back to the owner with what was tried, an urgent notice, Needs you.
    ci = { state: 'fail', names: ['ci / linux'], failed: ['ci / linux'] };
    const h1 = await B.start({ task: 'make CI green', repoPath: main, model: 'sonnet', retries: 0 });
    work(h1.worktree_path, 'fixed', 'tests pass, CI does not');
    await B.done(h1.id, { kind: 'code', result: 'done', tested: 'node test.js' });
    const hb1 = await settle(h1.id);
    assert.strictEqual(hb1.state, 'failed');
    assert.match(hb1.error, /^handed back to you after 1 attempt: CI failed: ci \/ linux/);
    assert.strictEqual(JSON.parse(hb1.gate_result).ci.tail, 'Error: the CI log tail', 'the failing job log is kept for the owner');
    const urgent = notices.find((n) => n.dedupeKey === `build-loop:${h1.id}`);
    assert.ok(urgent && urgent.priority === 'urgent' && /still fails after 1 attempt/.test(urgent.title));
    assert.ok((await M.needsYou()).some((n) => n.kind === 'handed-back' && n.run === h1.id));
    assert.strictEqual((await R.view(hb1)).state, 'handed-back');
    ci = { state: 'pass', names: ['ci / linux'], failed: [] };

    // 3. Claims are checked: a listed file that is not in the diff, and an unpushed commit.
    const c1 = await B.start({ task: 'claims', repoPath: main, model: 'sonnet', retries: 0 });
    work(c1.worktree_path, 'fixed', 'pushed');
    fs.writeFileSync(path.join(c1.worktree_path, 'later.txt'), 'x');
    git(c1.worktree_path, 'add', 'later.txt');
    git(c1.worktree_path, 'commit', '-q', '-m', 'not pushed');
    await B.done(c1.id, { kind: 'code', result: 'x', files: ['fixed', 'nope.ts'] });
    const cl = await settle(c1.id);
    const bad = JSON.parse(cl.gate_result).claims.filter((c) => !c.ok).map((c) => c.check);
    assert.deepStrictEqual(bad, ['pushed', 'files']);

    // 4. A non-code report: tests and CI skipped with the agent's reason; cited paths checked.
    const n1 = await B.start({ task: 'explain the test', repoPath: main, model: 'sonnet' });
    await B.done(n1.id, { kind: 'non-code', why: 'a question, nothing changes', result: 'test.js checks for `fixed`', citations: ['test.js:1'] });
    const nd = await settle(n1.id);
    const ng = JSON.parse(nd.gate_result);
    assert.deepStrictEqual([nd.state, ng.mode, ng.skipped_reason, (await R.view(nd)).state], ['done', 'skipped', 'the agent judged it non-code: a question, nothing changes', 'skipped']);

    // 5. Legacy: a bare result line ends the run at once, unverified.
    const l1 = await B.start({ task: 'old style', model: 'sonnet' });
    const ld = await B.done(l1.id, 'https://github.com/o/r/pull/9');
    assert.deepStrictEqual([ld.state, ld.result, (await R.view(ld)).state], ['done', 'https://github.com/o/r/pull/9', 'unverified']);

    // 6. Blocked: the owner's answer is typed into the open session; the run goes back to work.
    const k1 = await B.start({ task: 'needs a key', model: 'sonnet' });
    await assert.rejects(() => R.blocked(k1.id, '  '), /say what you need/);
    const kb = await R.blocked(k1.id, 'which API key should I use?');
    assert.deepStrictEqual([kb.state, Boolean(kb.waiting_since)], ['blocked', true]);
    assert.ok(notices.some((n) => /is blocked/.test(n.title) && /which API key/.test(n.body)));
    const need = (await M.needsYou()).find((n) => n.run === k1.id);
    assert.deepStrictEqual([need.kind, need.question], ['blocked', 'which API key should I use?']);
    const ans = await M.reply(k1.id, 'the staging one');
    assert.match(ans.resumed, /typed into its session/);
    const kr = await repo.buildRuns.byId(k1.id);
    assert.deepStrictEqual([kr.state, kr.waiting_since], ['running', null]);
    assert.ok(typed.some(([id, t]) => id === k1.session_id && /the staging one/.test(t)));

    // ... and when its session is gone, a fresh attempt continues with the question and the answer.
    await R.blocked(k1.id, 'and the region?');
    alive.delete(k1.session_id);
    const ans2 = await M.reply(k1.id, 'eu-west');
    assert.match(ans2.resumed, /fresh attempt continues as run #\d+/);
    const kOld = await repo.buildRuns.byId(k1.id);
    assert.deepStrictEqual([kOld.state, kOld.error.startsWith(R.BLOCKED_CONTINUED)], ['stopped', true]);
    const kNew = await repo.buildRuns.byId(ans2.next);
    assert.deepStrictEqual([kNew.state, Number(kNew.attempt), Number(kNew.loop_id)], ['running', 2, k1.id]);
    const kp = fs.readFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${kNew.id}.PROMPT.md`), 'utf8');
    assert.ok(kp.includes('and the region?') && kp.includes('eu-west'));
    const kv = await R.view(kNew);
    assert.deepStrictEqual([kv.state, kv.max_attempts], ['retrying', 4], 'a blocked hand-over does not use up a retry');

    // The chat and the board carry the Loop.
    const chat = require('../src/mcp/chatTools.ts');
    const one = await chat.handle('build_run', { run: r2.id });
    assert.deepStrictEqual([one.loop.state, one.loop.attempts.length, one.loop.max_attempts], ['passed', 2, 3]);
    const board = await require('../src/dashboard/buildBoard.ts').data(new URL('http://x/api/build?limit=50'));
    const card = board.runs.find((x) => x.id === r1.id);
    assert.deepStrictEqual([card.loop.state, card.loop.attempts.map((a) => a.run)], ['passed', [r1.id, r2.id]]);
  } finally {
    R.setDeps(null);
    await require('../src/db').close?.().catch?.(() => {});
  }
}

main().then(() => console.log('build loop ok'), (err) => { console.error(err); process.exit(1); });
