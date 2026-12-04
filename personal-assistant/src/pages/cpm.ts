'use strict';

// The critical path method (CPM) over a page's tasks or the Plan board's cards. Pure: no disk, database or
// network; src/pages/core.ts calls schedule() from resolve() (a page), src/commitments/schedule.ts from the
// board's Critical path view, and the renderer (src/dashboard/cpm.client.js), `pa page cpm` and `pa plan cpm`
// only draw what it returns.
//
//   parseDuration(v, hoursPerDay)   4 | "4h" | "90m" | "1.5d" | "-2h" → hours (a day is hoursPerDay), else null
//   parseTime(v)                    "2026-12-11T17:00" (local time) or an ISO time → Date, else null
//   dependencies(task, blockedBy)   a task's predecessors: its `after`, then its card's Blocked lane, once each
//   schedule(input)                 forward and backward pass, floats, critical path(s), finish vs deadline
//   normalizeEstimate(v) / parseAfter(v, self) / formatAfter(list)   a card's own estimate and `after`, as stored
//   storedAfter(row) / effective(card, pageTask)                     the card's value wins, the page's is the fallback
//
// The model, kept simple on purpose (the owner's brief):
//
// - Time. Everything is counted in working hours from the page's `start`. One calendar day holds
//   `hoursPerDay` working hours (default 8), spread evenly over its 24 hours: no nights, weekends or
//   holidays, no per-owner calendars. So a 1.5d (12h) task that starts Monday 09:00 ends Tuesday 21:00, and
//   "now" is (now − start) in days × hoursPerDay. A page time with no zone is the machine's local time.
// - Links. Every dependency is finish-to-start. A positive lag waits that long after the predecessor
//   finishes; a negative one is a lead (the successor starts that long before it finishes).
// - Done tasks are fixed at their card's close time (closed_at; now when it has none): they finish
//   there and started their estimate earlier. They have no float and are never critical.
// - Remaining (open) tasks start no earlier than now (or `start`, when that is later), and no earlier
//   than each predecessor's finish plus lag. An in-progress task still takes its whole estimate from now.
// - Dropped tasks and cards that do not exist leave the network; a link to them, or to a card that is
//   not on the page, is ignored and listed in `ignored`.
// - A task with no estimate takes DEFAULT_ESTIMATE_H and is marked `estimateMissing`.
// - Cycles are found (a depth-first search in page order); the link that closes each one is dropped
//   and the loop is listed in `cycles`, so the schedule still computes.
// - Backward pass: latest finishes run back from the projected finish, or from the deadline when the
//   deadline is earlier (then floats go negative). Total float = LS − ES. Free float = how long a task
//   can slip before it delays any successor's earliest start (or the projected finish).
// - Critical: the open tasks whose total float equals the smallest total float (0 on time, negative
//   when the deadline is already past), and the links between them that drive the successor's start.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../types.ts').Json;

const DEFAULT_HOURS_PER_DAY = 8;
const DEFAULT_ESTIMATE_H = 4;
const MAX_HOURS = 24 * 365 * 5; // five years of hours: anything bigger is a typo
const EPS = 1e-6;
const MAX_PATHS = 12;
const DAY_MS = 86_400_000;

/** Hours from a duration: a number (hours), or "<n>h" | "<n>m" | "<n>d" (a day is hoursPerDay). Negative allowed (a lead). */
function parseDuration(v: unknown, hoursPerDay: number = DEFAULT_HOURS_PER_DAY): number | null {
  let h: number | null = null;
  if (typeof v === 'number') h = v;
  else if (typeof v === 'string') {
    const m = /^\s*([+-]?\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?|d|days?)?\s*$/i.exec(v);
    if (m) {
      const n = Number(m[1]);
      const u = (m[2] || 'h').toLowerCase();
      h = u.startsWith('d') ? n * hoursPerDay : u.startsWith('m') ? n / 60 : n;
    }
  }
  if (h == null || !Number.isFinite(h) || Math.abs(h) > MAX_HOURS) return null;
  return Math.round(h * 1e6) / 1e6;
}

