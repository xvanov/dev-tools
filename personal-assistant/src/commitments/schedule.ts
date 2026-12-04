'use strict';

// Plan's Critical path view: the critical path method over the cards the board shows (PLAN.md D45). The
// pure part is src/pages/cpm.ts, the same module a page's critical-path tab uses; this file gathers its
// inputs and keeps the per-project settings.
//
//   settings(project)              a project's deadline and hours per day, with the defaults filled in
//   setSettings(project, patch)    {deadline?: "2026-12-11T17:00" | null, hoursPerDay?: 24 | null}; null clears
//   forCards(ids, {project, q, now})  the schedule: {cpm, settings, inputs: {card: inputs}, shown, scope}
//
// Which cards (`scope` in the answer):
//   - no project picked (every project, or "No project"): exactly `ids`, the cards the board shows after its
//     search and filter (the board holds the 60 soonest-due open cards and the last three days' closes).
//   - a project picked: `ids` plus every open card of the project that is the owner's to do (owed by me, not
//     folded, not a note from his own work: repo projectForSchedule), whatever the board's cap, and the
//     project's cards closed as done inside its window, all filtered by the board's search (`q`, the same
//     kanban.client.js matches). The window opens a day before the oldest open card of the project was made
//     (the current push started then), and never more than WINDOW_MAX_DAYS back; with no open card, the last
//     WINDOW_MAX_DAYS. A done card outside the window still joins when an included card comes after it.
//
// Inputs, card by card:
//   - estimate and after: the card's own (commitment.estimate / after_cards, sql/057, `pa card edit
//     --estimate --after`), else the first page task that names the card (pages.taskDefaults), else 4h
//     (flagged) and no links. "1.5d" is read with this view's hours per day.
//   - the card's Blocked lane (card_lane.blocked_by) adds links, lag 0, either way.
//   - done cards finish at their close time; open cards start no earlier than now.
//   - a predecessor that is not in `ids` but is closed is added as a done task (its finish, plus any lag,
//     still holds its successors back); an open one that is not shown is left out and listed in `ignored`.
//   - owner: the page task's owner, when the card is on a page.
//
// Settings live on the project (project.cpm_deadline, project.cpm_hours_per_day; sql/057): one deadline and
// one working day per project. With every project (or "no project") shown there is no deadline and the
// default day: DEFAULT_HOURS_PER_DAY (24, the owner's call).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../types.ts').Json;

const repo = require('../repo');
const cpm = require('../pages/cpm.ts');

const DEFAULT_HOURS_PER_DAY = 24;
const MAX_CARDS = 2000;
const WINDOW_MAX_DAYS = 30;
const DAY_MS = 86_400_000;

class ScheduleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A project's settings: {project, found, deadline, hoursPerDay, storedDeadline, storedHoursPerDay}. No project: the defaults. */
async function settings(project: string | null | undefined): Promise<Row> {
  const name = project && project !== '-' ? String(project).trim() : '';
  const base = { project: name || null, found: false, deadline: null as string | null, hoursPerDay: DEFAULT_HOURS_PER_DAY, storedDeadline: null as string | null, storedHoursPerDay: null as number | null, defaultHoursPerDay: DEFAULT_HOURS_PER_DAY };
  if (!name) return base;
  const row = await repo.projects.byNameCaseless(name);
  if (!row) return base;
  const hpd = row.cpm_hours_per_day == null ? null : Number(row.cpm_hours_per_day);
  return {
    ...base,
    project: row.name,
    id: Number(row.id),
    found: true,
    deadline: row.cpm_deadline || null,
    hoursPerDay: hpd && hpd > 0 && hpd <= 24 ? hpd : DEFAULT_HOURS_PER_DAY,
    storedDeadline: row.cpm_deadline || null,
    storedHoursPerDay: hpd,
  };
}

/** Sets a project's deadline and/or hours per day (a key left out keeps its value; null clears it). Returns settings(). */
async function setSettings(project: string, patch: { deadline?: string | null; hoursPerDay?: number | string | null }): Promise<Row> {
  const name = String(project || '').trim();
  if (!name || name === '-') throw new ScheduleError('settings belong to a project: pick one');
  const row = await repo.projects.byNameCaseless(name);
  if (!row) throw new ScheduleError(`no project "${name}" — try \`pa projects\``, 404);
  let deadline: string | null = row.cpm_deadline || null;
  let hpd: number | null = row.cpm_hours_per_day == null ? null : Number(row.cpm_hours_per_day);
  if (patch.deadline !== undefined) {
    const d = patch.deadline == null ? '' : String(patch.deadline).trim();
    if (d && !cpm.parseTime(d)) throw new ScheduleError(`cannot read the deadline "${d.slice(0, 40)}": a date-time like 2026-12-11T17:00 (local time) or 2026-12-11`);
    deadline = d || null;
  }
  if (patch.hoursPerDay !== undefined) {
    if (patch.hoursPerDay == null || patch.hoursPerDay === '') hpd = null;
    else {
      const n = Number(patch.hoursPerDay);
      if (!(n > 0 && n <= 24)) throw new ScheduleError('hours per day: working hours in one calendar day, more than 0 and at most 24');
      hpd = n;
    }
  }
  await repo.projects.setCpm(row.id, deadline, hpd);
  return settings(row.name);
}

