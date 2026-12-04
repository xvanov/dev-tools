'use strict';

// Plan's kanban columns (src/commitments/lanes.ts): the automatic column of a card, where the owner's
// move wins and where a newer fact overrides it, the waiting info, reading a move, the Blocked column
// (blocker ids, loops, release back to Backlog). Pure.

const assert = require('assert');
const L = require('../src/commitments/lanes.ts');
const { build } = require('../src/dashboard/board.ts');

const now = Date.parse('2026-12-02T12:00:00Z');
const H = (h) => new Date(now + h * 3600_000).toISOString(); // h hours from now (negative: ago)
const card = (o = {}) => ({ id: '1', summary: 'a task', direction: 'owed_by_me', status: 'open', asks: [], blockers: [], unblocked: [], ...o });
const auto = (o) => L.autoLane(card(o), { now });

// ---------------------------------------------------------------- automatic ----
assert.deepStrictEqual(L.LANES, ['inbox', 'doing', 'blocked', 'on_me', 'waiting', 'done'], 'Backlog, In progress, Blocked, on me, waiting, Done (D43)');
assert.deepStrictEqual(L.LANES.map((k) => L.TITLES[k]), ['Backlog', 'In progress', 'Blocked', 'Blocked — on me', 'Blocked — waiting on others', 'Done']);
assert.deepStrictEqual(auto({}), { lane: 'inbox', why: 'not started', at: null });
// What used to go to Next is Backlog, marked ready (the top of the column).
assert.deepStrictEqual(auto({ due_at: H(30) }), { lane: 'inbox', why: 'due soon', at: null, ready: true }, 'due within two days');
assert.strictEqual(auto({ due_at: H(-5) }).why, 'overdue');
assert.deepStrictEqual(auto({ due_at: H(24 * 5) }), { lane: 'inbox', why: 'not started', at: null }, 'due later: Backlog, not ready');
assert.deepStrictEqual([auto({ asks: [{ id: 1, kind: 'dispatch' }] }).lane, auto({ asks: [{ id: 1, kind: 'dispatch' }] }).ready], ['inbox', true], 'a session prepared to start');
assert.deepStrictEqual([auto({ unblocked: [{ blocker_id: 9 }] }).lane, auto({ unblocked: [{ blocker_id: 9 }] }).ready], ['inbox', true]);
// The words for the old Next column still work, and mean Backlog; blocked is the new column.
for (const w of ['next', 'ready', 'todo', 'backlog', 'inbox', 'Next']) assert.strictEqual(L.lane(w), 'inbox', w);
assert.strictEqual(L.lane('blocked'), 'blocked');
assert.strictEqual(L.lane('on-me'), 'on_me');
assert.deepStrictEqual(L.cardIds('#12, 15 15;x 0 -3 7'), [12, 15, 7]);
assert.deepStrictEqual(L.cardIds([12, '15']), [12, 15]);
assert.deepStrictEqual(L.cardIds(null), []);

const run = (state, o = {}) => ({ run: 42, state, started_at: H(-2), ended_at: null, waiting_since: null, ...o });
assert.deepStrictEqual(auto({ build: run('running') }), { lane: 'doing', why: 'Build run #42 is working', at: H(-2) });
assert.strictEqual(auto({ build: run('idle') }).lane, 'doing');
assert.strictEqual(auto({ build: run('starting') }).lane, 'doing');
assert.deepStrictEqual([auto({ build: run('verifying') }).lane, auto({ build: run('verifying') }).why], ['doing', 'Build run #42 is being checked'], 'the Loop checks a run that reported done');
assert.deepStrictEqual(auto({ build: run('waiting', { waiting_since: H(-1) }) }), { lane: 'on_me', why: 'Build run #42 asks you', at: H(-1) });
assert.deepStrictEqual(auto({ build: run('blocked', { waiting_since: H(-1) }) }), { lane: 'on_me', why: 'Build run #42 is blocked on you', at: H(-1) }, "the Loop's blocked state (pa run blocked) needs the owner");
assert.strictEqual(auto({ status: 'dispatched', build: run('failed', { ended_at: H(-1) }) }).lane, 'on_me');
assert.strictEqual(auto({ status: 'dispatched', build: run('done', { ended_at: H(-1) }) }).why, 'Build run #42 finished: review and land or close');
assert.strictEqual(auto({ status: 'open', build: run('stopped', { ended_at: H(-1) }) }).lane, 'inbox', 'a dropped run put the card back: no longer the run\'s');
assert.strictEqual(auto({ status: 'dispatched' }).lane, 'doing', 'an older run (no Build summary)');
assert.deepStrictEqual(auto({ run_sessions: [{ since: H(-3) }, { since: H(-1) }] }), { lane: 'doing', why: '2 Run sessions work on it', at: H(-1) });

