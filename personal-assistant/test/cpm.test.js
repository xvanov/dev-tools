'use strict';

// The critical path method over a page's tasks (src/pages/cpm.ts), its validation and wiring in
// src/pages/core.ts, the `pa page cpm` parsing, and the critical-path view (cpm.client.js) drawing in
// the same fake DOM the page test uses. Made-up data only: this repo is public.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const cpm = require('../src/pages/cpm.ts');
const core = require('../src/pages/core.ts');
const cli = require('../src/cli/page.ts');
const { parseArgs } = require('../src/cli/parseArgs.ts');

const START = new Date('2026-03-02T00:00:00Z');
const at = (h) => new Date(START.getTime() + (h / 8) * 86400000); // 8 working hours per calendar day
const open = (card, estimate, deps = [], extra = {}) => ({ card, title: `task ${card}`, status: 'todo', estimate, deps, ...extra });
const dep = (card, lag = 0, from = 'after') => ({ card, lag, from });
const byCard = (r) => Object.fromEntries(r.tasks.map((t) => [t.card, t]));

test('durations and times parse; bad ones are null', () => {
  assert.strictEqual(cpm.parseDuration(4), 4);
  assert.strictEqual(cpm.parseDuration('4h'), 4);
  assert.strictEqual(cpm.parseDuration('1.5d'), 12);
  assert.strictEqual(cpm.parseDuration('1.5d', 6), 9, 'a day is hoursPerDay');
  assert.strictEqual(cpm.parseDuration('90m'), 1.5);
  assert.strictEqual(cpm.parseDuration('-2h'), -2, 'a lead');
  assert.strictEqual(cpm.parseDuration(' 3 hours '), 3);
  for (const bad of ['', 'soon', '4x', '1e400', null, undefined, {}, NaN]) assert.strictEqual(cpm.parseDuration(bad), null, String(bad));
  assert.strictEqual(cpm.parseTime('2026-12-11T17:00').getTime(), new Date(2026, 11, 11, 17, 0).getTime(), 'no zone: local time');
  assert.strictEqual(cpm.parseTime('2026-12-11').getTime(), new Date(2026, 11, 11).getTime(), 'a bare date is local midnight');
  assert.strictEqual(cpm.parseTime('2026-12-11T17:00:00Z').toISOString(), '2026-12-11T17:00:00.000Z');
  assert.strictEqual(cpm.parseTime('next friday'), null);
  assert.strictEqual(cpm.parseTime('2026-13-45'), null);
  assert.strictEqual(cpm.formatHours(4), '4h');
  assert.strictEqual(cpm.formatHours(12), '1.5d');
  assert.strictEqual(cpm.formatHours(0.5), '30m');
  assert.strictEqual(cpm.formatHours(-16), '-2d');
});

test('dependencies merge "after" and the Blocked lane, once each', () => {
  const d = cpm.dependencies({ card: 9, after: [3, { card: 4, lag: '2h' }, { card: 3, lag: '1h' }, 9] }, [4, 5, 9]);
  assert.deepStrictEqual(d, [dep(3, 0), dep(4, 2, 'both'), dep(5, 0, 'blocked')]);
  assert.deepStrictEqual(cpm.dependencies({ card: 1 }), []);
});