/** A page time: "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM[:SS]" (the machine's local time without a zone), or an ISO time with one. */
function parseTime(v: unknown): Date | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v.trim())) return null;
  const s = v.trim().replace(' ', 'T');
  // A bare date is local midnight (Date would read it as UTC).
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00`) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The problems with a task's `estimate` and `after`, for core.validate. `cards`: every card on the page. */
function validateTask(t: Row, i: number, cards: Set<number>, hoursPerDay: number): string[] {
  const errs: string[] = [];
  if (t.estimate != null) {
    const h = parseDuration(t.estimate, hoursPerDay);
    if (h == null || h < 0) errs.push(`tasks[${i}]: estimate is working hours: 4, "4h", "90m" or "1.5d" (a day is hoursPerDay), not negative`);
  }
  if (t.after != null) {
    if (!Array.isArray(t.after)) errs.push(`tasks[${i}]: after is a list: [12] or [{"card": 12, "lag": "2h"}]`);
    else {
      for (const [j, a] of t.after.entries()) {
        const card = typeof a === 'number' ? a : a && typeof a === 'object' && !Array.isArray(a) ? a.card : undefined;
        if (!Number.isInteger(card) || card <= 0) {
          errs.push(`tasks[${i}].after[${j}]: a card id, or {"card": <id>, "lag": "2h"}`);
          continue;
        }
        if (card === t.card) errs.push(`tasks[${i}].after[${j}]: card #${card} cannot wait on itself`);
        else if (!cards.has(card)) errs.push(`tasks[${i}].after[${j}]: card #${card} is not a task on this page`);
        if (a && typeof a === 'object' && a.lag != null && parseDuration(a.lag, hoursPerDay) == null) {
          errs.push(`tasks[${i}].after[${j}]: lag is a duration: "2h", "-1h" (a lead), "0.5d" or a number of hours`);
        }
      }
    }
  }
  return errs;
}

/** The problems with a page's `start`, `deadline` and `hoursPerDay`, for core.validate. */
function validatePage(page: Row): string[] {
  const errs: string[] = [];
  if (page.hoursPerDay != null) {
    if (typeof page.hoursPerDay !== 'number' || !(page.hoursPerDay > 0 && page.hoursPerDay <= 24)) errs.push('hoursPerDay: working hours in a day, more than 0 and at most 24');
  }
  if (page.start != null && !parseTime(page.start)) errs.push('start: a date-time like "2026-12-01T09:00" (local time) or "2026-12-01"');
  if (page.deadline != null && !parseTime(page.deadline)) errs.push('deadline: a date-time like "2026-12-11T17:00" (local time) or "2026-12-11"');
  return errs;
}

/**
 * A task's predecessors: its `after` entries (with lag), then the cards its card's Blocked lane waits on
 * (lag 0), each card once; a card in both keeps the `after` lag and says so (`from: "both"`).
 */
function dependencies(t: Row, blockedBy: number[] = [], hoursPerDay: number = DEFAULT_HOURS_PER_DAY): Row[] {
  const out: Row[] = [];
  const at = new Map<number, Row>();
  for (const a of Array.isArray(t.after) ? t.after : []) {
    const card = Number(typeof a === 'number' ? a : a?.card);
    if (!Number.isInteger(card) || card <= 0 || card === Number(t.card)) continue;
    const lag = a && typeof a === 'object' ? parseDuration(a.lag ?? 0, hoursPerDay) ?? 0 : 0;
    if (at.has(card)) continue;
    const d = { card, lag, from: 'after' };
    at.set(card, d);
    out.push(d);
  }
  for (const b of blockedBy) {
    const card = Number(b);
    if (!Number.isInteger(card) || card <= 0 || card === Number(t.card)) continue;
    const have = at.get(card);
    if (have) { have.from = 'both'; continue; }
    const d = { card, lag: 0, from: 'blocked' };
    at.set(card, d);
    out.push(d);
  }
  return out;
}