assert.strictEqual(auto({ asks: [{ id: 2, kind: 'question', created_at: H(-1) }] }).lane, 'on_me');
assert.strictEqual(auto({ settled: { id: 3, created_at: H(-1) } }).why, 'looks done — confirm?');
const person = { id: 7, who: 'Drew', owedBy: { kind: 'person' }, block: { judged_at: H(-4) } };
const setup = { id: 8, who: null, owedBy: { kind: 'system' }, block: { judged_at: H(-4) } };
assert.deepStrictEqual(auto({ blockers: [person, setup] }), { lane: 'waiting', why: 'waiting on Drew', at: H(-4) });
assert.deepStrictEqual(auto({ blockers: [setup] }), { lane: 'on_me', why: 'a step only you can do', at: H(-4) });
assert.strictEqual(auto({ direction: 'owed_to_me', waitingOn: true, who: 'ACME', owedBy: { kind: 'person', flag: 'waiting on ACME' }, block: { judged_at: H(-9) } }).why, 'waiting on ACME');
assert.strictEqual(auto({ direction: 'owed_to_me', waitingOn: true, owedBy: { kind: 'me', flag: 'on you' } }).lane, 'on_me');
assert.strictEqual(auto({ status: 'done' }).lane, 'done');
// Order: a run that needs you beats a question, a live run beats a blocker.
assert.strictEqual(auto({ build: run('waiting'), blockers: [person] }).lane, 'on_me');
assert.strictEqual(auto({ build: run('running'), blockers: [person] }).lane, 'doing');

// ---------------------------------------------------------------- manual ----
const moved = (lane, at, o = {}) => ({ commitment_id: 1, lane, set_at: at, set_by: 'you', waiting_on: null, need: null, follow_up_at: null, ...o });
const place = (c, m) => L.place(card(c), m, { now });

// A move wins over a guess (due date) whatever the times.
assert.deepStrictEqual(place({ due_at: H(1) }, moved('inbox', H(-48))), { lane: 'inbox', by: 'you', why: 'placed by you', manual: moved('inbox', H(-48)), overridden: null, ready: true });
// A move wins over a fact that is older than the move.
assert.strictEqual(place({ build: run('running', { started_at: H(-5) }) }, moved('waiting', H(-1), { waiting_on: 'Sam' })).lane, 'waiting');
assert.strictEqual(place({ blockers: [person] }, moved('doing', H(-1))).lane, 'doing', 'the blocker was judged before the move');
// A newer fact that says another column overrides the move, and says so.
const o = place({ build: run('running', { started_at: H(-1) }) }, moved('waiting', H(-5), { waiting_on: 'Sam' }));
assert.deepStrictEqual([o.lane, o.by, o.overridden], ['doing', 'auto', 'waiting']);
assert.strictEqual(place({ build: run('waiting', { waiting_since: H(-1) }) }, moved('doing', H(-3))).lane, 'on_me', 'the run asked after the move');
// A newer fact that agrees keeps it the owner's placement (with their words).
assert.deepStrictEqual(Object.values((({ lane, by, why }) => ({ lane, by, why }))(place({ asks: [{ kind: 'question', created_at: H(-1) }] }, moved('on_me', H(-5), { need: 'pick a vendor' })))), ['on_me', 'you', 'needs: pick a vendor']);
// Closed is Done, whatever the row says.
assert.strictEqual(place({ status: 'done' }, moved('waiting', H(1), { waiting_on: 'x' })).lane, 'done');
// A row with a column it cannot hold is ignored.
assert.strictEqual(place({}, moved('done', H(-1))).by, 'auto');
assert.strictEqual(place({}, moved('waiting', H(-1), { waiting_on: 'ACME' })).why, 'waiting on ACME');
// A row from before sql/056 that still says next is Backlog, the owner's.
assert.deepStrictEqual((({ lane, by }) => [lane, by])(place({}, moved('next', H(-1)))), ['inbox', 'you']);
// A due-soon card the owner put in Backlog is still at its top.
assert.strictEqual(place({ due_at: H(3) }, moved('inbox', H(-1))).ready, true);

