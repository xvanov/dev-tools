'use strict';

// The morning focus (src/notify/focus.ts, PLAN.md D48). The rules, pure; then a week of mornings on a real
// SQLite store with the model, the board and the drafts stubbed: shown twice and ignored → asked once →
// closed; and the ways a card must NOT be closed (touched, answered, the owner away). Names are invented.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-focus-'));
process.env.PA_DATA_DIR = dir;
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_focus.sqlite');
process.env.PA_FOCUS = '1';

const F = require('../src/notify/focus.ts');
const { available } = require('../src/db/sqlite.ts');

const L = (d, h = 9, m = 1) => new Date(2026, 10, d, h, m); // November 2026: the 2nd is a Monday
const card = (id, o = {}) => ({ id, status: 'open', direction: 'owed_by_me', summary: `Approve the vendor contract number ${id}`, detail: null, context: 'Ysolde cannot start the rollout without it.', confidence: 1, occurred_at: L(1).toISOString(), lane: 'on_me', links: [], run_sessions: [], ...o });

function pure() {
  const now = L(2);
  const ids = (cards, o) => F.candidates(cards, { now, ...o }).map((c) => c.id);
  assert.deepStrictEqual(ids([card(1), card(2, { lane: 'doing' }), card(3, { run_sessions: [{}] }), card(4, { settled: {} }), card(5, { confidence: 0.3 }), card(6, { status: 'dispatched' }), card(7, { standalone: true }), card(8, { lane: 'blocked' })]), [1]);
  assert.deepStrictEqual(ids([card(1), card(2)], { skip: new Set([1]) }), [2]);

  const cards = [card(1), card(2, { direction: 'owed_to_me', who: 'Ysolde' }), card(3), card(4), card(5)];
  const item = (n, o = {}) => ({ todo: `T${n}`, kind: 'decide', action: 'Approve it', why: 'blocked', quote: 'cannot start the rollout', ...o });
  const kept = (items) => F.parsePicks({ items }, cards).map((p) => p.card.id);
  assert.deepStrictEqual(kept([item(1), item(1), item(9), item(3)]), [1, 3], 'once each, real cards only');
  assert.deepStrictEqual(kept([item(1, { quote: 'the client will cancel tomorrow' }), item(3, { quote: '' })]), [], 'a reason that is not in the card is not shown');
  assert.deepStrictEqual(kept([item(1, { kind: 'chase' }), item(2, { kind: 'reply' })]), [], 'never the wrong direction');
  assert.deepStrictEqual(kept([item(2, { kind: 'chase' })]), [2]);
  assert.deepStrictEqual(kept([1, 3, 4, 5].map((n) => item(n))), [1, 3, 4], 'three at most');
  assert.deepStrictEqual(F.parsePicks(null, cards), []);

  const h = [{ at: L(2), picks: [1, 2], asked: [] }, { at: L(3), picks: [1], asked: [] }, { at: L(4), picks: [1], asked: [] }];
  assert.strictEqual(F.ignoredCounts(h, [true, false, true]).get(1).n, 2, 'a day away does not count');
  assert.strictEqual(+F.ignoredCounts(h, [true, false, true]).get(1).since, +L(2));

  const text = F.render({ base: 'http://x/', picks: [{ card: card(1, { links: [{ url: 'https://src' }] }), kind: 'decide', action: 'Approve the contract', why: 'Ysolde waits', goal: null, ready: null }], stale: [card(2)], held: 4 });
  assert.strictEqual(text.title, 'Today: 2 things only you can do');
  assert.deepStrictEqual(text.body.split('\n').slice(0, 2), ['1. Approve the contract', '2. Drop, delegated or keep? Approve the vendor contract number 2']);
  assert.match(text.body, /Source: https:\/\/src\nCard: http:\/\/x\/#card-1/);
  assert.match(text.body, /4 other notices/);
  assert.ok(F.isWeekend(L(7)) && !F.isWeekend(L(6)));
}

async function week() {
  if (!available()) {
    if (process.env.CI) throw new Error('the SQLite driver is not installed in CI');
    return console.log('SKIP focus store: no SQLite driver');
  }
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, '..', 'src', rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const db = require('../src/db');
  await db.sqliteBackend().migrate();
  const add = async (n) => {
    const item = await db.one(`insert into source_item (source, external_id, occurred_at, raw, content_hash) values ('t', $1, $2, '{}', $1) returning id`, [`x${n}`, L(1).toISOString()]);
    return Number((await db.one(`insert into commitment (source_item_id, direction, summary, status, extracted_by) values ($1, 'owed_by_me', $2, 'open', 't') returning id`, [item.id, `Approve the vendor contract number ${n}`])).id);
  };
  const [ignored, touched, keep] = [await add(1), await add(2), await add(3)];
  let model = 'ok';
  let calls = 0;
  const sent = [];
  const board = async () => ({ onMe: await Promise.all((await db.rows('select id, status from commitment order by id')).map((r) => card(Number(r.id), { status: r.status }))) });
  stub('commitments/lanes.ts', { boardNow: board });
  stub('ingest/health.ts', { blind: () => [], async sources() { return []; } });
  stub('notify/notify.ts', { dashboardUrl: () => 'http://x/', async notify(n) { sent.push(n); } });
  stub('llm.ts', {
    async complete({ prompt }) { calls++; if (model !== 'ok') throw new Error('no model'); return (prompt.match(/^T\d+/gm) || []).join(','); },
    extractJson: (s) => ({ items: s.split(',').filter(Boolean).map((todo) => ({ todo, kind: 'decide', action: `Approve ${todo}`, why: 'w', quote: 'cannot start the rollout' })) }),
  });
  const work = (d) => db.query(`insert into source_item (source, external_id, occurred_at, raw, content_hash) values ('claude_session', $1, $2, '{}', $1)`, [`s${d}`, L(d, 11).toISOString()]);
  // The slot's row is written "now"; put it on the day the test plays.
  const morning = async (d) => {
    const r = await F.runDue({ now: L(d) });
    if (r) await db.query('update digest set created_at = $1 where id = $2', [L(d).toISOString(), r.id]);
    return r;
  };
  const status = async (id) => (await db.one('select status from commitment where id = $1', [id])).status;

  assert.strictEqual(await F.runDue({ now: L(1) }), null, 'Sunday');
  assert.strictEqual(await F.runDue({ now: L(2, 7) }), null, 'before nine');
  assert.strictEqual((await morning(2)).count, 3);
  assert.strictEqual(await F.runDue({ now: L(2, 10) }), null, 'once a day');
  assert.match(sent[0].title, /^Today: 3 things/);
  await work(2);
  await db.query('update commitment set touched_at = $1 where id = $2', [L(3, 15).toISOString(), touched]);
  await morning(3); // and the owner is away on the 3rd
  assert.strictEqual((await morning(4)).count, 3, 'shown on two mornings, at work on one: not asked yet');
  await work(4);

  const asked = await morning(5);
  assert.match(asked.body, /Drop, delegated or keep\? Approve the vendor contract number 1/);
  const open = await db.rows(`select id, commitment_id from proposal where status = 'pending' order by id`);
  assert.deepStrictEqual(open.map((p) => Number(p.commitment_id)), [ignored, keep], 'the touched one is not asked about');
  const P = require('../src/proposals');
  assert.match((await P.decide(Number(open[1].id), { accept: true, answer: 'keep' })).result, /kept/);

  // Away on the 5th: nothing closes on the 6th. At work on the 6th: closed on Monday.
  await morning(6);
  assert.strictEqual(await status(ignored), 'open', 'no answer on a day away closes nothing');
  await work(6);
  const end = await morning(9);
  assert.match(end.body, /Closed, no answer: #\d+ Approve the vendor contract number 1/);
  assert.deepStrictEqual([await status(ignored), await status(touched), await status(keep)], ['dropped', 'open', 'open']);
  const t = await db.one(`select id, actor from ledger_transition where commitment_id = $1 order by id desc limit 1`, [ignored]);
  assert.strictEqual(t.actor, 'focus', 'through the ledger, so it can be undone');

  // Undone: it must not be closed again the next morning.
  await require('../src/ledger').undo(Number(t.id));
  assert.strictEqual(await status(ignored), 'open');
  await work(9);

  // Sending the message it drafted is not ignoring the card.
  const before = (await db.one('select touched_at from commitment where id = $1', [keep])).touched_at;
  const d = await db.one(`insert into draft (channel, body, commitment_id) values ('teams', 'hi', $1) returning id`, [keep]);
  await require('../src/draft').markSent(Number(d.id));
  const after = (await db.one('select touched_at from commitment where id = $1', [keep])).touched_at;
  assert.ok(after && String(after) !== String(before));

  // The model is down: the slot stays free, and the next tick does not hammer it.
  model = 'down';
  calls = 0;
  assert.strictEqual(await F.runDue({ now: L(10) }), null);
  assert.strictEqual(await F.runDue({ now: L(10, 9, 2) }), null);
  assert.strictEqual(calls, 1);
  model = 'ok';
  assert.ok(await F.runDue({ now: L(10, 9, 12) }), 'ten minutes later it is said');
  assert.strictEqual(await status(ignored), 'open', 'an undone close stays undone');
}

(async () => {
  pure();
  await week();
  console.log('focus: ok');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
