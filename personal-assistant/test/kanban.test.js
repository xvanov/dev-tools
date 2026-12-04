'use strict';

// Plan's kanban on the page (src/dashboard/kanban.client.js): the columns in order, each card in exactly
// one, the filter, the Backlog and waiting order, reading blocker ids; served, wired into the page, and text only.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const K = require('../src/dashboard/kanban.client.js');

assert.deepStrictEqual(K.COLUMNS.map((c) => c.key), ['inbox', 'doing', 'blocked', 'on_me', 'waiting', 'done']);
assert.deepStrictEqual(K.COLUMNS.map((c) => c.title), ['Backlog', 'In progress', 'Blocked', 'Blocked — on me', 'Blocked — waiting on others', 'Done']);
assert.deepStrictEqual(K.COLUMNS.map((c) => c.title), K.COLUMNS.map((c) => require('../src/commitments/lanes.ts').TITLES[c.key]), "the page's titles are the server's");
for (const c of K.COLUMNS) assert.ok(c.hint, `${c.key} says what it holds`);
// The page's columns are the server's (src/commitments/lanes.ts).
assert.deepStrictEqual(K.COLUMNS.map((c) => c.key), [...require('../src/commitments/lanes.ts').LANES]);

const cards = [
  { id: '1', summary: 'Write the brief', lane: 'inbox', project: 'raven' },
  { id: '2', summary: 'Fix login', lane: 'doing', project: 'erp' },
  { id: '3', summary: 'Contract review', lane: 'waiting', placement: { waiting_on: 'ACME legal' }, wait: { days: 2, follow_up_due: false } },
  { id: '4', summary: 'Vendor quote', lane: 'waiting', who: 'Priya', wait: { days: 9, follow_up_due: false } },
  { id: '5', summary: 'NDA', lane: 'waiting', placement: { waiting_on: 'Contoso' }, wait: { days: 1, follow_up_due: true } },
  { id: 'p7', standalone: true, lane: 'on_me', asks: [{ title: 'Which repo?', project: 'erp' }] },
  { id: '8', summary: 'Odd one', lane: 'nowhere' },
  { id: '10', summary: 'Due friday', lane: 'inbox', lane_ready: true, due_at: '2026-12-05T17:00:00Z' },
  { id: '11', summary: 'Overdue', lane: 'inbox', lane_ready: true, due_at: '2026-12-01T17:00:00Z' },
  { id: '12', summary: 'Needs the API', lane: 'blocked', waits_on: [{ id: 2, summary: 'Fix login', status: 'open' }] },
  { id: '13', summary: 'Was in Next', lane: 'next' },
];
const closed = [{ id: '9', summary: 'Shipped the thing', status: 'done' }];

{
  const g = K.group(cards, closed);
  const ids = Object.fromEntries(g.map((c) => [c.key, c.cards.map((x) => x.id)]));
  assert.deepStrictEqual(ids, { inbox: ['11', '10', '1', '8', '13'], doing: ['2'], blocked: ['12'], on_me: ['p7'], waiting: ['5', '4', '3'], done: ['9'] },
    'each card once; an unknown column (or the old Next) falls to Backlog; Backlog: ready first, soonest due first; waiting: follow-up due first, then longest waiting');
  assert.strictEqual(g[5].cards[0].lane, 'done');
  assert.strictEqual(g[5].cards[0].closed, true);
  assert.deepStrictEqual(cards.map((c) => c.lane).slice(0, 3), ['inbox', 'doing', 'waiting'], 'the input is not changed');
}
{
  const ids = (f) => K.group(cards, closed, f).flatMap((c) => c.cards.map((x) => x.id));
  assert.deepStrictEqual(ids({ q: 'acme' }), ['3'], 'what it waits on is searchable');
  assert.deepStrictEqual(ids({ q: 'priya quote' }), ['4'], 'every word');
  assert.deepStrictEqual(ids({ q: '#2' }), ['2'], 'by id');
  assert.deepStrictEqual(ids({ q: 'which repo' }), ['p7'], 'a standalone ask by its title');
  assert.deepStrictEqual(ids({ project: 'erp' }), ['2', 'p7'], "a standalone ask by its ask's project");
  assert.deepStrictEqual(ids({ project: '-' }), ['11', '10', '8', '13', '12', '5', '4', '3', '9'], 'No project');
  assert.deepStrictEqual(ids({ q: 'fix login' }), ['2', '12'], 'what a Blocked card waits on is searchable');
  assert.deepStrictEqual(ids({}).length, cards.length + closed.length);
}

// The ids a move into Blocked reads: typed and picked, once each.
assert.deepStrictEqual(K.blockerIds('12, #15 x 0', ['15', '20']), [12, 15, 20]);
assert.deepStrictEqual(K.blockerIds('', []), []);

// Served, loaded by Plan, no HTML sink.
{
  const dash = path.join(__dirname, '..', 'src', 'dashboard');
  const src = fs.readFileSync(path.join(dash, 'kanban.client.js'), 'utf8');
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, 'no HTML sink');
  const html = fs.readFileSync(path.join(dash, 'index.html'), 'utf8');
  assert.match(html, /<script src="kanban\.js"><\/script>/);
  assert.match(html, /id="kb" data-menu-fixed/);
  const server = fs.readFileSync(path.join(dash, 'server.ts'), 'utf8');
  assert.match(server, /path: '\/kanban\.js', handle: file\('kanban\.client\.js', JS\)/);
}

console.log('kanban: ok');