// ---------------------------------------------------------------- Blocked (waits on other cards) ----
{
  const blk = moved('blocked', H(-2), { blocked_by: '12,15' });
  const p1 = place({}, blk);
  assert.deepStrictEqual([p1.lane, p1.by, p1.why], ['blocked', 'you', 'waits on #12, #15']);
  // The board knows the blockers: one still open keeps it Blocked; all closed is Backlog, ready, before release writes it.
  assert.strictEqual(place({ waits_on: [{ id: 12, status: 'done' }, { id: 15, status: 'open' }] }, blk).lane, 'blocked');
  const p2 = place({ waits_on: [{ id: 12, status: 'done' }, { id: 15, status: 'dropped' }] }, blk);
  assert.deepStrictEqual([p2.lane, p2.by, p2.why, p2.ready], ['inbox', 'auto', 'unblocked: #12, #15 closed', true]);
  assert.strictEqual(place({ waits_on: [{ id: 12, status: null }] }, blk).lane, 'blocked', 'a blocker whose status is not known is not closed');
  // A newer fact still wins over a Blocked move.
  assert.strictEqual(place({ build: run('running', { started_at: H(-1) }) }, blk).lane, 'doing');
  // The row release writes: Backlog, ready, the system's, saying what unblocked it.
  const rel = moved('inbox', H(-2), { blocked_by: '12,15', set_by: L.RELEASER });
  const p3 = place({}, rel);
  assert.deepStrictEqual([p3.lane, p3.by, p3.why, p3.ready], ['inbox', 'auto', 'unblocked: #12, #15 closed', true]);
  assert.strictEqual(place({ build: run('running', { started_at: H(-1) }) }, rel).lane, 'doing', 'the released row keeps the move time: a newer run wins');

  // Reading the move.
  assert.deepStrictEqual(L.plan({ lane: 'blocked', by: '12, #15' }), { ok: true, lane: 'blocked', waitingOn: null, followUpAt: null, need: null, blockedBy: [12, 15] });
  assert.deepStrictEqual(L.plan({ lane: 'blocked', by: [7] }).blockedBy, [7]);
  assert.match(L.plan({ lane: 'blocked' }).error, /which card/);
  assert.match(L.plan({ lane: 'blocked', by: Array.from({ length: 21 }, (_, i) => i + 1) }).error, /at most 20/);
  assert.deepStrictEqual(L.plan({ lane: 'doing', by: '12' }).blockedBy, [], 'by only on blocked');
  assert.strictEqual(L.describe('blocked', { blockedBy: [12, 15] }), 'moved to Blocked: waits on #12, #15');

  // Loops: a card on itself, directly, through a chain; a blocker that is itself Blocked is fine.
  const edges = new Map([[12, [15]], [15, [20]]]);
  assert.deepStrictEqual(L.cycle(5, [5], new Map()), [5, 5]);
  assert.deepStrictEqual(L.cycle(20, [12], edges), [20, 12, 15, 20]);
  assert.strictEqual(L.cycle(5, [12], edges), null, '#5 on #12 (itself Blocked on #15): fine');
  assert.strictEqual(L.cycle(15, [12], new Map([[12, [7]], [7, [12]]])), null, 'an old loop elsewhere does not hang it');

  // Release: every blocker closed or gone; one open keeps it.
  const rows = [
    { commitment_id: 1, lane: 'blocked', blocked_by: '12,15' },
    { commitment_id: 2, lane: 'blocked', blocked_by: '12,16' },
    { commitment_id: 3, lane: 'blocked', blocked_by: '99' },
    { commitment_id: 4, lane: 'waiting', blocked_by: '12' },
  ];
  const st = new Map([[12, 'done'], [15, 'dropped'], [16, 'open']]);
  assert.deepStrictEqual(L.releasable(rows, st).map((x) => [x.row.commitment_id, x.line]),
    [[1, 'unblocked: #12 done, #15 dismissed — back to Backlog'], [3, 'unblocked: #99 gone — back to Backlog']]);
}

