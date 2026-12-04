'use strict';

// Plan's kanban columns: which column each card on the board is in, and moving
// a card from one to another (the dashboard's drag and Move menu, `pa card
// move|block|unblock`, the chat's card_move).
//
//   inbox    Backlog: everything not started. The ones ready to work on (due
//            within two days, a session prepared to start, a blocker just
//            delivered) are marked `ready` and float to the top; a separate
//            Next column used to hold them (D43). The key stays `inbox`: it is
//            stored in card_lane rows and ledger rows, and the words next,
//            ready, todo and backlog all mean it.
//   doing    In progress: a Build run or a Run session works on it, or the
//            owner said they are
//   blocked  Blocked: waits on other cards (card_lane.blocked_by, sql/056):
//            put here by hand with the card ids. When every one of them is done
//            or dismissed, the card goes back to Backlog by itself, with a
//            ledger row saying so (release, called when a card closes, and the
//            worker's `unblock` pass as a backstop).
//   on_me    Blocked — on me: it needs the owner: a Build run asks or waits
//            for them, a question for them, "looks done — confirm?", a setup
//            step only they can do, a finished or failed run to look at
//   waiting  Blocked — waiting on others: another person or organisation owes
//            something it needs (a blocker the blocks pass found, something
//            owed to the owner, or put here by hand with who it waits on)
//   done     Done: closed (done or dismissed) in the last three days. Moving a
//            card here closes it; moving it out reopens it.
//
// Automatic and manual (the rule, lanes.place):
//   - The system places every card from what it knows (autoLane). Facts that
//     happen at a moment (a run started / asks / ended, a question or "looks
//     done" arrived, a blocker was judged) carry that moment.
//   - A card the owner placed by hand (card_lane, sql/054) stays where they put
//     it, until one of those facts is NEWER than the move and says another
//     column; then the system's column wins and the card says why. The weak
//     guesses (ready for a due date, Backlog) never override a move.
//   - Done is the card's status, so it always wins: a closed card is in Done.
//
// Pure functions first (test/lanes.test.js), then the writes.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;

const LANES = ['inbox', 'doing', 'blocked', 'on_me', 'waiting', 'done'] as const;
type Lane = (typeof LANES)[number];
/** The columns a placement row can hold (Done is the status). A row still saying `next` (before sql/056) is Backlog. */
const MANUAL = new Set<string>(['inbox', 'doing', 'blocked', 'on_me', 'waiting']);
const TITLES: Record<Lane, string> = {
  inbox: 'Backlog',
  doing: 'In progress',
  blocked: 'Blocked',
  on_me: 'Blocked — on me',
  waiting: 'Blocked — waiting on others',
  done: 'Done',
};
/** Who released a Blocked card whose blockers all closed (the placement row's set_by). */
const RELEASER = 'jarvis';
/** Words people and models use for a column, to its key. next, ready and todo were the Next column (D43). */
const ALIASES: Record<string, Lane | 'auto'> = {
  inbox: 'inbox', backlog: 'inbox', later: 'inbox',
  next: 'inbox', ready: 'inbox', todo: 'inbox', to_do: 'inbox', 'to-do': 'inbox',
  doing: 'doing', 'in-progress': 'doing', in_progress: 'doing', progress: 'doing', wip: 'doing',
  blocked: 'blocked', 'blocked-by': 'blocked', blocked_by: 'blocked', depends: 'blocked', 'depends-on': 'blocked', depends_on: 'blocked',
  on_me: 'on_me', 'on-me': 'on_me', onme: 'on_me', me: 'on_me', 'blocked-on-me': 'on_me', blocked_on_me: 'on_me',
  waiting: 'waiting', 'waiting-on-others': 'waiting', waiting_on_others: 'waiting', others: 'waiting',
  done: 'done', closed: 'done',
  auto: 'auto', automatic: 'auto', system: 'auto',
};

