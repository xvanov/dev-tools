'use strict';

// Contract: src/repo/runSessions.ts (see test/repoContract.test.js). The same on Postgres and SQLite: this is
// also what proves sql/052 and sql-sqlite/024 create run_session_match.

module.exports = {
  'seen: creates the row on the first sighting, then refreshes it (agent session and last line kept when unknown)': async ({ repos, assert, uniq }) => {
    const id = uniq('s');
    assert.strictEqual(await repos.runSessions.one('m1', id), null);
    await repos.runSessions.seen('m1', id, { harness: 'claude', title: 't1', cwd: '/a', agentSession: 'u1', lastAt: 'L1' });
    const a = await repos.runSessions.one('m1', id);
    assert.deepStrictEqual([a.harness, a.title, a.cwd, a.agent_session, a.last_at, a.manual, a.auto_verdict], ['claude', 't1', '/a', 'u1', 'L1', null, null]);
    await repos.runSessions.seen('m1', id, { harness: 'claude', title: 't2', cwd: '/b' });
    const b = await repos.runSessions.one('m1', id);
    assert.deepStrictEqual([b.title, b.cwd, b.agent_session, b.last_at, b.first_seen_at], ['t2', '/b', 'u1', 'L1', a.first_seen_at]);
    assert.ok(b.last_seen_at >= a.last_seen_at);
  },

  'setAuto: stores the automatic verdict (forSessions reads it back)': async ({ repos, assert, uniq }) => {
    const id = uniq('s');
    await repos.runSessions.seen('m2', id, { harness: 'opencode' });
    await repos.runSessions.setAuto('m2', id, { cardId: 12, verdict: 'planned', source: 'model', confidence: 0.8, reason: 'same task', model: 'azure/pa', hash: 'h1' });
    const r = await repos.runSessions.one('m2', id);
    assert.deepStrictEqual([Number(r.auto_card_id), r.auto_verdict, r.auto_source, Number(r.auto_confidence), r.auto_reason, r.auto_model, r.auto_hash], [12, 'planned', 'model', 0.8, 'same task', 'azure/pa', 'h1']);
    assert.ok(r.auto_at);
    const other = uniq('s');
    await repos.runSessions.seen('m3', other, {});
    const rows = await repos.runSessions.forSessions([{ machine: 'm2', id }, { machine: 'm3', id: other }, { machine: 'm2', id: other }]);
    assert.deepStrictEqual(rows.map((x) => `${x.machine}/${x.session_id}`).sort(), [`m2/${id}`, `m3/${other}`]);
    assert.deepStrictEqual(await repos.runSessions.forSessions([]), []);
  },

  'setManual: a correction on a new or existing row, cleared with null': async ({ repos, assert, uniq }) => {
    const id = uniq('s');
    const a = await repos.runSessions.setManual('m4', id, 'card', 7);
    assert.deepStrictEqual([a.manual, Number(a.manual_card_id), Boolean(a.manual_at), Boolean(a.first_seen_at)], ['card', 7, true, true]);
    const b = await repos.runSessions.setManual('m4', id, 'unplanned', 7);
    assert.deepStrictEqual([b.manual, b.manual_card_id], ['unplanned', null]);
    const c = await repos.runSessions.setManual('m4', id, null, null);
    assert.deepStrictEqual([c.manual, c.manual_card_id, c.manual_at], [null, null, null]);
  },

  'prune: forgets sessions by their last sighting (seenSince agrees)': async ({ repos, db, assert, uniq }) => {
    const old = uniq('s');
    const fresh = uniq('s');
    await repos.runSessions.seen('m5', old, {});
    await repos.runSessions.seen('m5', fresh, {});
    await db.query('update run_session_match set last_seen_at = $1 where machine = $2 and session_id = $3', ['2000-01-01T00:00:00.000Z', 'm5', old]);
    const since = (await repos.runSessions.seenSince('2001-01-01T00:00:00.000Z')).filter((r) => r.machine === 'm5').map((r) => r.session_id);
    assert.deepStrictEqual(since, [fresh]);
    assert.ok((await repos.runSessions.prune('2001-01-01T00:00:00.000Z')) >= 1);
    assert.strictEqual(await repos.runSessions.one('m5', old), null);
    assert.ok(await repos.runSessions.one('m5', fresh));
  },

  'openCards: mine, open or dispatched; cards gives any by id with its status': async ({ repos, seed, assert }) => {
    const mine = await seed.commitment({ summary: 'contract open card' });
    const theirs = await seed.commitment({ summary: 'contract their card', direction: 'owed_to_me' });
    const done = await seed.commitment({ summary: 'contract done card', status: 'done' });
    const open = (await repos.runSessions.openCards(500)).map((c) => Number(c.id));
    assert.ok(open.includes(mine) && !open.includes(theirs) && !open.includes(done));
    const got = await repos.runSessions.cards([mine, done]);
    assert.deepStrictEqual(got.map((c) => [Number(c.id), c.status]).sort((a, b) => a[0] - b[0]), [[mine, 'open'], [done, 'done']]);
    assert.deepStrictEqual(await repos.runSessions.cards([]), []);
  },

  'one: the row, or null': async ({ repos, assert, uniq }) => {
    const id = uniq('s');
    assert.strictEqual(await repos.runSessions.one('m6', id), null);
    await repos.runSessions.seen('m6', id, { title: 'x' });
    assert.strictEqual((await repos.runSessions.one('m6', id)).title, 'x');
  },

  'forSessions: only the sessions asked for, none for an empty list': async ({ repos, assert, uniq }) => {
    const a = uniq('s');
    await repos.runSessions.seen('m7', a, {});
    assert.deepStrictEqual((await repos.runSessions.forSessions([{ machine: 'm7', id: a }, { machine: 'm8', id: a }])).map((r) => r.machine), ['m7']);
    assert.deepStrictEqual(await repos.runSessions.forSessions([]), []);
  },

  'seenSince: rows seen since a time': async ({ repos, assert, uniq }) => {
    const a = uniq('s');
    await repos.runSessions.seen('m9', a, {});
    assert.ok((await repos.runSessions.seenSince('2001-01-01T00:00:00.000Z')).some((r) => r.session_id === a));
    assert.ok(!(await repos.runSessions.seenSince('2999-01-01T00:00:00.000Z')).some((r) => r.session_id === a));
  },

  'cards: titles and status by id': async ({ repos, seed, assert }) => {
    const c = await seed.commitment({ summary: 'contract titled card' });
    assert.deepStrictEqual((await repos.runSessions.cards([c])).map((x) => [x.summary, x.status]), [['contract titled card', 'open']]);
  },

  'buildWorktrees: Build runs with a folder and a card': async ({ repos, seed, assert }) => {
    const card = await seed.commitment({ summary: 'contract worktree card' });
    const r = await repos.buildRuns.insert({ commitmentId: card, task: 't', model: 'sonnet', costCapUsd: 5, wallCapMin: 60 });
    await repos.buildRuns.update(r.id, { cwd: '/w/build-contract' });
    const rows = await repos.runSessions.buildWorktrees();
    assert.ok(rows.some((x) => x.cwd === '/w/build-contract' && Number(x.commitment_id) === card));
  },
};