// ---------------------------------------------------------------- waiting info ----
{
  const w = L.waitInfo(card({}), moved('waiting', H(-24 * 3 - 1), { follow_up_at: H(-2) }), { now });
  assert.deepStrictEqual([w.days, w.follow_up_due], [3, true]);
  const w2 = L.waitInfo(card({ blockers: [person] }), null, { now });
  assert.deepStrictEqual([w2.days, w2.follow_up_due, w2.follow_up_at], [0, false, null]);
  assert.strictEqual(L.waitInfo(card({}), moved('waiting', H(-1), { follow_up_at: H(20) }), { now }).follow_up_due, false);
}

// ---------------------------------------------------------------- reading a move ----
{
  const at = new Date(now);
  assert.deepStrictEqual(L.plan({ lane: 'waiting', waiting_on: '  ACME  legal ', follow_up: '2026-12-10' }, { now: at }),
    { ok: true, lane: 'waiting', waitingOn: 'ACME legal', followUpAt: new Date('2026-12-10T09:00:00').toISOString(), need: null, blockedBy: [] });
  assert.match(L.plan({ lane: 'waiting' }).error, /waiting on whom/);
  assert.match(L.plan({ lane: 'nowhere' }).error, /unknown column/);
  assert.match(L.plan({ lane: 'next', follow_up: 'friday' }).error, /belongs to a card waiting/);
  assert.match(L.plan({ lane: 'waiting', waiting_on: 'x', follow_up: 'whenever' }).error, /cannot read the follow-up/);
  assert.ok(Date.parse(L.plan({ lane: 'waiting', waiting_on: 'x', follow_up: '3d' }, { now: at }).followUpAt) >= now + 2 * 86400_000, '3d reads as a date about three days out');
  assert.deepStrictEqual(L.plan({ column: 'In progress' }), { ok: true, lane: 'doing', waitingOn: null, followUpAt: null, need: null, blockedBy: [] });
  assert.strictEqual(L.plan({ lane: 'on-me', need: 'sign the NDA' }).need, 'sign the NDA');
  assert.strictEqual(L.plan({ lane: 'on_me', waiting_on: 'ignored' }).waitingOn, null);
  assert.strictEqual(L.plan({ lane: 'auto' }).lane, 'auto');
  assert.strictEqual(L.describe('waiting', { waitingOn: 'ACME', followUpAt: '2026-12-10T09:00:00.000Z' }), 'moved to Blocked — waiting on others: ACME (follow up 2026-12-10)');
  assert.strictEqual(L.describe('on_me', { need: 'a decision' }), 'moved to Blocked — on me: a decision');
  assert.strictEqual(L.describe('auto'), 'placed automatically again');
}

