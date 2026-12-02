'use strict';

// The Ask chat starts a child Build run (D42): build_start's parent_run on a throwaway SQLite store with a stubbed
// termhub (nothing launches an agent). The child is linked to its parent, its cap comes out of the tree's shared
// budget, and the same limits as `pa run spawn` refuse it: depth, working children, budget, a read-only parent and a
// parent that is not working. Argument checks (cost_cap_usd without a parent, a second opinion on a child) fail
// before anything starts.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-chat-child-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_chat_child.sqlite');
process.env.PA_SQLITE_KEY = 'chat-child-test-key';
process.env.PA_WORKTREES_ROOT = path.join(dir, 'wt');
process.env.PA_DATA_DIR = dir;
process.env.PA_TOASTS = '0';
process.env.PA_NTFY = 'off';
process.env.PA_CHAT_NUDGE = '0';
delete process.env.JARVIS_RUN_ID;
delete process.env.PA_BUILD_MAX_DEPTH;
process.env.PA_BUILD_MAX_CHILDREN = '2';

const tools = require('../src/mcp/chatTools.ts');

// ---- the schema ----
const props = tools.ALL.find((t) => t.name === 'build_start').inputSchema.properties;
assert.ok(props.parent_run && props.cost_cap_usd, 'build_start takes parent_run and cost_cap_usd');
assert.match(props.parent_run.description, /pa run spawn/);

const { available } = require('../src/db/sqlite.ts');

async function main() {
  // Argument checks: before any store is touched.
  await assert.rejects(tools.handle('build_start', { task: 'x', cost_cap_usd: 1 }), /cost_cap_usd is for a child run/);
  await assert.rejects(tools.handle('build_start', { task: 'x', parent_run: 1, second_opinion: 'research-b' }), /no second opinion/);
  await assert.rejects(tools.handle('build_start', { task: 'x', parent_run: 1.5 }), /parent_run must be a Build run id/);
  await assert.rejects(tools.handle('build_start', { task: 'x', parent_run: 1, cost_cap_usd: -2 }), /cost_cap_usd must be/);

  if (!available()) {
    if (process.env.CI) throw new Error('the SQLite driver is not installed in CI');
    return console.log('SKIP chat child run lifecycle: no SQLite driver');
  }
  const repo = require('../src/repo');
  const B = require('../src/build/index.ts');
  const termhub = require('../src/dispatch/termhub.ts');
  let next = 0;
  const alive = new Set();
  termhub.createSession = async () => { const id = `s${++next}`; alive.add(id); return { id }; };
  termhub.answerTrust = async () => true;
  termhub.sessionUrl = async (id) => `http://hub/#session=${id}`;
  termhub.killSession = async (id) => { alive.delete(id); return true; };
  termhub.listSessions = async () => [...alive].map((id) => ({ id }));
  termhub.say = async () => {};
  require('../src/build/tree.ts').setSay(async () => {});
  require('../src/dispatch/trust.ts').ensureTrusted = () => {};
  require('../src/notify/notify.ts').notify = async () => null;
  try {
    await require('../src/db/migrate.ts').migrate();

    await assert.rejects(tools.handle('build_start', { task: 'orphan', parent_run: 9999 }), /no run #9999 to start a child of/);

    // A top-level run from the chat, then a child of it from the chat.
    const top = await tools.handle('build_start', { task: 'the big goal', model: 'sonnet' });
    assert.strictEqual(top.parent, undefined, 'a top-level run has no parent');
    await repo.buildRuns.update(top.id, { cost_cap_usd: 4 });
    const kid = await tools.handle('build_start', { task: 'piece one', parent_run: top.id, cost_cap_usd: 10 });
    assert.deepStrictEqual([kid.parent, kid.depth, kid.cost_cap_usd], [top.id, 1, 4], 'linked, one deeper, capped at what the tree has left');
    const row = await repo.buildRuns.byId(kid.id);
    assert.deepStrictEqual([Number(row.root_run_id), row.secret_guard], [top.id, 'on'], 'the root is recorded and the guard carries over');

    // The shared budget: the child holds the whole $4, so a second child is refused until the owner raises it.
    await assert.rejects(tools.handle('build_start', { task: 'piece two', parent_run: top.id }), /budget left/);
    await require('../src/build/tree.ts').setBudget(top.id, 20);

    // Depth: a grandchild is fine, a great-grandchild is not.
    const grand = await tools.handle('build_start', { task: 'a sub-piece', parent_run: kid.id, cost_cap_usd: 1 });
    assert.strictEqual(grand.depth, 2);
    await assert.rejects(tools.handle('build_start', { task: 'too deep', parent_run: grand.id }), /deepest a Build run may be is 2/);

    // Working children: PA_BUILD_MAX_CHILDREN = 2 here.
    await tools.handle('build_start', { task: 'piece two', parent_run: top.id, cost_cap_usd: 1 });
    await assert.rejects(tools.handle('build_start', { task: 'piece three', parent_run: top.id, cost_cap_usd: 1 }), /already has 2 children working/);

    // A read-only parent: its children must be read-only too.
    const ro = await tools.handle('build_start', { task: 'look into it', profile: 'research' });
    await assert.rejects(tools.handle('build_start', { task: 'and fix it', parent_run: ro.id, profile: 'feature' }), /children must be read-only too/);
    await B.stop(ro.id);
    // A parent that is not working any more.
    await assert.rejects(tools.handle('build_start', { task: 'late', parent_run: ro.id, profile: 'research' }), /only a working run can start children/);

    // build_run shows the tree the chat built.
    const view = await tools.handle('build_run', { run: top.id });
    assert.deepStrictEqual(view.tree.children.map((c) => c.id).includes(kid.id), true);
    await B.stop(top.id);
    assert.strictEqual((await repo.buildRuns.byId(kid.id)).state, 'stopped', 'stopping the parent stops the chat-started child');
  } finally {
    await require('../src/db').close?.().catch?.(() => {});
  }
}

main().then(() => console.log('chat build child ok'), (err) => { console.error(err); process.exit(1); });