test('forward and backward pass, floats, the critical path', () => {
  //   1 (8h) ─┬─> 2 (4h) ──────────┬─> 4 (4h)
  //           └─> 3 (2h, lead 2h) ─┘
  //   5 (2h) alone
  const r = cpm.schedule({
    tasks: [open(1, '1d'), open(2, 4, [dep(1)]), open(3, '2h', [dep(1, -2)]), open(4, 4, [dep(2), dep(3)]), open(5, 2)],
    start: START, now: START,
  });
  const t = byCard(r);
  assert.deepStrictEqual([t[1].es, t[1].ef, t[2].es, t[2].ef, t[3].es, t[3].ef, t[4].es, t[4].ef], [0, 8, 8, 12, 6, 8, 12, 16]);
  assert.deepStrictEqual([t[3].ls, t[3].lf, t[3].tf, t[3].ff], [10, 12, 4, 4], 'a lead starts before the predecessor finishes');
  assert.deepStrictEqual([t[5].tf, t[5].ff], [14, 14]);
  assert.deepStrictEqual(r.critical, [1, 2, 4]);
  assert.deepStrictEqual(r.paths.map((p) => [p.cards, p.hours]), [[[1, 2, 4], 16]]);
  assert.deepStrictEqual(r.edges.filter((e) => e.critical).map((e) => [e.from, e.to]), [[1, 2], [2, 4]]);
  assert.strictEqual(r.finish, at(16).toISOString());
  assert.strictEqual(t[4].efAt, at(16).toISOString(), 'each time also as a date: 16 working hours is two calendar days');
  assert.strictEqual(r.deadline, null);
  assert.strictEqual(r.late, false);
});

test('a lag waits after the predecessor; free float sees it', () => {
  const r = cpm.schedule({ tasks: [open(1, 4), open(2, 4, [dep(1, 3)]), open(3, 1, [dep(1)])], start: START, now: START });
  const t = byCard(r);
  assert.deepStrictEqual([t[2].es, t[2].ef], [7, 11]);
  assert.deepStrictEqual([t[3].tf, t[3].ff], [6, 6]);
  assert.deepStrictEqual(r.critical, [1, 2]);
});

test('the deadline: ahead of it, floats run from the finish; past it, they go negative', () => {
  const tasks = [open(1, 8), open(2, 8, [dep(1)]), open(3, 2)];
  const ahead = cpm.schedule({ tasks, start: START, now: START, deadline: at(20) });
  assert.deepStrictEqual([ahead.finishH, ahead.marginH, ahead.late, ahead.minFloat], [16, 4, false, 0]);
  const late = cpm.schedule({ tasks, start: START, now: START, deadline: at(12) });
  assert.deepStrictEqual([late.marginH, late.late, late.minFloat], [-4, true, -4]);
  assert.deepStrictEqual(late.critical, [1, 2], 'critical = the smallest float, here negative');
  assert.strictEqual(byCard(late)[3].tf, 10);
});

test('done tasks sit at their close time; open ones start from now', () => {
  const r = cpm.schedule({
    tasks: [
      { card: 1, status: 'done', estimate: 4, closedAt: at(6).toISOString() },
      { card: 2, status: 'done', estimate: 2 }, // no close time: now
      open(3, 4, [dep(1)]),
      open(4, 4, [dep(1, -10)]), // a lead into the past still starts no earlier than now
    ],
    start: START, now: at(10),
  });
  const t = byCard(r);
  assert.deepStrictEqual([t[1].es, t[1].ef, t[1].tf, t[1].critical], [2, 6, null, false]);
  assert.deepStrictEqual([t[2].ef], [10]);
  assert.deepStrictEqual([t[3].es, t[4].es], [10, 10]);
  assert.strictEqual(r.nowH, 10);
  assert.deepStrictEqual(r.critical, [3, 4]);
  assert.strictEqual(r.remainingH, 4);
});

test('missing estimates default and are listed; dropped and unknown links are ignored, not fatal', () => {
  const r = cpm.schedule({
    tasks: [open(1, null), open(2, 'soon', [dep(1), dep(7), dep(8)]), { card: 7, status: 'dropped' }, { card: 9, status: 'missing' }],
    start: START, now: START,
  });
  assert.deepStrictEqual(r.missingEstimates, [1, 2]);
  assert.deepStrictEqual(r.tasks.map((t) => t.duration), [4, 4]);
  assert.deepStrictEqual(r.ignored, [{ card: 2, on: 7, why: 'dropped' }, { card: 2, on: 8, why: 'not on this page' }]);
  assert.deepStrictEqual(r.left, [{ card: 7, why: 'dropped' }, { card: 9, why: 'card not found' }]);
  assert.strictEqual(cpm.schedule({ tasks: [open(1, 2)], start: START, now: START, defaultEstimate: 6 }).defaultEstimate, 6);
});

