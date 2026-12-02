'use strict';

// Contract: src/repo/buildRuns.ts (see test/repoContract.test.js).

const mk = (task) => ({ task, model: 'sonnet', repoPath: null, machine: 'm', costCapUsd: 5, wallCapMin: 120 });

module.exports = {
  'insert: a starting run with its caps': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert({ ...mk('write a doc'), commitmentId: 7 });
    assert.strictEqual(r.state, 'starting');
    assert.deepStrictEqual([r.task, r.model, Number(r.cost_cap_usd), Number(r.wall_cap_min), Number(r.cost_usd)], ['write a doc', 'sonnet', 5, 120, 0]);
  },

  'byId: the row, or null': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('by id'));
    assert.strictEqual((await repos.buildRuns.byId(r.id)).id, r.id);
    assert.strictEqual(await repos.buildRuns.byId(999999), null);
  },

  'update: sets named columns, refuses an unknown one': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert({ ...mk('live one'), commitmentId: 4242 });
    await repos.buildRuns.update(r.id, { state: 'running', cost_usd: 0.25, tokens_in: 10, session_id: 's1' });
    const u = await repos.buildRuns.byId(r.id);
    assert.deepStrictEqual([u.state, Number(u.cost_usd), Number(u.tokens_in), u.session_id], ['running', 0.25, 10, 's1']);
    await assert.rejects(() => repos.buildRuns.update(r.id, { bogus: 1 }), /no settable column/);
  },

  'liveForCommitment: follows state': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert({ ...mk('live one'), commitmentId: 4243 });
    assert.strictEqual((await repos.buildRuns.liveForCommitment(4243)).id, r.id);
    await repos.buildRuns.update(r.id, { state: 'done', result: 'ok' });
    assert.strictEqual(await repos.buildRuns.liveForCommitment(4243), null);
  },

  'liveForOrigin: a routine\'s live run by prefix (insert keeps origin)': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert({ ...mk('scheduled'), origin: 'routine:7731:Nightly triage' });
    assert.strictEqual((await repos.buildRuns.byId(r.id)).origin, 'routine:7731:Nightly triage');
    assert.strictEqual((await repos.buildRuns.liveForOrigin('routine:7731:%')).id, r.id);
    assert.strictEqual(await repos.buildRuns.liveForOrigin('routine:773:%'), null, 'a different routine id');
    assert.strictEqual((await repos.buildRuns.insert(mk('by hand'))).origin, null);
    await repos.buildRuns.update(r.id, { state: 'done' });
    assert.strictEqual(await repos.buildRuns.liveForOrigin('routine:7731:%'), null, 'ended');
  },

  'byOrigin: both runs of a second-opinion pair, oldest first': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert({ ...mk('pair a'), origin: 'second-opinion:ab12cd:a' });
    const b = await repos.buildRuns.insert({ ...mk('pair b'), origin: 'second-opinion:ab12cd:b' });
    await repos.buildRuns.insert({ ...mk('other pair'), origin: 'second-opinion:ab12ce:a' });
    assert.deepStrictEqual((await repos.buildRuns.byOrigin('second-opinion:ab12cd:%')).map((x) => x.id), [a.id, b.id]);
    assert.deepStrictEqual(await repos.buildRuns.byOrigin('second-opinion:ffffff:%'), []);
  },

  'recentSecondOpinion: only second-opinion runs, newest first': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert({ ...mk('recent a'), origin: 'second-opinion:ab12cf:a' });
    const b = await repos.buildRuns.insert({ ...mk('recent b'), origin: 'second-opinion:ab12cf:b' });
    await repos.buildRuns.insert({ ...mk('not a pair'), origin: 'routine:1:x' });
    const recent = await repos.buildRuns.recentSecondOpinion(50);
    assert.ok(recent.every((x) => /^second-opinion:/.test(x.origin)));
    assert.deepStrictEqual(recent.filter((x) => [a.id, b.id].includes(x.id)).map((x) => x.id), [b.id, a.id]);
  },

  'list: newest first, live filter': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert(mk('a'));
    const b = await repos.buildRuns.insert(mk('b'));
    await repos.buildRuns.update(a.id, { state: 'done' });
    const all = await repos.buildRuns.list({ limit: 10 });
    assert.deepStrictEqual(all.slice(0, 2).map((x) => x.id), [b.id, a.id]);
    const live = await repos.buildRuns.list({ live: true });
    assert.ok(live.every((x) => ['starting', 'running', 'waiting'].includes(x.state)));
  },

  'count: all runs, or the live ones': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert(mk('c'));
    assert.ok(await repos.buildRuns.count() >= 1);
    assert.ok(await repos.buildRuns.count({ live: true }) >= 1);
    await repos.buildRuns.update(a.id, { state: 'failed' });
  },

  'addMsg: appends a note; an ask opens': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('msgs'));
    await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'note', body: 'hello' });
    const ask = await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'ask', body: 'which?' });
    assert.ok((await repos.buildRuns.openAsks()).some((m) => m.id === ask.id));
  },

  'answer: stores the answer once': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('ans'));
    const ask = await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'ask', body: 'which?' });
    assert.strictEqual(await repos.buildRuns.answer(ask.id, 'the first'), 1);
    assert.strictEqual(await repos.buildRuns.answer(ask.id, 'again'), 0);
    const back = await repos.buildRuns.msgById(ask.id);
    assert.deepStrictEqual([back.answer, typeof back.answered_at], ['the first', 'string']);
    assert.ok(!(await repos.buildRuns.openAsks()).some((m) => m.id === ask.id));
  },

  'msgById: the message, or null': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('m1'));
    const m = await repos.buildRuns.addMsg({ runId: r.id, dir: 'jarvis', kind: 'send', body: 'hi' });
    assert.strictEqual((await repos.buildRuns.msgById(m.id)).body, 'hi');
    assert.strictEqual(await repos.buildRuns.msgById(999999), null);
  },

  'msgs: one run, oldest first': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('m2'));
    await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'note', body: 'a' });
    await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'ask', body: 'b' });
    assert.deepStrictEqual((await repos.buildRuns.msgs(r.id)).map((m) => m.kind), ['note', 'ask']);
  },

  'msgsFor: several runs at once; none gives none': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('m3'));
    await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'note', body: 'a' });
    assert.strictEqual((await repos.buildRuns.msgsFor([r.id])).length, 1);
    assert.deepStrictEqual(await repos.buildRuns.msgsFor([]), []);
  },

  'forCards: the runs of several cards, oldest first; none gives none': async ({ repos, assert }) => {
    const x = await repos.buildRuns.insert({ ...mk('c1'), commitmentId: null });
    assert.deepStrictEqual(await repos.buildRuns.forCards([]), []);
    assert.deepStrictEqual(await repos.buildRuns.forCards([999999]), []);
    assert.ok(x.id);
  },

  'loopChain: a Loop\'s attempts (insert keeps loop fields), oldest first; open runs are listed and keep the card': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert({ ...mk('loop a'), commitmentId: 4250, loopGate: 'code', loopRetries: 2 });
    assert.deepStrictEqual([a.loop_gate, Number(a.loop_retries), Number(a.attempt), a.loop_id, a.prev_run_id], ['code', 2, 1, null, null]);
    await repos.buildRuns.update(a.id, { state: 'verifying', done_report: '{"kind":"code"}', gate_result: '{"verdict":"pending"}' });
    assert.strictEqual((await repos.buildRuns.liveForCommitment(4250)).id, a.id, 'a verifying run still holds its card');
    assert.ok((await repos.buildRuns.list({ open: true, limit: 50 })).some((x) => x.id === a.id));
    assert.ok(!(await repos.buildRuns.list({ live: true, limit: 50 })).some((x) => x.id === a.id), 'verifying is not live (no idle or cap checks)');
    assert.ok(await repos.buildRuns.count({ open: true }) >= 1);
    await repos.buildRuns.update(a.id, { state: 'failed' });
    const b = await repos.buildRuns.insert({ ...mk('loop b'), commitmentId: 4250, loopId: a.id, attempt: 2, prevRunId: a.id });
    await repos.buildRuns.insert(mk('not in the loop'));
    assert.deepStrictEqual((await repos.buildRuns.loopChain(a.id)).map((x) => [x.id, Number(x.attempt)]), [[a.id, 1], [b.id, 2]]);
    assert.deepStrictEqual(await repos.buildRuns.loopChain(999999), []);
  },

  'forEvals: runs started since a time, newest first, with the Loop columns and without the track': async ({ repos, assert }) => {
    const a = await repos.buildRuns.insert({ ...mk('evals a'), profile: 'feature', loopGate: 'code' });
    await repos.buildRuns.update(a.id, { gate_result: '{"verdict":"pass"}', track: '{"agents":[]}' });
    const rows = await repos.buildRuns.forEvals('2000-01-01T00:00:00Z');
    const x = rows.find((r) => r.id === a.id);
    assert.ok(x);
    assert.deepStrictEqual([x.profile, x.gate_result, x.loop_gate, x.track], ['feature', '{"verdict":"pass"}', 'code', undefined]);
    assert.ok(rows.every((r, i) => i === 0 || Number(rows[i - 1].id) > Number(r.id)), 'newest first');
    assert.deepStrictEqual(await repos.buildRuns.forEvals('2999-01-01T00:00:00Z'), []);
  },

  'children: the direct children of a run (D42; insert keeps the tree fields), oldest first; tree: the whole tree': async ({ repos, assert }) => {
    const root = await repos.buildRuns.insert(mk('tree root'));
    assert.deepStrictEqual([Number(root.depth), root.parent_run_id, root.root_run_id], [0, null, null]);
    const kid = await repos.buildRuns.insert({ ...mk('tree kid'), parentRunId: root.id, rootRunId: root.id, depth: 1 });
    const grand = await repos.buildRuns.insert({ ...mk('tree grand'), parentRunId: kid.id, rootRunId: root.id, depth: 2 });
    await repos.buildRuns.update(root.id, { tree_cap_usd: 12.5, secret_guard: 'on' });
    assert.deepStrictEqual((await repos.buildRuns.children(root.id)).map((x) => [x.id, Number(x.depth)]), [[kid.id, 1]]);
    assert.deepStrictEqual((await repos.buildRuns.tree(root.id)).map((x) => x.id), [root.id, kid.id, grand.id]);
    const r = await repos.buildRuns.byId(root.id);
    assert.deepStrictEqual([Number(r.tree_cap_usd), r.secret_guard], [12.5, 'on']);
    assert.deepStrictEqual(await repos.buildRuns.children(999999), []);
  },

  'tree: a root with nothing under it is itself': async ({ repos, assert }) => {
    const solo = await repos.buildRuns.insert(mk('tree solo'));
    assert.deepStrictEqual((await repos.buildRuns.tree(solo.id)).map((x) => x.id), [solo.id]);
  },

  'openAsks: unanswered asks only': async ({ repos, assert }) => {
    const r = await repos.buildRuns.insert(mk('m4'));
    const ask = await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'ask', body: 'q' });
    assert.ok((await repos.buildRuns.openAsks()).some((m) => m.id === ask.id));
    const blocker = await repos.buildRuns.addMsg({ runId: r.id, dir: 'agent', kind: 'blocked', body: 'need the API key' });
    assert.ok((await repos.buildRuns.openAsks()).some((m) => m.id === blocker.id), 'a Loop blocker is open like an ask');
  },
};
