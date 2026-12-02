'use strict';

// Contract: src/repo/cardLanes.ts (see test/repoContract.test.js). The same on Postgres and SQLite: this is
// also what proves sql/054 and sql-sqlite/026 create card_lane.

module.exports = {
  'set: places a card, and a second set replaces every field': async ({ repos, seed, assert }) => {
    const id = await seed.commitment({ summary: 'contract lane card' });
    const a = await repos.cardLanes.set(id, { lane: 'waiting', waitingOn: 'ACME legal', followUpAt: '2026-12-10T09:00:00.000Z', setBy: 'you', at: '2026-12-02T10:00:00.000Z' });
    assert.deepStrictEqual([Number(a.commitment_id), a.lane, a.waiting_on, a.follow_up_at, a.need, a.set_by, a.set_at],
      [id, 'waiting', 'ACME legal', '2026-12-10T09:00:00.000Z', null, 'you', '2026-12-02T10:00:00.000Z']);
    const b = await repos.cardLanes.set(id, { lane: 'on_me', need: 'pick a vendor', setBy: 'chat' });
    assert.deepStrictEqual([b.lane, b.waiting_on, b.follow_up_at, b.need, b.set_by], ['on_me', null, null, 'pick a vendor', 'chat']);
    assert.ok(b.set_at > '2026-12-02T10:00:00.000Z');
  },

  'get: the row, or null': async ({ repos, seed, assert }) => {
    const id = await seed.commitment({ summary: 'contract lane get' });
    assert.strictEqual(await repos.cardLanes.get(id), null);
    await repos.cardLanes.set(id, { lane: 'next', setBy: 'you' });
    assert.strictEqual((await repos.cardLanes.get(id)).lane, 'next');
  },

  'forCards: only the cards asked for, none for an empty list': async ({ repos, seed, assert }) => {
    const a = await seed.commitment({ summary: 'contract lane a' });
    const b = await seed.commitment({ summary: 'contract lane b' });
    const c = await seed.commitment({ summary: 'contract lane c' });
    await repos.cardLanes.set(a, { lane: 'doing', setBy: 'you' });
    await repos.cardLanes.set(c, { lane: 'inbox', setBy: 'you' });
    const rows = await repos.cardLanes.forCards([a, b, String(a)]);
    assert.deepStrictEqual(rows.map((r) => [Number(r.commitment_id), r.lane]), [[a, 'doing']]);
    assert.deepStrictEqual(await repos.cardLanes.forCards([]), []);
  },

  'clear: forgets the placement (1), and again finds nothing (0)': async ({ repos, seed, assert }) => {
    const id = await seed.commitment({ summary: 'contract lane clear' });
    await repos.cardLanes.set(id, { lane: 'waiting', waitingOn: 'Sam', setBy: 'you' });
    assert.strictEqual(await repos.cardLanes.clear(id), 1);
    assert.strictEqual(await repos.cardLanes.get(id), null);
    assert.strictEqual(await repos.cardLanes.clear(id), 0);
  },
};