test('a cycle is reported, its closing link dropped, and the rest still schedules', () => {
  const r = cpm.schedule({ tasks: [open(1, 2, [dep(3)]), open(2, 2, [dep(1)]), open(3, 2, [dep(2)]), open(4, 2, [dep(3)])], start: START, now: START });
  assert.deepStrictEqual(r.cycles, [[1, 2, 3, 1]]);
  const t = byCard(r);
  assert.deepStrictEqual([t[1].es, t[2].es, t[3].es, t[4].es], [0, 2, 4, 6]);
  assert.ok(t[1].inCycle && t[3].inCycle && !t[4].inCycle);
  assert.ok(!r.edges.some((e) => e.from === 3 && e.to === 1));
});

test('parallel critical paths are all listed; nothing open is not an error', () => {
  const r = cpm.schedule({ tasks: [open(1, 2), open(2, 2, [dep(1)]), open(3, 2, [dep(1)])], start: START, now: START });
  assert.deepStrictEqual(r.paths.map((p) => p.cards), [[1, 2], [1, 3]]);
  const none = cpm.schedule({ tasks: [], start: START, now: START });
  assert.deepStrictEqual([none.critical, none.paths, none.minFloat], [[], [], null]);
});

test('about 100 tasks schedule fast', () => {
  const tasks = [];
  for (let i = 1; i <= 120; i++) tasks.push(open(i, (i % 5) + 1, i > 6 ? [dep(i - 6), dep(i - (i % 3) - 1)] : []));
  const t0 = Date.now();
  const r = cpm.schedule({ tasks, start: START, now: START });
  assert.ok(Date.now() - t0 < 500);
  assert.strictEqual(r.tasks.length, 120);
  assert.ok(r.critical.length > 0);
});

function page(over = {}) {
  return { version: 1, slug: 'cpm-sample', title: 'A made-up schedule', tasks: [{ card: 1, estimate: '1d' }, { card: 2, estimate: 4, after: [1] }, { card: 3, after: [{ card: 1, lag: '-2h' }], owner: 'Sam' }], ...over };
}

test('core.validate checks estimate, after, start, deadline, hoursPerDay', () => {
  assert.deepStrictEqual(core.validate(page({ start: '2026-03-02T09:00', deadline: '2026-03-06', hoursPerDay: 6 })), []);
  const errs = core.validate(page({
    start: 'monday', deadline: 7, hoursPerDay: 30,
    tasks: [{ card: 1, estimate: 'soon' }, { card: 2, estimate: -1 }, { card: 3, after: 4 }, { card: 4, after: [4, 99, 'x', { card: 1, lag: 'later' }] }],
  }));
  for (const want of ['start:', 'deadline:', 'hoursPerDay:', 'tasks[0]: estimate', 'tasks[1]: estimate', 'tasks[2]: after is a list', 'cannot wait on itself', '#99 is not a task on this page', 'tasks[3].after[2]', 'tasks[3].after[3]: lag']) {
    assert.ok(errs.some((e) => e.includes(want)), `validate reports "${want}": ${errs.join(' | ')}`);
  }
});