// ---------------------------------------------------------------- on the board ----
{
  const c = (id, o = {}) => ({ id: String(id), summary: `ask ${id}`, direction: 'owed_by_me', status: 'open', item_id: 2000 + id, occurred_at: H(-48), ...o });
  const b = build({
    commitments: [
      c(1),
      c(2, { build: run('running') }),
      c(3, { build: run('waiting', { waiting_since: H(-1) }) }),
      c(4, { direction: 'owed_to_me', who: 'Priya' }),
      c(5),
      c(6, { due_at: H(3) }),
      c(7),
      c(8),
    ],
    needsYou: [{ id: 70, kind: 'question', commitment_id: null, title: 'Which repo?', created_at: H(-1) }],
    blocks: [{ blocker_id: '4', verdict: 'blocks', task_id: null, judged_at: H(-30) }],
    lanes: [
      { commitment_id: 5, lane: 'waiting', waiting_on: 'Contoso', set_at: H(-50), set_by: 'you', follow_up_at: H(-1) },
      { commitment_id: 7, lane: 'blocked', blocked_by: '5,40', set_at: H(-10), set_by: 'you' },
      { commitment_id: 8, lane: 'blocked', blocked_by: '41', set_at: H(-10), set_by: 'you' },
    ],
    blockerCards: [{ id: 5, summary: 'ask 5', status: 'open' }, { id: 40, summary: 'off the board', status: 'done' }, { id: 41, summary: 'closed', status: 'dropped' }],
  }, { now });
  const at = (id) => b.onMe.find((x) => String(x.id) === String(id));
  assert.deepStrictEqual(['1', '2', '3', '4', '5', '6', '7', '8', 'p70'].map((id) => at(id).lane), ['inbox', 'doing', 'on_me', 'waiting', 'waiting', 'inbox', 'blocked', 'inbox', 'on_me']);
  assert.deepStrictEqual([at(5).lane_by, at(5).placement.waiting_on, at(5).wait.follow_up_due, at(5).wait.days], ['you', 'Contoso', true, 2]);
  assert.strictEqual(at(4).lane_why, 'waiting on Priya');
  assert.deepStrictEqual([at(6).lane_ready, at(1).lane_ready], [true, undefined], 'due soon: the top of Backlog');
  assert.deepStrictEqual(at(7).waits_on, [{ id: 5, summary: 'ask 5', status: 'open', lane: 'waiting' }, { id: 40, summary: 'off the board', status: 'done' }], 'what it waits on, with the column of one on the board');
  assert.deepStrictEqual([at(8).lane_why, at(8).lane_ready], ['unblocked: #41 closed', true], 'every blocker closed: Backlog before release runs');
  assert.deepStrictEqual(b.counts.lanes, { inbox: 3, doing: 1, blocked: 1, on_me: 2, waiting: 2, done: 0 });
  // What pages and the chat read of a card's column.
  assert.deepStrictEqual(L.laneView(at(7), null), { lane: 'blocked', title: 'Blocked', why: 'waits on #5, #40', waits_on: [{ id: 5, summary: 'ask 5', status: 'open', lane: 'waiting' }, { id: 40, summary: 'off the board', status: 'done' }] });
  assert.deepStrictEqual(L.laneView(at(5), null).waiting_on, 'Contoso');
  assert.deepStrictEqual(L.laneView(null, { lane: 'on_me', need: 'sign' }), { lane: 'on_me', title: 'Blocked — on me', why: null, need: 'sign' });
  assert.deepStrictEqual(L.laneView(null, { lane: 'blocked', blocked_by: '3' }).waits_on, [{ id: 3, summary: null, status: null }]);
  assert.strictEqual(L.laneView(null, null), null);
}

// ---------------------------------------------------------------- pa card move|block|unblock ----
{
  const { moveOptions } = require('../src/cli/task.ts');
  const { parseArgs } = require('../src/cli/parseArgs.ts');
  const p = (argv) => { const r = parseArgs(['card', ...argv]); return moveOptions(String(r.args[0]), r.args, r.flags); };
  assert.deepStrictEqual(p(['move', '12', 'waiting', '--waiting-on', 'ACME legal', '--follow-up', 'friday']).input,
    { reason: undefined, follow_up: 'friday', lane: 'waiting', waiting_on: 'ACME legal', need: undefined });
  assert.strictEqual(p(['move', '12', 'next']).input.lane, 'next');
  assert.deepStrictEqual([p(['block', '12', '--on-me', 'a decision']).input.lane, p(['block', '12', '--on-me', 'a decision']).input.need], ['on_me', 'a decision']);
  assert.strictEqual(p(['block', '12', '--on-me']).input.lane, 'on_me');
  assert.deepStrictEqual([p(['block', '12', '--waiting', 'Contoso']).input.lane, p(['block', '12', '--waiting', 'Contoso']).input.waiting_on], ['waiting', 'Contoso']);
  assert.match(p(['block', '12']).error, /--by <card ids>, --on-me or --waiting/);
  assert.deepStrictEqual(p(['move', '12', 'blocked', '--by', '3,4', '--reason', 'needs the API']).input,
    { reason: 'needs the API', follow_up: undefined, lane: 'blocked', waiting_on: undefined, need: undefined, by: '3,4' });
  assert.deepStrictEqual([p(['block', '12', '--by', '3']).input.lane, p(['block', '12', '--by', '3']).input.by], ['blocked', '3']);
  assert.match(p(['block', '12', '--by', '3', '--on-me']).error, /give one of/);
  assert.match(p(['block', '12', '--by']).error, /--by needs a value/);
  assert.match(p(['block', '12', '--waiting']).error, /--waiting needs a value/);
  assert.strictEqual(p(['unblock', '12']).input.lane, 'auto');
  assert.match(p(['move', 'x', 'next']).error, /usage/);
  assert.match(p(['move', '12']).error, /usage/);
}

console.log('lanes: ok');