type Input = {
  /** Page order. status: done | dropped | missing | any open status (doing, blocked, next, todo). */
  tasks: Array<{ card: number; title?: string; owner?: string | null; status: string; closedAt?: string | Date | null; estimate?: unknown; deps?: Row[] }>;
  hoursPerDay?: number;
  start: Date;
  deadline?: Date | null;
  now: Date;
  defaultEstimate?: number;
  /** What the tasks are: a page's (default) or the Plan board's; only the words of `ignored` change. */
  scope?: 'page' | 'board';
};

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** The schedule. See the header for the model; every time is also given as an ISO string (…At). */
function schedule(input: Input): Row {
  const hpd = input.hoursPerDay && input.hoursPerDay > 0 ? input.hoursPerDay : DEFAULT_HOURS_PER_DAY;
  const start = input.start;
  const toH = (d: Date) => r6(((d.getTime() - start.getTime()) / DAY_MS) * hpd);
  // to the second: hours are kept to 1e-6 (a few ms), which must not show as 11:59:59.996
  const toAt = (h: number) => new Date(Math.round((start.getTime() + (h / hpd) * DAY_MS) / 1000) * 1000).toISOString();
  const nowH = toH(input.now);
  const t0 = Math.max(nowH, 0);
  const defEst = input.defaultEstimate ?? DEFAULT_ESTIMATE_H;

  const ignored: Row[] = [];
  const left: Row[] = [];
  const nodes = new Map<number, Row>();
  const order: number[] = [];
  for (const t of input.tasks) {
    if (t.status === 'dropped' || t.status === 'missing') {
      left.push({ card: t.card, why: t.status === 'dropped' ? 'dropped' : 'card not found' });
      continue;
    }
    const est = t.estimate == null ? null : parseDuration(t.estimate, hpd);
    const missing = est == null || est < 0;
    nodes.set(t.card, {
      card: t.card, title: t.title || `#${t.card}`, owner: t.owner || null, status: t.status, done: t.status === 'done',
      duration: missing ? defEst : est, estimateMissing: missing, deps: t.deps || [], closedAt: t.closedAt || null,
    });
    order.push(t.card);
  }
  const leftWhy = new Map(left.map((l) => [Number(l.card), l.why]));

  // ---- links: drop the ones to cards off the network, then break cycles
  const preds = new Map<number, Row[]>(order.map((c) => [c, []]));
  for (const c of order) {
    for (const d of nodes.get(c)!.deps as Row[]) {
      const on = Number(d.card);
      if (!nodes.has(on)) {
        ignored.push({ card: c, on, why: leftWhy.get(on) || (input.scope === 'board' ? 'card not found' : 'not on this page') });
        continue;
      }
      preds.get(c)!.push({ card: on, lag: Number(d.lag) || 0, from: d.from || 'after' });
    }
  }
  const succs = new Map<number, Row[]>(order.map((c) => [c, []]));
  for (const c of order) for (const p of preds.get(c)!) succs.get(p.card)!.push({ card: c, lag: p.lag, from: p.from });

  const cycles: number[][] = [];
  const dropped = new Set<string>(); // "pred>succ"
  {
    const state = new Map<number, number>(); // 1 on the stack, 2 finished
    const stack: number[] = [];
    const visit = (c: number) => {
      state.set(c, 1);
      stack.push(c);
      for (const s of succs.get(c)!) {
        const st = state.get(s.card);
        if (st === 1) {
          cycles.push([...stack.slice(stack.indexOf(s.card)), s.card]);
          dropped.add(`${c}>${s.card}`);
        } else if (!st) visit(s.card);
      }
      stack.pop();
      state.set(c, 2);
    };
    for (const c of order) if (!state.get(c)) visit(c);
  }
  if (dropped.size) {
    for (const c of order) {
      preds.set(c, preds.get(c)!.filter((p) => !dropped.has(`${p.card}>${c}`)));
      succs.set(c, succs.get(c)!.filter((s) => !dropped.has(`${c}>${s.card}`)));
    }
  }
  const inCycle = new Set(cycles.flat());

  // ---- topological order (Kahn, page order breaking ties)
  const indeg = new Map(order.map((c) => [c, preds.get(c)!.length]));
  const topo: number[] = [];
  const ready = order.filter((c) => indeg.get(c) === 0);
  while (ready.length) {
    const c = ready.shift()!;
    topo.push(c);
    for (const s of succs.get(c)!) {
      indeg.set(s.card, indeg.get(s.card)! - 1);
      if (indeg.get(s.card) === 0) ready.push(s.card);
    }
  }

  // ---- forward pass
  for (const c of topo) {
    const n = nodes.get(c)!;
    const ps = preds.get(c)!;
    n.depth = ps.length ? Math.max(...ps.map((p) => nodes.get(p.card)!.depth)) + 1 : 0;
    if (n.done) {
      const closed = n.closedAt ? new Date(n.closedAt) : null;
      n.ef = closed && !Number.isNaN(closed.getTime()) ? toH(closed) : nowH;
      n.es = r6(n.ef - n.duration);
      continue;
    }
    let es = t0;
    for (const p of ps) es = Math.max(es, nodes.get(p.card)!.ef + p.lag);
    n.es = r6(es);
    n.ef = r6(es + n.duration);
  }
  const all = topo.map((c) => nodes.get(c)!);
  const open = all.filter((n) => !n.done);
  const finishH = all.length ? Math.max(...all.map((n) => n.ef)) : t0;
  const deadlineH = input.deadline ? toH(input.deadline) : null;
  const anchor = deadlineH != null && deadlineH < finishH ? deadlineH : finishH;

  // ---- backward pass (open tasks; a done successor of an open task is ignored)
  for (let i = topo.length - 1; i >= 0; i--) {
    const n = nodes.get(topo[i]!)!;
    if (n.done) continue;
    const ss = succs.get(n.card)!.filter((s) => !nodes.get(s.card)!.done);
    let lf = anchor;
    let ff = finishH - n.ef;
    for (const s of ss) {
      const m = nodes.get(s.card)!;
      lf = Math.min(lf, m.ls - s.lag);
      ff = Math.min(ff, m.es - s.lag - n.ef);
    }
    n.lf = r6(lf);
    n.ls = r6(lf - n.duration);
    n.tf = r6(n.ls - n.es);
    n.ff = r6(Math.max(0, ff));
  }
  const minFloat = open.length ? Math.min(...open.map((n) => n.tf)) : null;
  for (const n of all) n.critical = !n.done && minFloat != null && Math.abs(n.tf - minFloat) < EPS;

  // ---- edges, critical ones drive the successor's start along the tightest float
  const edges: Row[] = [];
  for (const c of topo) {
    for (const p of preds.get(c)!) {
      const a = nodes.get(p.card)!;
      const b = nodes.get(c)!;
      const critical = a.critical && b.critical && Math.abs(a.ef + p.lag - b.es) < EPS && Math.abs(a.lf + p.lag - b.ls) < EPS;
      edges.push({ from: p.card, to: c, lag: p.lag, source: p.from, critical });
    }
  }

  // ---- critical paths: chains of critical links, from a critical task no critical link enters
  const critOut = new Map<number, number[]>();
  const critIn = new Set<number>();
  for (const e of edges) if (e.critical) { (critOut.get(e.from) || critOut.set(e.from, []).get(e.from)!).push(e.to); critIn.add(e.to); }
  const paths: number[][] = [];
  let truncated = false;
  const walk = (c: number, acc: number[]) => {
    if (paths.length >= MAX_PATHS) { truncated = true; return; }
    const next = critOut.get(c) || [];
    if (!next.length) { paths.push([...acc, c]); return; }
    for (const s of next) walk(s, [...acc, c]);
  };
  const critical = all.filter((n) => n.critical).sort((a, b) => a.es - b.es || order.indexOf(a.card) - order.indexOf(b.card));
  for (const n of critical) if (!critIn.has(n.card)) walk(n.card, []);
  const lagOf = (a: number, b: number) => edges.find((e) => e.from === a && e.to === b)?.lag || 0;
  const pathRows = paths
    .map((p) => {
      const first = nodes.get(p[0]!)!;
      const last = nodes.get(p[p.length - 1]!)!;
      let work = 0;
      p.forEach((c, i) => { work += nodes.get(c)!.duration + (i ? lagOf(p[i - 1]!, c) : 0); });
      return { cards: p, hours: r6(last.ef - first.es), workHours: r6(work), finish: r6(last.ef) };
    })
    .sort((a, b) => b.finish - a.finish || b.hours - a.hours);

  const tasks = order.map((c) => {
    const n = nodes.get(c)!;
    const at = (h: number | undefined) => (h == null ? null : toAt(h));
    return {
      card: n.card, title: n.title, owner: n.owner, status: n.status, done: n.done,
      duration: n.duration, estimateMissing: n.estimateMissing, inCycle: inCycle.has(c), depth: n.depth ?? 0,
      es: n.es, ef: n.ef, ls: n.done ? null : n.ls, lf: n.done ? null : n.lf, tf: n.done ? null : n.tf, ff: n.done ? null : n.ff,
      esAt: at(n.es), efAt: at(n.ef), lsAt: n.done ? null : at(n.ls), lfAt: n.done ? null : at(n.lf),
      critical: n.critical,
      preds: preds.get(c)!.map((p) => ({ card: p.card, lag: p.lag, source: p.from })),
      succs: succs.get(c)!.map((s) => s.card),
    };
  });

  return {
    hoursPerDay: hpd,
    defaultEstimate: defEst,
    start: start.toISOString(),
    now: input.now.toISOString(),
    nowH,
    finishH: r6(finishH),
    finish: toAt(finishH),
    deadline: input.deadline ? input.deadline.toISOString() : null,
    deadlineH,
    marginH: deadlineH == null ? null : r6(deadlineH - finishH),
    late: deadlineH != null && finishH > deadlineH + EPS,
    minFloat,
    remainingH: r6(Math.max(0, finishH - nowH)),
    critical: critical.map((n) => n.card),
    paths: pathRows,
    pathsTruncated: truncated,
    tasks,
    edges,
    cycles,
    ignored,
    left,
    missingEstimates: tasks.filter((t) => t.estimateMissing).map((t) => t.card),
  };
}

