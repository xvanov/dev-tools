'use strict';

// Build run trees (src/build/tree.ts, PLAN.md D42) and the secrets guard at launch (D41): the pure budget and
// placement rules, then a tree's life on a throwaway SQLite store with a stubbed termhub: a parent starts a child
// and a grandchild, the depth limit refuses a third level, the child's cap comes out of the shared budget, a child's
// end is told to its parent (a message and typed into its session), `wait` returns when the children end, the
// budget pass stops a tree that spent its cap, and stopping a parent stops its children. Every run's settings
// file carries the guard's deny rules and hook unless its profile opts out, and a child of a guarded run is guarded.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-tree-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_build_tree.sqlite');
process.env.PA_SQLITE_KEY = 'build-tree-test-key';
process.env.PA_WORKTREES_ROOT = path.join(dir, 'wt');
process.env.PA_DATA_DIR = dir;
process.env.PA_TOASTS = '0';
process.env.PA_NTFY = 'off';
process.env.PA_CHAT_NUDGE = '0';
delete process.env.JARVIS_RUN_ID;
delete process.env.PA_BUILD_MAX_DEPTH;
delete process.env.PA_BUILD_MAX_CHILDREN;

const T = require('../src/build/tree.ts');

// ---- pure ----
const root = { id: 1, state: 'running', depth: 0, cost_cap_usd: 5, cost_usd: 1 };
const kid = { id: 2, state: 'running', depth: 1, cost_cap_usd: 2, cost_usd: 0.5, parent_run_id: 1, root_run_id: 1 };
assert.deepStrictEqual(T.budget(root, [root, kid]), { cap: 5, spent: 1.5, reserved: 1.5, left: 2 }, 'a working child holds the rest of its cap');
assert.strictEqual(T.budget({ ...root, tree_cap_usd: 20 }, [root]).cap, 20, 'the owner can give the tree its own budget');
assert.strictEqual(T.budget(root, [root, { ...kid, state: 'done' }]).left, 3.5, 'an ended child holds nothing more');
const place = T.placeChild(kid, root, [root, kid], 0, 10);
assert.deepStrictEqual([place.depth, place.costCapUsd, place.rootRunId, place.parentRunId], [2, 2, 1, 2], 'a child asking more than is left gets what is left');
assert.strictEqual(T.placeChild(root, root, [root], 0, 1).costCapUsd, 1, 'asking less gets what it asks');
assert.throws(() => T.placeChild({ ...kid, depth: 2 }, root, [root], 0, 1), /deepest a Build run may be is 2/);
assert.throws(() => T.placeChild(root, root, [root], 4, 1), /already has 4 children working/);
assert.throws(() => T.placeChild(root, { ...root, cost_usd: 4.9 }, [{ ...root, cost_usd: 4.9 }], 0, 1), /\$0\.10 of its \$5\.00 budget left/);
assert.throws(() => T.placeChild({ ...root, state: 'done' }, root, [root], 0, 1), /only a working run can start children/);
assert.ok(T.finalEnd({ state: 'done' }) && T.finalEnd({ state: 'failed', error: 'handed back to you after 3 attempts' }));
assert.ok(!T.finalEnd({ state: 'failed', error: 'checks failed: x; retrying with a fresh agent' }) && !T.finalEnd({ state: 'verifying' }), 'a retried attempt is not the end of a child');
assert.deepStrictEqual(T.latestPerLoop([{ id: 3 }, { id: 5, loop_id: 3 }, { id: 4 }]).map((r) => r.id), [4, 5]);
const B0 = require('../src/build/index.ts');
assert.match(B0.treeNote({ parentRunId: null, depth: 0 }, 2), /\{\{pa\}\} run spawn --task/);
assert.match(B0.treeNote({ parentRunId: 7, depth: 1 }, 2), /child run of Build run #7 \(depth 1 of at most 2\)/);
assert.match(B0.treeNote({ parentRunId: 7, depth: 2 }, 2), /cannot start child Build runs/);

// ---- the board nests a tree ----
const C = require('../src/dashboard/build.board.client.js');
const items = C.nest([{ run: { id: 9, tree: null } }, { run: { id: 11, tree: { parent: 9 } } }, { run: { id: 12, tree: { parent: 11 } } }, { run: { id: 13, tree: { parent: 99 } } }, { group: 'g', runs: [] }]);
assert.deepStrictEqual(items.map((i) => (i.run ? i.run.id : i.group)), [9, 13, 'g'], 'a child whose parent is on the page goes under it');
assert.deepStrictEqual([items[0].children[0].run.id, items[0].children[0].children[0].run.id], [11, 12]);
assert.deepStrictEqual(C.treeChips({ parent: 9, depth: 1, max_depth: 2, children: [{ id: 12, state: 'running' }], budget: null }).map((c) => c[0]), ['child of #9 · depth 1/2', '1 child run (1 working)']);
assert.match(C.treeChips({ parent: null, children: [], budget: { spent_usd: 1, cap_usd: 5, reserved_usd: 0, left_usd: 4, own_cap: true } })[0][0], /^tree \$1\.00 \/ \$5\.00$/);

// ---- a tree's life ----
const { available } = require('../src/db/sqlite.ts');

async function main() {
  if (!available()) {
    if (process.env.CI) throw new Error('the SQLite driver is not installed in CI');
    return console.log('SKIP build tree lifecycle: no SQLite driver');
  }
  const repo = require('../src/repo');
  const B = require('../src/build/index.ts');
  const P = require('../src/build/profiles.ts');
  const termhub = require('../src/dispatch/termhub.ts');
  let next = 0;
  const alive = new Set();
  const typed = [];
  termhub.createSession = async () => { const id = `s${++next}`; alive.add(id); return { id }; };
  termhub.answerTrust = async () => true;
  termhub.sessionUrl = async (id) => `http://hub/#session=${id}`;
  termhub.killSession = async (id) => { alive.delete(id); return true; };
  termhub.listSessions = async () => [...alive].map((id) => ({ id }));
  termhub.say = async (id, text) => { typed.push([id, text]); };
  T.setSay(async (id, text) => { typed.push([id, text]); });
  require('../src/dispatch/trust.ts').ensureTrusted = () => {};
  require('../src/notify/notify.ts').notify = async () => null;
  const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${id}.settings.json`), 'utf8'));
  const promptOf = (id) => fs.readFileSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${id}.PROMPT.md`), 'utf8');
  try {
    await require('../src/db/migrate.ts').migrate();

    // A root run: guarded, told it may spawn children.
    const top = await B.start({ task: 'build the big thing', model: 'sonnet', costCapUsd: 4 });
    assert.deepStrictEqual([top.secret_guard, Number(top.depth), top.parent_run_id], ['on', 0, null]);
    const s = settingsOf(top.id);
    assert.ok(s.permissions.deny.includes('Read(//**/.env)') && /--claude-hook/.test(s.hooks.PreToolUse[0].hooks[0].command), 'the run\'s settings file carries the guard');
    assert.match(promptOf(top.id), /run spawn --task/);
    assert.match(promptOf(top.id), /Secret files \(`\.env`/);

    // A child, then a grandchild: linked, deeper, capped out of the shared budget.
    const child = await B.start({ task: 'piece one', parentRunId: top.id, costCapUsd: 10 });
    assert.deepStrictEqual([Number(child.parent_run_id), Number(child.root_run_id), Number(child.depth), Number(child.cost_cap_usd)], [top.id, top.id, 1, 4], 'the child asked $10: it gets the $4 the tree has');
    await repo.buildRuns.update(child.id, { cost_usd: 0.5 });
    await repo.buildRuns.update(top.id, { cost_usd: 1 });
    // the child holds $3.50 more; $4 - $1.50 spent - $3.50 held = $0 left
    await assert.rejects(B.start({ task: 'piece two', parentRunId: top.id }), /budget left/);
    await require('../src/build/tree.ts').setBudget(child.id, 10);
    const grand = await B.start({ task: 'a sub-piece', parentRunId: child.id, costCapUsd: 1 });
    assert.deepStrictEqual([Number(grand.depth), Number(grand.root_run_id), Number(grand.cost_cap_usd)], [2, top.id, 1], 'the owner raised the tree budget (on the root, from any run of it)');
    assert.match(promptOf(grand.id), /cannot start child Build runs/);
    await assert.rejects(B.start({ task: 'too deep', parentRunId: grand.id }), /deepest a Build run may be is 2/);
    assert.strictEqual(settingsOf(grand.id).hooks ? 'guarded' : 'open', 'guarded');

    // A guarded parent's child stays guarded even on a profile that opts out; a root on that profile does not.
    await P.save('loose', { secretGuard: 'off' });
    const looseKid = await B.start({ task: 'loose piece', parentRunId: top.id, profile: 'loose', costCapUsd: 0.5 });
    assert.strictEqual(looseKid.secret_guard, 'on');
    const looseRoot = await B.start({ task: 'trusted job', profile: 'loose' });
    assert.strictEqual(looseRoot.secret_guard, 'off');
    assert.ok(!fs.existsSync(path.join(process.env.PA_WORKTREES_ROOT, `build-${looseRoot.id}.settings.json`)) || !settingsOf(looseRoot.id).hooks, 'no hook for an opted-out run');
    assert.ok(!promptOf(looseRoot.id).includes('Secret files'));
    await B.stop(looseRoot.id);
    await B.stop(looseKid.id);

    // A read-only parent cannot start a writing child.
    const ro = await B.start({ task: 'look into it', profile: 'research' });
    await assert.rejects(B.start({ task: 'and fix it', parentRunId: ro.id, profile: 'feature' }), /read-only .*children must be read-only too/);
    await B.stop(ro.id);

    // The grandchild ends: its parent (the child) gets a message and the line in its session.
    await B.done(grand.id, 'did the sub-piece');
    await new Promise((r) => setTimeout(r, 50));
    const cm = (await repo.buildRuns.msgs(child.id)).filter((m) => m.kind === 'child');
    assert.strictEqual(cm.length, 1);
    assert.match(cm[0].body, new RegExp(`^\\[child run #${grand.id}\\] a sub-piece — done: did the sub-piece`));
    assert.ok(typed.some(([sid, t]) => sid === child.session_id && t.startsWith(`[child run #${grand.id}]`)), 'typed into the parent\'s live session');

    // wait: returns at once when the named children have ended; with a timeout while one works.
    const w = await T.wait(child.id, [], { timeoutMs: 50, pollMs: 10 });
    assert.deepStrictEqual([w.ended.map((r) => r.id), w.open.length], [[grand.id], 0]);
    const w2 = await T.wait(top.id, [], { timeoutMs: 30, pollMs: 10 });
    assert.ok(w2.open.some((r) => r.id === child.id));
    assert.strictEqual((await repo.buildRuns.byId(top.id)).state, 'running', 'the wait leaves the parent running again');
    assert.ok(Number((await repo.buildRuns.byId(top.id)).waiting_ms) >= 0);
    const wf = await T.waitFor([grand.id], { timeoutMs: 30, pollMs: 10 });
    assert.deepStrictEqual(wf.ended.map((r) => r.id), [grand.id], 'outside a run: wait on named runs');

    const v = await T.view(await repo.buildRuns.byId(top.id));
    assert.deepStrictEqual([v.root, v.depth, v.children.map((c) => c.id).includes(child.id), v.budget.cap_usd], [top.id, 0, true, 10]);

    // The budget pass: a tree that spent its cap stops its open children and tells the root.
    await repo.buildRuns.update(top.id, { cost_usd: 9.6 });
    const e = await T.enforce();
    assert.strictEqual(e.stopped, 1);
    assert.match((await repo.buildRuns.byId(child.id)).error, /tree budget spent/);
    assert.ok((await repo.buildRuns.msgs(top.id)).some((m) => m.kind === 'child' && /tree budget spent/.test(m.body)));

    // Stopping a parent stops its children.
    await T.setBudget(top.id, 50);
    const c2 = await B.start({ task: 'piece three', parentRunId: top.id, costCapUsd: 1 });
    await B.stop(top.id);
    assert.strictEqual((await repo.buildRuns.byId(c2.id)).state, 'stopped');
    assert.match((await repo.buildRuns.byId(c2.id)).error, /its parent run #\d+ was stopped/);
  } finally {
    await require('../src/db').close?.().catch?.(() => {});
  }
}

main().then(() => console.log('build tree ok'), (err) => { console.error(err); process.exit(1); });