/** Build run states that are working on the card (`verifying`: the Loop checks a run that reported done, D38). */
const RUN_LIVE = new Set(['starting', 'running', 'idle', 'verifying']);
/**
 * Build run states that wait on the owner (both stamp waiting_since). `waiting`: the agent asked (pa run ask).
 * `blocked`: the Loop parked it (pa run blocked): it cannot go on without the owner's answer (src/build/loopRun.ts).
 */
const RUN_NEEDS_YOU = new Set(['waiting', 'blocked']);
/** Build run states that ended without landing: the owner looks at the result. */
const RUN_ENDED_BAD = new Set(['failed', 'stopped']);

const DUE_SOON_MS = 2 * 86400_000;

function lane(v: unknown): Lane | 'auto' | null {
  const k = String(v ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  return ALIASES[k] ?? null;
}

const t = (v: unknown): number => {
  if (v == null || v === '') return NaN;
  const n = typeof v === 'number' ? v : v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(n) ? n : NaN;
};
const newest = (xs: unknown[]): number => { const ok = xs.map(t).filter(Number.isFinite); return ok.length ? Math.max(...ok) : NaN; };
const iso = (n: number): string | null => (Number.isFinite(n) ? new Date(n).toISOString() : null);

/** Who a blocker is on, from board.ts's owedBy: a person, or the owner (me / setup). */
type OwedBy = { kind?: string; flag?: string } | null | undefined;
const owed = (b: Row): OwedBy => b?.owedBy as OwedBy;
const onOwner = (b: Row) => owed(b)?.kind === 'me' || owed(b)?.kind === 'system';
const nameOf = (b: Row) => (onOwner(b) ? null : String(b?.who || '').trim() || 'someone unnamed');

/** What autoLane decides: the column, why in a few words, the moment of the fact behind it (null: a guess), and ready (Backlog's top). */
type Auto = { lane: Lane; why: string; at: string | null; ready?: boolean };

/** Pure. Card ids from "12,15", "#12 #15", [12, '15'] or a number: positive integers, once each, in order. */
function cardIds(v: unknown): number[] {
  const parts = Array.isArray(v) ? v : v == null ? [] : String(v).split(/[\s,;]+/);
  const out: number[] = [];
  for (const p of parts) {
    const n = Number(String(p ?? '').trim().replace(/^#/, ''));
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** The cards a placement row waits on (card_lane.blocked_by: "12,15"). */
const blockedBy = (m: Row | null | undefined): number[] => cardIds(m?.blocked_by);
const CLOSED = new Set(['done', 'dropped']);


/**
 * Pure. The column the system puts a board card in (board.ts card: status, build, run_sessions, asks,
 * settled, blockers, unblocked, waitingOn/owedBy, due_at). First rule that matches:
 *   closed → done; a Build run that needs you → on_me; a live Build run → doing; a live Run session → doing;
 *   a question for you → on_me; looks done → on_me; blockers on a person → waiting, only on you → on_me;
 *   owed to you and needed → waiting (on you: on_me); a run that failed or was stopped → on_me; a finished run
 *   not landed yet (card still dispatched) → on_me; dispatched with no Build run (an older run) → doing;
 *   prepared to start, just unblocked, or due within two days → inbox, ready (Backlog's top); else inbox.
 */
function autoLane(c: Row, { now = Date.now() }: { now?: number | string | Date } = {}): Auto {
  const nowMs = t(now) || Date.now();
  if (c.status === 'done' || c.status === 'dropped') return { lane: 'done', why: c.status === 'done' ? 'done' : 'dismissed', at: c.closed_at ? String(c.closed_at) : null };
  const b = c.build as Row | null | undefined;
  const state = String(b?.state || '');
  if (b && RUN_NEEDS_YOU.has(state)) {
    return { lane: 'on_me', why: state === 'blocked' ? `Build run #${b.run} is blocked on you` : `Build run #${b.run} asks you`, at: iso(newest([b.waiting_since, b.started_at])) };
  }
  if (b && RUN_LIVE.has(state)) return { lane: 'doing', why: `Build run #${b.run} is ${state === 'idle' ? 'idle' : state === 'verifying' ? 'being checked' : 'working'}`, at: iso(t(b.started_at)) };
  const sessions = (c.run_sessions || []) as Row[];
  if (sessions.length) return { lane: 'doing', why: sessions.length > 1 ? `${sessions.length} Run sessions work on it` : 'a Run session works on it', at: iso(newest(sessions.map((s) => s.since))) };
  const asks = ((c.asks || []) as Row[]).filter((p) => p && p.kind !== 'dispatch');
  if (asks.length) return { lane: 'on_me', why: 'a question for you', at: iso(newest(asks.map((p) => p.created_at))) };
  if (c.settled) return { lane: 'on_me', why: 'looks done — confirm?', at: iso(t((c.settled as Row).created_at)) };
  const blockers = (c.blockers || []) as Row[];
  if (blockers.length) {
    const people = [...new Set(blockers.map(nameOf).filter(Boolean))] as string[];
    const at = iso(newest(blockers.map((x) => (x.block as Row | undefined)?.judged_at ?? x.occurred_at)));
    if (people.length) return { lane: 'waiting', why: `waiting on ${people.join(', ')}`, at };
    return { lane: 'on_me', why: 'a step only you can do', at };
  }
  if (c.waitingOn) {
    const at = iso(t((c.block as Row | undefined)?.judged_at) || t(c.occurred_at));
    if (onOwner(c)) return { lane: 'on_me', why: owed(c)?.flag || 'on you', at };
    return { lane: 'waiting', why: `waiting on ${String(c.who || '').trim() || 'someone unnamed'}`, at };
  }
  if (b && RUN_ENDED_BAD.has(state) && c.status === 'dispatched') return { lane: 'on_me', why: `Build run #${b.run} ${state}`, at: iso(t(b.ended_at)) };
  if (b && state === 'done' && c.status === 'dispatched') return { lane: 'on_me', why: `Build run #${b.run} finished: review and land or close`, at: iso(t(b.ended_at)) };
  if (c.status === 'dispatched' && !b) return { lane: 'doing', why: 'dispatched to an agent', at: null };
  if (((c.asks || []) as Row[]).some((p) => p && p.kind === 'dispatch')) return { lane: 'inbox', why: 'a session is ready to start', at: null, ready: true };
  if (((c.unblocked || []) as Row[]).length) return { lane: 'inbox', why: 'unblocked', at: null, ready: true };
  const due = t(c.due_at);
  if (Number.isFinite(due) && due - nowMs <= DUE_SOON_MS) return { lane: 'inbox', why: due < nowMs ? 'overdue' : 'due soon', at: null, ready: true };
  return { lane: 'inbox', why: 'not started', at: null };
}

/** Where a card is and why: by 'auto' or 'you' (a placement row), and a placement the system overrode. */
type Placement = {
  lane: Lane;
  by: 'auto' | 'you';
  why: string;
  manual: Row | null;
  /** The owner's placement, overridden because something newer happened (the column it said). */
  overridden: Lane | null;
  /** In Backlog and ready to work on (due soon, a session prepared, just unblocked): the top of the column. */
  ready?: boolean;
};

/** Pure. "#12, #15": card ids as the card shows them. */
const refs = (ids: number[]) => ids.map((n) => `#${n}`).join(', ');

/**
 * Pure. The card's column: its placement row (card_lane) unless a fact newer than the move says another
 * column (autoLane with a time); a closed card is in Done whatever the row says. A row in Blocked whose
 * blockers the card knows (`c.waits_on`: [{id, status}], the board's) and that are all closed is Backlog
 * (release writes that down too; this keeps the board right until it has). A row the system wrote when
 * it released a card (set_by jarvis) is Backlog, ready, and the system's.
 */
function place(c: Row, manual: Row | null | undefined, { now = Date.now() }: { now?: number | string | Date } = {}): Placement {
  const auto = autoLane(c, { now });
  const lane0 = manual?.lane === 'next' ? 'inbox' : manual?.lane;
  const m = manual && MANUAL.has(String(lane0)) ? manual : null;
  const ready = (l: Lane) => (l === 'inbox' && auto.ready ? { ready: true } : {});
  if (!m || auto.lane === 'done') return { lane: auto.lane, by: 'auto', why: auto.why, manual: m, overridden: null, ...ready(auto.lane) };
  const mLane = lane0 as Lane;
  const newer = auto.at != null && t(auto.at) > t(m.set_at);
  if (newer && auto.lane !== mLane) return { lane: auto.lane, by: 'auto', why: auto.why, manual: m, overridden: mLane, ...ready(auto.lane) };
  if (mLane === 'blocked') {
    const waits = (Array.isArray(c.waits_on) ? c.waits_on : []) as Row[];
    if (waits.length && waits.every((w) => CLOSED.has(String(w.status)) || w.missing)) {
      return { lane: 'inbox', by: 'auto', why: `unblocked: ${refs(waits.map((w) => Number(w.id)))} closed`, manual: m, overridden: null, ready: true };
    }
  }
  if (mLane === 'inbox' && m.set_by === RELEASER) {
    return { lane: 'inbox', by: 'auto', why: blockedBy(m).length ? `unblocked: ${refs(blockedBy(m))} closed` : 'unblocked', manual: m, overridden: null, ready: true };
  }
  const why = mLane === 'waiting' ? `waiting on ${m.waiting_on || 'someone'}`
    : mLane === 'on_me' ? (m.need ? `needs: ${m.need}` : 'needs you')
      : mLane === 'blocked' ? `waits on ${refs(blockedBy(m)) || 'another card'}` : 'placed by you';
  return { lane: mLane, by: 'you', why, manual: m, overridden: null, ...ready(mLane) };
}

/**
 * Pure. Would `id` waiting on `by` close a loop? `edges`: each Blocked card's blockers (card id →
 * ids). Returns the loop as ids (`[id, …, id]`) or null. A card waiting on itself is a loop of one.
 */
function cycle(id: number, by: number[], edges: Map<number, number[]>): number[] | null {
  const seen = new Set<number>();
  const walk = (n: number, path: number[]): number[] | null => {
    if (n === id) return [...path, n];
    if (seen.has(n)) return null;
    seen.add(n);
    for (const x of edges.get(n) || []) {
      const hit = walk(x, [...path, n]);
      if (hit) return hit;
    }
    return null;
  };
  for (const b of by) {
    const hit = walk(b, [id]);
    if (hit) return hit;
  }
  return null;
}

/**
 * Pure. Days a waiting card has waited (since it was placed, or since its blocker was judged) and whether
 * its follow-up date has passed.
 */
function waitInfo(c: Row, manual: Row | null | undefined, { now = Date.now() }: { now?: number | string | Date } = {}) {
  const nowMs = t(now) || Date.now();
  const since = t(manual?.set_at) || newest(((c.blockers || []) as Row[]).map((x) => (x.block as Row | undefined)?.judged_at)) || t((c.block as Row | undefined)?.judged_at) || t(c.occurred_at);
  const follow = t(manual?.follow_up_at);
  return {
    since: iso(since),
    days: Number.isFinite(since) ? Math.max(0, Math.floor((nowMs - since) / 86400_000)) : null,
    follow_up_at: iso(follow),
    follow_up_due: Number.isFinite(follow) && follow <= nowMs,
  };
}

/** At most this many cards one card waits on. */
const MAX_BLOCKERS = 20;

/**
 * Pure. A move as asked → what to store, or an error. `lane` takes the aliases above; waiting needs who
 * it waits on; blocked needs the card ids it waits on (`by`); follow-up only on waiting, need only on
 * on_me. `parseWhen` reads the follow-up date. Whether the blockers exist, are open and make no loop is
 * move's check (it reads the database).
 */
function plan(input: Row, { now = new Date(), parseWhen = null }: { now?: Date; parseWhen?: ((s: string, now: Date) => { at: Date } | null) | null } = {}):
  { ok: true; lane: Lane | 'auto'; waitingOn: string | null; followUpAt: string | null; need: string | null; blockedBy: number[] } | { ok: false; error: string } {
  const to = lane(input.lane ?? input.column);
  if (!to) return { ok: false, error: `unknown column "${String(input.lane ?? input.column ?? '')}": one of backlog, doing, blocked, on_me, waiting, done, auto` };
  const text = (v: unknown, n: number) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s ? s.slice(0, n) : null; };
  const waitingOn = to === 'waiting' ? text(input.waitingOn ?? input.waiting_on, 200) : null;
  if (to === 'waiting' && !waitingOn) return { ok: false, error: 'waiting on whom? give the person or organisation (waiting_on)' };
  const by = to === 'blocked' ? cardIds(input.by ?? input.blockedBy ?? input.blocked_by) : [];
  if (to === 'blocked' && !by.length) return { ok: false, error: 'blocked by which card? give the card ids it waits on (by: 12,15)' };
  if (by.length > MAX_BLOCKERS) return { ok: false, error: `at most ${MAX_BLOCKERS} cards to wait on` };
  const need = to === 'on_me' ? text(input.need, 500) : null;
  let followUpAt: string | null = null;
  const fu = text(input.followUp ?? input.follow_up, 80);
  if (fu && to !== 'waiting') return { ok: false, error: 'a follow-up date belongs to a card waiting on others' };
  if (fu) {
    const read = parseWhen || require('../util/when.ts').parseWhen;
    const w = /^\d{4}-\d{2}-\d{2}$/.test(fu) ? { at: new Date(`${fu}T09:00:00`) } : read(fu.replace(/^(on|by)\s+/i, ''), now);
    if (!w || Number.isNaN(w.at.getTime())) return { ok: false, error: `cannot read the follow-up date "${fu}": try friday, next week, 3d or 2026-12-10` };
    followUpAt = w.at.toISOString();
  }
  return { ok: true, lane: to, waitingOn, followUpAt, need, blockedBy: by };
}

/** Pure. One line for the ledger and the reply: "moved to Blocked — waiting on others: ACME (follow up 2026-12-10)". */
function describe(to: Lane | 'auto', v: { waitingOn?: string | null; followUpAt?: string | null; need?: string | null; blockedBy?: number[] | null } = {}) {
  if (to === 'auto') return 'placed automatically again';
  let s = `moved to ${TITLES[to]}`;
  if (to === 'waiting' && v.waitingOn) s += `: ${v.waitingOn}${v.followUpAt ? ` (follow up ${v.followUpAt.slice(0, 10)})` : ''}`;
  if (to === 'on_me' && v.need) s += `: ${v.need}`;
  if (to === 'blocked' && v.blockedBy?.length) s += `: waits on ${refs(v.blockedBy)}`;
  return s;
}

/**
 * Pure. Which Blocked rows can go back to Backlog: every card they wait on is closed (done or dismissed)
 * or gone. `statusOf`: card id → status (absent: the card is gone). Returns each with the ledger line.
 */
function releasable(rows: Row[], statusOf: Map<number, string>): Array<{ row: Row; line: string }> {
  const out: Array<{ row: Row; line: string }> = [];
  for (const r of rows) {
    if (r.lane !== 'blocked') continue;
    const by = blockedBy(r);
    if (!by.length) continue;
    const st = by.map((n) => statusOf.get(n));
    if (!st.every((s) => s == null || CLOSED.has(s))) continue;
    const words = by.map((n, i) => `#${n} ${st[i] == null ? 'gone' : st[i] === 'done' ? 'done' : 'dismissed'}`);
    out.push({ row: r, line: `unblocked: ${words.join(', ')} — back to Backlog` });
  }
  return out;
}

// ---- writes -----------------------------------------------------------------

/**
 * Moves a card to a column (or back to automatic placement) as `actor`, and records it: a placement row
 * (card_lane) and a same-status ledger row whose before.edit.lane is the placement it replaced, so the
 * move is in `pa ledger <id>` with the card's other changes. Done closes the card (ledger, as Done does);
 * any other column reopens a closed card first.
 * @returns {{id, lane, title, by, waiting_on, follow_up_at, need, was, line, status}}
 */
async function move(id: number | string, input: Row, { actor = 'you', now = new Date() }: { actor?: string; now?: Date } = {}) {
  const repo = require('../repo');
  const p = plan(input, { now });
  if (!p.ok) throw Object.assign(new Error(p.error), { status: 400 });
  const cur = await repo.commitments.byId(id);
  if (!cur) throw Object.assign(new Error(`no commitment #${id}`), { status: 404 });
  if (p.lane === 'blocked') await checkBlockers(Number(cur.id), p.blockedBy);
  const prev = await repo.cardLanes.get(id);
  const C = require('../commitments.ts');
  const reason = input.reason ? ` — ${String(input.reason).replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';
  if (p.lane === 'done') {
    if (prev) await repo.cardLanes.clear(id);
    if (cur.status !== 'done') await C.setStatus(id, 'done');
    return { id: Number(cur.id), lane: 'done', title: TITLES.done, by: actor, waiting_on: null, follow_up_at: null, need: null, blocked_by: [], was: prev?.lane ?? null, line: describe('done'), status: 'done' };
  }
  if (cur.status === 'done' || cur.status === 'dropped') await C.setStatus(id, 'open');
  const line = describe(p.lane, p) + reason;
  const before = prev ? { lane: prev.lane, waiting_on: prev.waiting_on ?? null, follow_up_at: prev.follow_up_at ?? null, need: prev.need ?? null, blocked_by: prev.blocked_by ?? null } : { lane: null };
  const row = await repo.withTx(async (r: any) => {
    const out = p.lane === 'auto' ? (await r.cardLanes.clear(id), null)
      : await r.cardLanes.set(id, { lane: p.lane, waitingOn: p.waitingOn, followUpAt: p.followUpAt, need: p.need, blockedBy: p.blockedBy.length ? p.blockedBy.join(',') : null, setBy: actor, at: now.toISOString() });
    // touched_at: a person's change (distillation keeps the card), and the board's live event.
    await r.commitments.setCard(id, {}, true);
    const status = cur.status === 'done' || cur.status === 'dropped' ? 'open' : cur.status;
    await r.ledger.insertTransition({ commitmentId: id, from: status, to: status, actor, reason: line, evidenceId: null, before: { edit: before }, at: now.toISOString() });
    return out;
  });
  return {
    id: Number(cur.id), lane: p.lane, title: p.lane === 'auto' ? 'automatic' : TITLES[p.lane], by: actor,
    waiting_on: row?.waiting_on ?? null, follow_up_at: row?.follow_up_at ?? null, need: row?.need ?? null, blocked_by: blockedBy(row),
    was: prev?.lane ?? null, line, status: cur.status === 'done' || cur.status === 'dropped' ? 'open' : cur.status,
  };
}

/**
 * Refuses blockers that would make a Blocked card wrong: the card itself, a card that does not exist or
 * is already closed, or a loop (#12 waits on #15 waits on #12). A blocker that is itself Blocked is fine.
 */
async function checkBlockers(id: number, by: number[]) {
  const repo = require('../repo');
  const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });
  if (by.includes(id)) throw bad(`#${id} cannot wait on itself`);
  const found: Row[] = await repo.commitments.forPage(by);
  const byId = new Map(found.map((c) => [Number(c.id), c]));
  const missing = by.filter((n) => !byId.has(n));
  if (missing.length) throw bad(`no card ${refs(missing)}`);
  const closed = by.filter((n) => CLOSED.has(String(byId.get(n)?.status)));
  if (closed.length) throw bad(`${refs(closed)} ${closed.length === 1 ? 'is' : 'are'} already closed: nothing to wait on`);
  const edges = new Map<number, number[]>();
  for (const r of (await repo.cardLanes.blocked()) as Row[]) if (Number(r.commitment_id) !== id) edges.set(Number(r.commitment_id), blockedBy(r));
  const loop = cycle(id, by, edges);
  if (loop) throw bad(`that would be a loop: ${loop.map((n) => `#${n}`).join(' waits on ')}`);
}

/**
 * Sends Blocked cards back to Backlog when every card they wait on is closed: their placement becomes
 * Backlog (set_by jarvis, the move's time kept, so a newer fact still wins as before) and a same-status
 * ledger row says why. `closedId`: only the cards waiting on that one (a card just closed:
 * ledger.transition); without it, every Blocked card (the worker's `unblock` pass).
 * @returns {Promise<Array<{id: number, line: string}>>}
 */
async function release(closedId: number | string | null = null, { now = new Date() }: { now?: Date } = {}) {
  const repo = require('../repo');
  let rows: Row[] = await repo.cardLanes.blocked();
  if (closedId != null) rows = rows.filter((r) => blockedBy(r).includes(Number(closedId)));
  if (!rows.length) return [];
  const ids = [...new Set(rows.flatMap(blockedBy))];
  const found: Row[] = await repo.commitments.forPage(ids);
  const statusOf = new Map(found.map((c) => [Number(c.id), String(c.status)]));
  const out: Array<{ id: number; line: string }> = [];
  for (const { row, line } of releasable(rows, statusOf)) {
    const id = Number(row.commitment_id);
    const done = await repo.withTx(async (r: any) => {
      const cur = await r.cardLanes.get(id);
      if (!cur || cur.lane !== 'blocked' || cur.blocked_by !== row.blocked_by) return false; // moved meanwhile
      const card = await r.commitments.byId(id);
      if (!card) return false;
      await r.cardLanes.set(id, { lane: 'inbox', waitingOn: null, followUpAt: null, need: null, blockedBy: cur.blocked_by, setBy: RELEASER, at: cur.set_at });
      await r.ledger.insertTransition({ commitmentId: id, from: card.status, to: card.status, actor: RELEASER, reason: line, evidenceId: null,
        before: { edit: { lane: 'blocked', waiting_on: null, follow_up_at: null, need: null, blocked_by: cur.blocked_by } }, at: now.toISOString() });
      return true;
    });
    if (done) out.push({ id, line });
  }
  return out;
}

/** The cards Blocked cards (and ones just released) wait on, as the board shows them: commitments.forPage rows. */
async function blockerCards(rows: Row[]): Promise<Row[]> {
  const ids = [...new Set(rows.filter((r) => r.lane === 'blocked' || r.set_by === RELEASER).flatMap(blockedBy))];
  if (!ids.length) return [];
  return require('../repo').commitments.forPage(ids);
}

/**
 * The board as the dashboard draws it (dashboard/board.ts build over the state /api/state gathers, minus
 * drafts, sources, notifications and spend): the chat's `board` tool and the pages read it. Built at
 * most every 15 s (a pages pass resolves every page).
 */
let boardMemo: { at: number; p: Promise<Row> } | null = null;
async function boardNow({ fresh = false }: { fresh?: boolean } = {}): Promise<Row> {
  if (!fresh && boardMemo && Date.now() - boardMemo.at < 15_000) return boardMemo.p;
  const p = (async () => {
    const repo = require('../repo');
    const s: Row = { ...(await require('../brief').gather({ horizonDays: 7, allCards: true })) };
    s.looksDone = await require('../ledger/reconcile.ts').proposals().catch(() => []);
    s.needsYou = await require('../proposals').pending().catch(() => []);
    await require('../dashboard/cards.ts').enrich(s).catch(() => {});
    s.blocks = await require('./blocks.ts').forBoard().catch(() => []);
    s.lanes = await repo.cardLanes.forCards(((s.commitments || []) as Row[]).map((c) => c.id)).catch(() => []);
    s.blockerCards = await blockerCards(s.lanes as Row[]).catch(() => undefined);
    return require('../dashboard/board.ts').build(s);
  })();
  boardMemo = { at: Date.now(), p };
  p.catch(() => { if (boardMemo?.p === p) boardMemo = null; });
  return p;
}

/**
 * Pure. What a card's column says to someone reading a page or the chat: {lane, title, why, need,
 * waiting_on, waits_on}. `c`: a board card (after build), or null with only a placement row.
 */
function laneView(c: Row | null, manual: Row | null): Row | null {
  if (c?.lane) {
    const placement = (c.placement || {}) as Row;
    const v: Row = { lane: c.lane, title: TITLES[c.lane as Lane] || c.lane, why: c.lane_why || null };
    if (c.lane === 'on_me') v.need = placement.need || (c.lane_by === 'auto' ? c.lane_why : null) || null;
    if (c.lane === 'waiting') v.waiting_on = placement.waiting_on || [...new Set(((c.blockers || []) as Row[]).map((b) => b.who).filter(Boolean))].join(', ') || c.who || null;
    if (c.lane === 'blocked') v.waits_on = ((c.waits_on || []) as Row[]).map((w) => ({ id: Number(w.id), summary: w.summary ?? null, status: w.status ?? null, ...(w.lane ? { lane: w.lane } : {}) }));
    if (c.lane_ready) v.ready = true;
    return v;
  }
  if (!manual) return null;
  const l = manual.lane === 'next' ? 'inbox' : String(manual.lane);
  if (!MANUAL.has(l)) return null;
  const v: Row = { lane: l, title: TITLES[l as Lane], why: null };
  if (l === 'on_me') v.need = manual.need || null;
  if (l === 'waiting') v.waiting_on = manual.waiting_on || null;
  if (l === 'blocked') v.waits_on = blockedBy(manual).map((id) => ({ id, summary: null, status: null }));
  return v;
}

/**
 * Each of these cards' column now, keyed by id (laneView): the board's when the card is on it, else its
 * placement row, else nothing (the card's own status says the rest). For pages (src/pages).
 */
async function ofCards(ids: Array<number | string>): Promise<Map<number, Row>> {
  const want = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map<number, Row>();
  if (!want.length) return out;
  const board = await boardNow().catch(() => null);
  const onBoard = new Map((((board?.onMe || []) as Row[]).filter((c) => !c.standalone)).map((c) => [Number(c.id), c]));
  const rest = want.filter((n) => !onBoard.has(n));
  const rows: Row[] = rest.length ? await require('../repo').cardLanes.forCards(rest).catch(() => []) : [];
  const manual = new Map(rows.map((r) => [Number(r.commitment_id), r]));
  // Blocker titles for the cards not on the board.
  const extra = await blockerCards(rows).catch(() => []);
  const title = new Map((extra as Row[]).map((r) => [Number(r.id), r]));
  for (const id of want) {
    const v = laneView(onBoard.get(id) || null, manual.get(id) || null);
    if (!v) continue;
    if (v.waits_on) {
      for (const w of v.waits_on as Row[]) {
        const t0 = title.get(Number(w.id));
        if (w.summary == null && t0) Object.assign(w, { summary: t0.summary, status: t0.status });
      }
    }
    out.set(id, v);
  }
  return out;
}

/** The placement rows of these cards, keyed by id (the board's input). */
async function forCards(ids: unknown[]): Promise<Map<string, Row>> {
  const rows: Row[] = await require('../repo').cardLanes.forCards(ids.filter((x) => x != null && /^\d+$/.test(String(x))) as number[]);
  return new Map(rows.map((r) => [String(r.commitment_id), r]));
}

module.exports = { LANES, MANUAL, TITLES, RELEASER, RUN_LIVE, RUN_NEEDS_YOU, lane, cardIds, blockedBy, autoLane, place, cycle, waitInfo, plan, describe, releasable, laneView, move, checkBlockers, release, blockerCards, boardNow, ofCards, forCards };