// ---- a card's own schedule fields (commitment.estimate, commitment.after_cards: sql/057) ----------------
//
// The card stores what was typed: `estimate` as text ("4h", "1.5d"; a day is the schedule's hoursPerDay, read
// when the schedule is computed) and `after` in the page format, as JSON ([12, {"card": 15, "lag": "2h"}]).
// Precedence (effective): the card's value wins; a page task's `estimate` / `after` is the fallback for a card
// on that page; then 4h (flagged) and no links. The card's Blocked lane is added to `after` either way.

/** A card's estimate as it is stored: "4h" for a bare number, the text otherwise; null to clear. Throws on nonsense. */
function normalizeEstimate(v: unknown): string | null {
  if (v == null || (typeof v === 'string' && !v.trim())) return null;
  const h = parseDuration(v, DEFAULT_HOURS_PER_DAY);
  if (h == null || h < 0) throw new Error(`cannot read the estimate "${String(v).slice(0, 40)}": working hours like 4, "4h", "90m" or "1.5d" (a day is the schedule's hours per day), not negative`);
  const t = String(v).trim();
  return /^\d+(\.\d+)?$/.test(t) ? `${t}h` : t.replace(/\s+/g, '');
}

/**
 * A card's `after` from what a person typed or a tool sent: "12, 15:2h, 18:-1h" (card:lag, a negative lag is
 * a lead), or a list [12, {card: 15, lag: "2h"}]. Returns the page format (a bare id when there is no lag),
 * each card once, or [] for none. Throws on nonsense; `self` (the card's own id) is refused.
 */