test('core.resolve puts the schedule in cpm, Blocked-lane links included; the hash ignores the clock', () => {
  const cards = [1, 2, 3, 4].map((id) => ({ id, status: id === 4 ? 'done' : 'open', summary: `task ${id}`, closed_at: id === 4 ? '2026-03-02T12:00:00Z' : null, due_at: '2026-03-03T12:00:00Z' }));
  const p = page({ tasks: [...page().tasks, { card: 4, estimate: 2 }], deadline: '2026-03-10T17:00:00Z', hoursPerDay: 8 });
  const now = new Date('2026-03-03T18:00:00Z');
  const r = core.resolve(p, cards, { now, blockedBy: new Map([[2, [4, 1]], [3, [77]]]) });
  const t = byCard(r.cpm);
  assert.deepStrictEqual(t[2].preds, [{ card: 1, lag: 0, source: 'both' }, { card: 4, lag: 0, source: 'blocked' }]);
  assert.deepStrictEqual(r.cpm.ignored, [{ card: 3, on: 77, why: 'not on this page' }]);
  assert.deepStrictEqual(r.cpm.missingEstimates, [3]);
  assert.strictEqual(t[4].done, true);
  assert.strictEqual(t[4].efAt, '2026-03-02T12:00:00.000Z', 'a done task finishes at its close time');
  assert.strictEqual(r.cpm.start, new Date(2026, 2, 3).toISOString(), 'no start: the earliest due day (local midnight), never after now');
  assert.strictEqual(r.cpm.deadline, '2026-03-10T17:00:00.000Z');
  assert.deepStrictEqual(r.cpm.critical, [1, 2]);
  assert.deepStrictEqual(r.tasks[1].after, [{ card: 1, lag: 0, from: 'both' }, { card: 4, lag: 0, from: 'blocked' }]);
  // the lane's waits_on stands in when there is no stored blocked_by
  const viaLane = core.resolve(p, cards, { now, lanes: new Map([[3, { lane: 'blocked', waits_on: [{ id: 2 }] }]]) });
  assert.deepStrictEqual(byCard(viaLane.cpm)[3].preds.map((x) => x.card), [1, 2]);
  // later the same page has other times, but the same snapshot hash; an estimate change moves it
  const later = core.resolve(p, cards, { now: new Date('2026-03-04T18:00:00Z'), blockedBy: new Map([[2, [4, 1]], [3, [77]]]) });
  assert.notStrictEqual(later.cpm.nowH, r.cpm.nowH);
  assert.strictEqual(core.snapshotHash(later), core.snapshotHash(r));
  const edited = core.resolve({ ...p, tasks: p.tasks.map((x) => (x.card === 3 ? { ...x, estimate: 1 } : x)) }, cards, { now, blockedBy: new Map([[2, [4, 1]], [3, [77]]]) });
  assert.notStrictEqual(core.snapshotHash(edited), core.snapshotHash(r));
  // a page time wins over the due dates
  assert.strictEqual(core.resolve(page({ start: '2026-03-01T00:00:00Z' }), cards, { now }).cpm.start, '2026-03-01T00:00:00.000Z');
});

test('pa page cpm parses', () => {
  const p = (s) => { const a = parseArgs(s.split(' ')); return cli.parse(a.args, a.flags); };
  assert.deepStrictEqual(p('page cpm cpm-sample'), { verb: 'cpm', slug: 'cpm-sample', json: false });
  assert.deepStrictEqual(p('page cpm cpm-sample --json'), { verb: 'cpm', slug: 'cpm-sample', json: true });
  assert.ok(p('page cpm').error);
  assert.match(cli.HELP, /pa page cpm <slug>/);
  for (const field of ['"estimate"', '"after"', '"start"', '"deadline"', '"hoursPerDay"']) assert.ok(cli.HELP.includes(field), `pa help page explains ${field}`);
});

