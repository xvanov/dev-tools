'use strict';

// Plan's Critical path view (PLAN.md D45): a card's own estimate and `after` (sql/057, `pa card edit
// --estimate --after`, the chat's card_edit), the page task's values as the fallback (one source of truth for
// the board and the page's tab), a project's deadline and hours per day, the board schedule over the cards
// it shows (src/commitments/schedule.ts), copying a page's values onto its cards (`pa page cards`), the CLI
// and the dashboard's pure parts. On a throwaway SQLite store and data dir; no model call. Invented names.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-plan-cpm-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_plan_cpm.sqlite');
process.env.PA_SQLITE_KEY = 'plan-cpm-test-key';
process.env.PA_DATA_DIR = path.join(dir, 'data');

const { available } = require('../src/db/sqlite.ts');

(async () => {
  // ---- pure: the card's fields, precedence
  const cpm = require('../src/pages/cpm.ts');
  assert.deepStrictEqual(cpm.parseAfter('12, 15:2h #18:-1h 12'), [12, { card: 15, lag: '2h' }, { card: 18, lag: '-1h' }], 'card:lag, a lead, each card once');
  assert.deepStrictEqual(cpm.parseAfter([12, { card: 15, lag: 0 }, { card: 16, lag: '0.5d' }]), [12, 15, { card: 16, lag: '0.5d' }], 'a zero lag is a bare id');
  assert.deepStrictEqual(cpm.parseAfter(null), []);
  assert.throws(() => cpm.parseAfter('12,x'), /cannot read "x"/);
  assert.throws(() => cpm.parseAfter('7', 7), /cannot come after itself/);
  assert.throws(() => cpm.parseAfter('12:soon'), /cannot read the lag/);
  assert.strictEqual(cpm.normalizeEstimate('4'), '4h');
  assert.strictEqual(cpm.normalizeEstimate(2.5), '2.5h');
  assert.strictEqual(cpm.normalizeEstimate(' 1.5 d '), '1.5d');
  assert.strictEqual(cpm.normalizeEstimate(''), null);
  assert.throws(() => cpm.normalizeEstimate('-2h'), /not negative/);
  assert.throws(() => cpm.normalizeEstimate('a while'), /cannot read the estimate/);
  assert.strictEqual(cpm.formatAfter([12, { card: 15, lag: '2h' }]), '12, 15:2h');
  assert.deepStrictEqual(cpm.storedAfter({ after_cards: '[3,{"card":4,"lag":"1h"}]' }), [3, { card: 4, lag: '1h' }]);
  assert.strictEqual(cpm.storedAfter({ after_cards: 'nonsense' }), null);
  const both = cpm.effective({ estimate: '2h', after_cards: '[9]' }, { estimate: 8, after: [5] });
  assert.deepStrictEqual([both.estimate, both.estimateFrom, both.after, both.afterFrom], ['2h', 'card', [9], 'card'], "the card's values win");
  const fb = cpm.effective({ estimate: null, after_cards: null }, { estimate: 8, after: [5] });
  assert.deepStrictEqual([fb.estimate, fb.estimateFrom, fb.after, fb.afterFrom], [8, 'page', [5], 'page'], "the page's are the fallback");
  const none = cpm.effective(null, null);
  assert.deepStrictEqual([none.estimate, none.estimateFrom, none.after, none.afterFrom], [null, null, [], null]);

  // ---- pure: a page's tab reads the card's values first
  const core = require('../src/pages/core.ts');
  const now = new Date('2026-03-02T00:00:00Z');
  const page = { version: 1, slug: 'p', title: 'P', start: '2026-03-02T00:00:00Z', hoursPerDay: 24, tasks: [{ card: 1, estimate: 10 }, { card: 2, estimate: 10, after: [1] }] };
  const cards = [{ id: 1, status: 'open', summary: 'one', estimate: '2h' }, { id: 2, status: 'open', summary: 'two', after_cards: null }];
  const r = core.resolve(page, cards, { now });
  const t1 = r.cpm.tasks.find((t) => t.card === 1);
  const t2 = r.cpm.tasks.find((t) => t.card === 2);
  assert.deepStrictEqual([t1.duration, t2.duration, t2.es], [2, 10, 2], "card #1's 2h wins over the page's 10; #2 keeps the page's after [1]");
  assert.deepStrictEqual([r.tasks.find((t) => t.card === 1).estimateFrom, r.tasks.find((t) => t.card === 2).afterFrom], ['card', 'page']);
  const own = core.resolve(page, [cards[0], { ...cards[1], after_cards: '[]' }], { now });
  assert.strictEqual(own.cpm.tasks.find((t) => t.card === 2).es, 0, 'an empty list on the card is its own value: no links');

  // ---- pure: the CLI and the dashboard
  const task = require('../src/cli/task.ts');
  assert.deepStrictEqual(task.editOptions({ estimate: 4, after: '12,15:2h' }), { edit: { estimate: '4', after: '12,15:2h' } });
  assert.deepStrictEqual(task.editOptions({ estimate: false, after: false }), { edit: { estimate: null, after: null } }, '--no-estimate and --no-after clear');
  assert.ok(task.editOptions({ after: true }).error);
  assert.match(task.HELP, /--after 12,15:2h\|--no-after/);
  const plan = require('../src/cli/plan.ts');
  assert.deepStrictEqual(plan.parse(['cpm'], { project: 'rental', 'hours-per-day': '24', deadline: '2026-12-11T17:00' }), { verb: 'cpm', project: 'rental', q: '', json: false, patch: { deadline: '2026-12-11T17:00', hoursPerDay: 24 } });
  assert.deepStrictEqual(plan.parse(['cpm'], { project: 'rental', deadline: false }).patch, { deadline: null });
  assert.ok(plan.parse(['cpm'], { deadline: 'friday' }).error, 'settings need a project');
  assert.ok(plan.parse([], {}).error);
  assert.ok(require('../src/cli/index.ts').HELP.includes('pa plan cpm'));
  const K = require('../src/dashboard/kanban.client.js');
  assert.deepStrictEqual([K.viewFrom('?view=cpm', 'kanban'), K.viewFrom('?view=kanban', 'cpm'), K.viewFrom('', 'cpm'), K.viewFrom('?view=x', null)], ['cpm', 'kanban', 'cpm', 'kanban'], 'the address wins, then the remembered view');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'index.html'), 'utf8');
  for (const want of ['data-view="cpm"', 'src="cpm.client.js"', "api/plan/cpm?ids=", "'api/plan/cpm/settings'", 'pa.plan.view']) assert.ok(html.includes(want), `index.html: ${want}`);
  assert.ok(!/fetch\('\/api\/plan/.test(html), 'relative URLs only (termhub /pa/)');
  const T = require('../src/mcp/chatTools.ts');
  const tool = T.ACTION_TOOLS.find((t) => t.name === 'card_edit');
  assert.ok(tool.inputSchema.properties.estimate && tool.inputSchema.properties.after, 'card_edit takes estimate and after');

  if (!available()) return console.log('planCpm: store half skipped (no sqlite driver)');
  const repo = require('../src/repo');
  const db = require('../src/db');
  await require('../src/db/migrate.ts').migrate();
  const { editCard, setStatus } = require('../src/commitments.ts');
  const S = require('../src/commitments/schedule.ts');

  const item = await db.one(`insert into source_item (source, external_id, occurred_at, author_identity, subject, body_text, content_hash) values ('graph_mail', 'pc1', $1, 'ada@example.test', 'plan', 'body', 'h-pc1') returning id`, [new Date().toISOString()]);
  const proj = await db.one(`insert into project (name) values ('harbour-app') returning id`);
  const card = async (summary) => {
    const id = Number(await repo.commitments.insertFromDebrief({ sourceItemId: item.id, direction: 'owed_by_me', summary, detail: null, counterpartyPersonId: null, dueAt: null, confidence: 0.9, extractedBy: 'test' }));
    await db.query('update commitment set project_id = $2 where id = $1', [id, proj.id]);
    return id;
  };
  const a = await card('Design the schema');
  const b = await card('Build the API');
  const c = await card('Ship the app');
  const old = await card('Write the brief');
  const hidden = await card('Talk to the bank');

  // editCard: estimate and after, ledger rows, refusals
  const e1 = await editCard(b, { estimate: '6', after: `${a}:2h` });
  assert.deepStrictEqual([e1.changed, e1.after], [['estimate', 'after'], { estimate: '6h', after: `${a}:2h` }]);
  const rb = await repo.commitments.byId(b);
  assert.deepStrictEqual([rb.estimate, JSON.parse(rb.after_cards)], ['6h', [{ card: a, lag: '2h' }]]);
  assert.deepStrictEqual((await editCard(b, { estimate: '6h' })).changed, [], 'the same value changes nothing');
  await assert.rejects(() => editCard(b, { after: '999999' }), /no card #999999/);
  await assert.rejects(() => editCard(b, { after: String(b) }), /cannot come after itself/);
  await assert.rejects(() => editCard(b, { estimate: 'soon' }), /cannot read the estimate/);
  await editCard(c, { estimate: '1d', after: [b, old, hidden] });
  await editCard(a, { estimate: '3h' });
  const hist = await require('../src/ledger').history(b);
  assert.match(hist[0].reason, /edited estimate, after/);
  // the chat tool, same path
  const out = await T.handle('card_edit', { card: String(a), estimate: '4h', reason: 'bigger' });
  assert.deepStrictEqual(out.changed, ['estimate']);
  assert.deepStrictEqual((await editCard(a, { after: null })).changed, [], 'clearing nothing is nothing');

  // project settings
  assert.deepStrictEqual(await S.settings(null).then((s) => [s.deadline, s.hoursPerDay, s.found]), [null, 24, false], 'no project: no deadline, 24h days');
  const set = await S.setSettings('Harbour-App', { deadline: '2026-12-11T17:00', hoursPerDay: 12 });
  assert.deepStrictEqual([set.project, set.deadline, set.hoursPerDay], ['harbour-app', '2026-12-11T17:00', 12]);
  await assert.rejects(() => S.setSettings('harbour-app', { hoursPerDay: 30 }), /at most 24/);
  await assert.rejects(() => S.setSettings('harbour-app', { deadline: 'soonish' }), /cannot read the deadline/);
  await assert.rejects(() => S.setSettings('nowhere', { hoursPerDay: 8 }), /no project "nowhere"/);
  assert.strictEqual((await S.setSettings('harbour-app', { hoursPerDay: null })).hoursPerDay, 24, 'cleared: the default');

  // the board schedule: a, b, c shown; `old` closed and not shown (context), `hidden` open and not shown (ignored)
  await setStatus(old, 'done');
  const at = new Date();
  const s1 = await S.forCards([a, b, c], { now: at });
  const byCard = new Map(s1.cpm.tasks.map((t) => [t.card, t]));
  assert.deepStrictEqual([byCard.get(a).duration, byCard.get(b).duration, byCard.get(c).duration], [4, 6, 24], '1d is one 24-hour day');
  assert.strictEqual(byCard.get(b).es, 6, "#b starts after #a's 4h plus its 2h lag");
  assert.deepStrictEqual(s1.cpm.critical, [a, b, c], 'a → b → c is the critical path');
  assert.ok(byCard.get(old) && byCard.get(old).done && byCard.get(old).context, 'a closed predecessor joins as done context');
  assert.deepStrictEqual(s1.cpm.ignored.map((g) => [g.card, g.on, g.why]), [[c, hidden, 'not in this view']]);
  assert.strictEqual(s1.cpm.deadline, null, 'no project picked: no deadline');
  assert.deepStrictEqual([s1.inputs[b].estimateFrom, s1.inputs[b].after], ['card', `${a}:2h`]);
  assert.deepStrictEqual([s1.shown, s1.scope.kind], [3, 'board']);

  // a project picked: every open card of the project (whatever the board holds), its done ones in the window,
  // the board's search; not what others owe me, not a done card closed before the window
  const theirs = await card('Ada sends the hull paint');
  await db.query("update commitment set direction = 'owed_to_me' where id = $1", [theirs]);
  const ancient = await card('An old finished chore');
  await setStatus(ancient, 'done');
  await db.query('update commitment set closed_at = $2 where id = $1', [ancient, new Date(at.getTime() - 40 * 86_400_000).toISOString()]);
  const sp = await S.forCards([a], { project: 'harbour-app', now: at });
  const got = new Set(sp.cpm.tasks.map((t) => t.card));
  for (const id of [a, b, c, hidden, old]) assert.ok(got.has(id), `#${id} is scheduled with the project picked`);
  assert.ok(!got.has(theirs) && !got.has(ancient), 'not what others owe me, not a done card before the window');
  assert.ok(!sp.cpm.tasks.find((t) => t.card === old).context, 'a done card in the window is the project\'s own, not context');
  assert.deepStrictEqual(sp.cpm.ignored, [], 'nothing is left out');
  assert.deepStrictEqual([sp.scope.kind, sp.scope.fromBoard, sp.scope.added], ['project', 1, 4]);
  assert.strictEqual(sp.cpm.deadline, new Date('2026-12-11T17:00').toISOString());
  const sq = await S.forCards([], { project: 'harbour-app', q: 'api', now: at });
  assert.deepStrictEqual(sq.cpm.tasks.filter((t) => !t.context).map((t) => t.card), [b], "the board's search still filters");

  // the Blocked lane adds a link (lag 0), and a loop is reported and broken
  await repo.cardLanes.set(a, { lane: 'blocked', blockedBy: String(c), setBy: 'you' });
  const loop = await S.forCards([a, b, c], { project: 'harbour-app', now: at });
  assert.strictEqual(loop.cpm.cycles.length, 1, 'a → b → c → a is a loop');
  await repo.cardLanes.clear(a);

  // a page task's values are the fallback, and `pa page cards` copies them onto the cards
  const pagesDir = path.join(process.env.PA_DATA_DIR, 'pages');
  fs.mkdirSync(pagesDir, { recursive: true });
  const x = await card('Paint the hull');
  const y = await card('Launch the boat');
  fs.writeFileSync(path.join(pagesDir, 'harbour.json'), JSON.stringify({ version: 1, slug: 'harbour', title: 'Harbour', project: 'harbour-app', deadline: '2026-12-20T12:00', hoursPerDay: 8,
    tasks: [{ card: x, estimate: '2d', owner: 'Ada' }, { card: y, estimate: 3, after: [{ card: x, lag: '-4h' }] }, { card: b, estimate: 99 }] }));
  const s2 = await S.forCards([x, y, b], { project: 'harbour-app', now: at });
  const t = new Map(s2.cpm.tasks.map((v) => [v.card, v]));
  assert.deepStrictEqual([t.get(x).duration, t.get(x).owner, t.get(y).es, t.get(b).duration], [48, 'Ada', 44, 6], "the page's estimate, owner and lead; #b's own 6h beats the page's 99");
  assert.deepStrictEqual([s2.inputs[x].estimateFrom, s2.inputs[x].page.slug], ['page', 'harbour']);
  const pages = require('../src/pages/index.ts');
  const dry = await pages.copyToCards('harbour');
  assert.deepStrictEqual(dry.cards.map((v) => [v.card, v.would || v.skipped]), [[x, ['estimate']], [y, ['estimate', 'after']], [b, 'has its own estimate 6h']]);
  assert.deepStrictEqual(dry.project.would, { hoursPerDay: 8 }, 'the deadline is already set on the project; hours per day is not');
  assert.strictEqual((await repo.commitments.byId(x)).estimate, null, 'a dry run changes nothing');
  const wet = await pages.copyToCards('harbour', { apply: true });
  assert.deepStrictEqual(wet.cards.filter((v) => v.changed).map((v) => v.card), [x, y]);
  assert.deepStrictEqual([(await repo.commitments.byId(x)).estimate, (await repo.commitments.byId(y)).after_cards], ['2d', JSON.stringify([{ card: x, lag: '-4h' }])]);
  assert.strictEqual((await S.settings('harbour-app')).hoursPerDay, 8);
  assert.ok((await pages.copyToCards('harbour', { apply: true })).cards.every((v) => !v.changed), 'a second run changes nothing');
  assert.strictEqual((await pages.resolved('harbour')).tasks.find((v) => v.card === x).estimateFrom, 'card', 'the page now reads the card');

  await db.close?.();
  console.log('planCpm: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