function parseAfter(v: unknown, self?: number): Array<number | { card: number; lag: string }> {
  if (v == null) return [];
  const items: unknown[] = Array.isArray(v) ? v : String(v).split(/[\s,;]+/).filter(Boolean);
  const out: Array<number | { card: number; lag: string }> = [];
  const seen = new Set<number>();
  for (const it of items) {
    let card: number;
    let lag: unknown = null;
    if (typeof it === 'number') card = it;
    else if (typeof it === 'string') {
      const m = /^#?(\d+)(?::(.+))?$/.exec(it.trim());
      if (!m) throw new Error(`cannot read "${it.slice(0, 40)}" in after: card ids, each optionally with a lag: 12,15:2h,18:-1h`);
      card = Number(m[1]);
      lag = m[2] ?? null;
    } else if (it && typeof it === 'object' && !Array.isArray(it)) {
      card = Number((it as Row).card);
      lag = (it as Row).lag ?? null;
    } else throw new Error('after: card ids, or {card, lag}');
    if (!Number.isInteger(card) || card <= 0) throw new Error(`after: "${String(card)}" is not a card id`);
    if (self != null && card === Number(self)) throw new Error(`card #${card} cannot come after itself`);
    if (seen.has(card)) continue;
    seen.add(card);
    if (lag != null && String(lag).trim() !== '') {
      const h = parseDuration(lag, DEFAULT_HOURS_PER_DAY);
      if (h == null) throw new Error(`after #${card}: cannot read the lag "${String(lag).slice(0, 20)}": "2h", "-1h" (a lead), "0.5d" or a number of hours`);
      const text = typeof lag === 'number' ? `${lag}h` : String(lag).trim().replace(/\s+/g, '');
      out.push(h === 0 ? card : { card, lag: text });
    } else out.push(card);
  }
  return out;
}