/** The page tasks' values (pages.taskDefaults), or none when the pages cannot be read. */
function pageDefaults(): Map<number, Row> {
  try {
    return require('../pages/index.ts').taskDefaults();
  } catch {
    return new Map();
  }
}

/**
 * The critical path over these cards (the board's, after its search and project filter). `project`: the
 * project picked on the board, whose settings apply (none: the defaults). Never throws for data: a failure
 * to compute is `cpm.error`.
 */
/**
 * A picked project's cards for the schedule (see the header): every open one of the owner's, and the ones
 * closed as done in its window, that match the board's search. Pure but for the one query.
 */
async function projectCards(set: Row, q: string, now: Date): Promise<{ ids: number[]; since: string }> {
  const floor = now.getTime() - WINDOW_MAX_DAYS * DAY_MS;
  const firstPass = await repo.commitments.projectForSchedule(set.id, new Date(floor));
  const made = firstPass.filter((r: Row) => r.status !== 'done').map((r: Row) => new Date(r.extracted_at).getTime()).filter(Number.isFinite);
  const since = made.length ? Math.max(floor, Math.min(...made) - DAY_MS) : floor;
  const K = require('../dashboard/kanban.client.js');
  const ids = firstPass
    .filter((r: Row) => r.status !== 'done' || (r.closed_at && new Date(r.closed_at).getTime() >= since))
    .filter((r: Row) => K.matches(r, { q }))
    .map((r: Row) => Number(r.id));
  return { ids, since: new Date(since).toISOString() };
}

async function forCards(ids: Array<number | string>, { project = null as string | null, q = '', now = new Date() } = {}): Promise<Row> {
  const set = await settings(project);
  let want = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  let scope: Row = { kind: 'board', fromBoard: want.length };
  if (set.found) {
    const extra = await projectCards(set, String(q || ''), now);
    const before = want.length;
    want = [...new Set([...want, ...extra.ids])];
    scope = { kind: 'project', fromBoard: before, added: want.length - before, closedSince: extra.since, windowMaxDays: WINDOW_MAX_DAYS };
  }
  want = want.slice(0, MAX_CARDS);
  const hpd = set.hoursPerDay;
  const rows = await repo.commitments.forSchedule(want);
  const byId = new Map<number, Row>(rows.map((r: Row) => [Number(r.id), r]));
  const lanes = await repo.cardLanes.forCards(want).catch(() => []);
  const { blockedBy } = require('./lanes.ts');
  const blocked = new Map<number, number[]>(lanes.map((r: Row) => [Number(r.commitment_id), blockedBy(r)]));
  const pages = pageDefaults();

  const inputs: Row = {};
  const taskOf = (r: Row, extra: Row = {}) => {
    const card = Number(r.id);
    const fb = pages.get(card) || null;
    const eff = cpm.effective(r, fb);
    const deps = cpm.dependencies({ card, after: eff.after }, blocked.get(card) || [], hpd);
    inputs[card] = {
      estimate: r.estimate ?? null,
      after: cpm.formatAfter(cpm.storedAfter(r)) || null,
      blockedBy: blocked.get(card) || [],
      page: fb ? { slug: fb.slug, estimate: fb.estimate, after: cpm.formatAfter(fb.after) || null } : null,
      estimateFrom: eff.estimateFrom,
      afterFrom: eff.afterFrom,
      project: r.project || null,
      ...extra,
    };
    const status = r.status === 'done' ? 'done' : r.status === 'dropped' ? 'dropped' : 'open';
    return { card, title: r.summary, owner: fb?.owner || null, status, closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null, estimate: eff.estimate, deps };
  };
  const tasks = want.filter((id) => byId.has(id)).map((id) => taskOf(byId.get(id)!));

  // Predecessors not in the view: a closed one joins as done context; an open one stays out (ignored).
  const outside = [...new Set(tasks.flatMap((t: Row) => t.deps.map((d: Row) => Number(d.card))).filter((c: number) => !byId.has(c)))];
  const notShown = new Map<number, string>();
  if (outside.length) {
    for (const r of await repo.commitments.forSchedule(outside)) {
      const id = Number(r.id);
      if (r.status === 'done') tasks.push(taskOf(r, { context: true }));
      else notShown.set(id, r.status === 'dropped' ? 'dismissed' : 'not in this view');
    }
  }

  let schedule: Row;
  try {
    schedule = cpm.schedule({ tasks, hoursPerDay: hpd, start: now, deadline: cpm.parseTime(set.deadline), now, scope: 'board' });
    for (const g of schedule.ignored || []) if (notShown.has(Number(g.on))) g.why = notShown.get(Number(g.on));
    for (const t of schedule.tasks || []) {
      const i = inputs[t.card] || {};
      t.context = Boolean(i.context);
      t.estimateFrom = i.estimateFrom ?? null;
    }
  } catch (e) {
    schedule = { error: (e as Error).message };
  }
  return { cpm: schedule, settings: set, inputs, shown: want.length, scope, computedAt: now.toISOString() };
}

module.exports = { DEFAULT_HOURS_PER_DAY, WINDOW_MAX_DAYS, settings, setSettings, forCards, ScheduleError };