// ----------------------------------------------------------------- the view ----
const PA = path.join(__dirname, '..');
function fakeDom(data, attrs = {}) {
  function make(tag) {
    const n = {
      tag, attrs: {}, style: {}, children: [], parent: null, listeners: {}, hidden: false, _text: '',
      get className() { return this.attrs.class || ''; },
      set className(v) { this.attrs.class = String(v); },
      get classList() {
        const self = this;
        const list = () => self.className.split(/\s+/).filter(Boolean);
        return {
          contains: (c) => list().includes(c),
          add: (c) => { if (!list().includes(c)) self.className = [...list(), c].join(' '); },
          remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
          toggle: (c, on) => { const want = on === undefined ? !list().includes(c) : !!on; if (want) self.classList.add(c); else self.classList.remove(c); return want; },
        };
      },
      get firstChild() { return this.children[0] || null; },
      set textContent(v) { this.children = []; this._text = String(v); },
      get textContent() { return this.text(); },
      text() { return this._text + this.children.map((c) => c.text()).join(''); },
      appendChild(c) { c.parent = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parent = null; return c; },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.attrs.class = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
      fire(t, ev = {}) { (this.listeners[t] || []).forEach((f) => f({ key: '', preventDefault() {}, ...ev })); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 600 }; },
      descendants() { return this.children.flatMap((c) => [c, ...c.descendants()]); },
      querySelectorAll(sel) { return this.descendants().filter((d) => (sel[0] === '.' ? d.classList.contains(sel.slice(1)) : d.tag === sel)); },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return n;
  }
  const root = make('div');
  Object.assign(root.attrs, attrs);
  const script = make('script');
  script._text = JSON.stringify(data);
  const head = make('head');
  let frames = [];
  const document = {
    readyState: 'complete', title: '', head,
    createElement: make, createElementNS: (_ns, tag) => make(tag),
    createTextNode: (t) => { const n = make('#text'); n._text = String(t); return n; },
    getElementById: (id) => (id === 'page-root' ? root : id === 'page-data' ? script : head.children.find((c) => c.id === id) || null),
    addEventListener() {},
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  return {
    globals: { window, document, requestAnimationFrame: (f) => frames.push(f), setInterval() {}, setTimeout: (f) => f(), fetch() {}, location: { hash: '#cpm' } },
    frame() { const f = frames; frames = []; f.forEach((x) => x()); },
    root,
    all: (pred) => root.descendants().filter(pred),
  };
}

test('the export carries the critical-path tab and it draws: boxes, arrows, timeline, summary', () => {
  const cards = [1, 2, 3].map((id) => ({ id, status: 'open', summary: `task ${id} with a long enough title to wrap onto two lines` }));
  const resolved = core.resolve(page({ deadline: '2026-01-01T00:00:00Z' }), cards, { now: new Date('2026-03-02T09:00:00Z') });
  const clientJs = require('../src/pages/index.ts').clientJs();
  const html = core.exportHtml(resolved, { clientJs });
  assert.ok(!/jarvis/i.test(html), 'the export never says Jarvis');
  assert.ok(!html.includes('/*'), 'no block comment from either client');
  const js = /<script>([\s\S]*?)<\/script>/.exec(html.replace(/<script type="application\/json"[\s\S]*?<\/script>/, ''))[1];

  const dom = fakeDom(resolved);
  vm.runInNewContext(js, dom.globals);
  dom.frame();
  const text = dom.root.text();
  assert.ok(dom.globals.window.PlanCpm, 'the critical-path view loaded');
  assert.ok(dom.all((n) => n.attrs['data-tab'] === 'cpm' && n.classList.contains('on')).length === 1, '#cpm opens the critical-path tab');
  assert.match(text, /Projected finish/);
  assert.match(text, /late of the deadline/, 'the deadline is past: late');
  assert.match(text, /Critical path:/);
  assert.match(text, /Missing estimates/);
  const nodes = dom.all((n) => n.tag === 'g' && n.classList.contains('nd'));
  assert.strictEqual(nodes.length, 3, 'one box per task');
  assert.strictEqual(nodes.filter((n) => n.classList.contains('crit')).length, 2);
  assert.ok(dom.all((n) => n.tag === 'g' && n.classList.contains('ed') && n.text().includes('lead 2h')).length === 1, 'a lead labels its arrow');
  assert.ok(nodes[0].text().includes('slack'), 'the box shows its slack');
  // owner filter dims the others
  const sel = dom.all((n) => n.tag === 'select')[0];
  sel.value = 'Sam';
  sel.fire('change');
  assert.strictEqual(dom.all((n) => n.tag === 'g' && n.classList.contains('nd') && n.classList.contains('dim')).length, 2);
  // the timeline: one bar per task, deadline and now lines
  dom.all((n) => n.attrs['data-view'] === 'timeline')[0].fire('click');
  dom.frame();
  assert.strictEqual(dom.all((n) => n.tag === 'rect' && /\bbar\b/.test(n.className)).length, 3);
  assert.ok(dom.all((n) => n.tag === 'line' && n.className === 'vl dl').length === 1, 'a deadline line');
  assert.ok(dom.all((n) => n.tag === 'line' && n.className === 'vl now').length === 1, 'a now line');
  // picking a task shows its detail
  dom.all((n) => n.classList.contains('row'))[0].fire('click');
  assert.match(dom.root.text(), /Total float/);
  // the overview tab is a button in the export
  dom.all((n) => n.attrs['data-tab'] === 'page')[0].fire('click');
  assert.ok(dom.all((n) => n.tag === 'h2' && n.text() === 'Tasks').length === 1, 'back to the overview');
});

test('the Plan board draws the same view with its own hooks: a node opens Edit, Show on the board and a note', () => {
  const cpm = require('../src/pages/cpm.ts');
  const now = new Date('2026-03-02T09:00:00Z');
  const c = cpm.schedule({ tasks: [{ card: 1, title: 'one', status: 'open', estimate: 2 }, { card: 2, title: 'two', status: 'on_me', estimate: 3, deps: [{ card: 1, lag: 0 }] }], hoursPerDay: 24, start: now, now, scope: 'board' });
  const dom = fakeDom({});
  vm.runInNewContext(fs.readFileSync(path.join(PA, 'src', 'dashboard', 'cpm.client.js'), 'utf8'), dom.globals);
  const edited = [];
  const opened = [];
  dom.globals.window.PlanCpm.render(dom.root, { cpm: c }, {}, { edit: (t) => edited.push(t.card), open: (t) => opened.push(t.card), note: (t) => `note for #${t.card}` });
  dom.frame();
  const node = dom.all((n) => n.tag === 'g' && n.classList.contains('nd') && n.attrs['data-card'] === '2')[0];
  assert.match(node.text(), /Blocked — on me/, "a board column is said in the board's words");
  node.fire('click');
  assert.match(dom.root.text(), /note for #2/);
  const btn = (label) => dom.all((n) => n.tag === 'button' && n.text() === label)[0];
  btn('Edit estimate and after').fire('click');
  btn('Show on the board').fire('click');
  assert.deepStrictEqual([edited, opened], [[2], [2]]);
});

test('the client follows the page rules: no HTML sink, nothing from elsewhere', () => {
  const src = fs.readFileSync(path.join(PA, 'src', 'dashboard', 'cpm.client.js'), 'utf8');
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!src.includes(sink), `cpm.client.js uses ${sink}`);
  assert.ok(!/fetch\(/.test(src), 'it fetches nothing: page.client.js hands it the page');
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'it loads nothing from elsewhere');
});

test('the dashboard serves /pages/<slug>/cpm with relative URLs and tabs', async () => {
  const route = require('../src/dashboard/pages.ts');
  assert.ok(route.matches(new URL('http://h/pages/x/cpm')) && route.matches(new URL('http://h/cpm.client.js')));
  assert.ok(!route.matches(new URL('http://h/pages/x/cpm/more')));
  const cpmShell = route.shell('x', 'cpm');
  for (const want of ['data-src="../../api/pages/x"', 'src="../../cpm.client.js"', 'src="../../page.client.js"', 'data-view="cpm"', 'data-tab-page="../x"', 'data-tab-cpm="cpm"', 'href="../../"']) assert.ok(cpmShell.includes(want), `${want} in ${cpmShell}`);
  const pageShell = route.shell('x');
  for (const want of ['data-src="../api/pages/x"', 'src="../cpm.client.js"', 'data-tab-cpm="x/cpm"']) assert.ok(pageShell.includes(want), want);
  const sent = [];
  await route.route({ method: 'GET' }, {}, new URL('http://h/cpm.client.js'), { send: (_r, status, body, type) => sent.push({ status, body, type }) });
  assert.ok(sent[0].status === 200 && sent[0].body.includes('PlanCpm') && /javascript/.test(sent[0].type));
});