/** The page format back to the words `pa card edit --after` takes: "12, 15:2h". */
function formatAfter(list: unknown): string {
  if (!Array.isArray(list) || !list.length) return '';
  return list.map((a) => (typeof a === 'number' ? String(a) : a && typeof a === 'object' ? (a.lag != null ? `${a.card}:${a.lag}` : String(a.card)) : '')).filter(Boolean).join(', ');
}

/** A card row's stored `after` (after_cards, JSON text) as a list, or null when it has none set (or it does not parse). */
function storedAfter(row: Row | null | undefined): Row[] | null {
  const v = row?.after_cards;
  if (v == null || v === '') return null;
  try {
    const list = typeof v === 'string' ? JSON.parse(v) : v;
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * A task's effective estimate and `after`: the card's own (`card.estimate`, `card.after_cards`) when set, else
 * the page task's (`fallback.estimate`, `fallback.after`). `from` says which, for the views.
 */
function effective(card: Row | null | undefined, fallback: Row | null | undefined): { estimate: unknown; after: Row[]; estimateFrom: string | null; afterFrom: string | null } {
  const own = card?.estimate != null && card.estimate !== '' ? card.estimate : null;
  const ownAfter = storedAfter(card);
  const fbAfter = Array.isArray(fallback?.after) ? fallback!.after : null;
  return {
    estimate: own ?? fallback?.estimate ?? null,
    estimateFrom: own != null ? 'card' : fallback?.estimate != null ? 'page' : null,
    after: ownAfter ?? fbAfter ?? [],
    afterFrom: ownAfter ? 'card' : fbAfter ? 'page' : null,
  };
}

/** "4h", "1.5d (12h)", "30m", "-2h": a duration for people, days when it is at least one. */
function formatHours(h: number | null | undefined, hoursPerDay: number = DEFAULT_HOURS_PER_DAY): string {
  if (h == null || !Number.isFinite(h)) return '—';
  const sign = h < 0 ? '-' : '';
  const a = Math.abs(h);
  const trim = (x: number) => String(Math.round(x * 10) / 10);
  if (a > 0 && a < 1) return `${sign}${Math.round(a * 60)}m`;
  if (a >= hoursPerDay) return `${sign}${trim(a / hoursPerDay)}d`;
  return `${sign}${trim(a)}h`;
}

module.exports = { DEFAULT_HOURS_PER_DAY, DEFAULT_ESTIMATE_H, parseDuration, parseTime, validateTask, validatePage, dependencies, schedule, formatHours, normalizeEstimate, parseAfter, formatAfter, storedAfter, effective };
