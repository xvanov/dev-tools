'use strict';

// Plan's kanban columns: which column each card on the board is in, and moving
// a card from one to another (the dashboard's drag and Move menu, `pa card
// move|block|unblock`, the chat's card_move).
//
//   inbox    Inbox: captured, not yet ready to work on
//   next     Next: ready to work on (due within two days, a session prepared
//            to start, or a blocker just delivered), or put here by hand
//   doing    In progress: a Build run or a Run session works on it, or the
//            owner said they are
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
//     guesses (Next for a due date, Inbox) never override a move.
//   - Done is the card's status, so it always wins: a closed card is in Done.
//
// Pure functions first (test/lanes.test.js), then the writes.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;

const LANES = ['inbox', 'next', 'doing', 'on_me', 'waiting', 'done'] as const;
type Lane = (typeof LANES)[number];
/** The columns a placement row can hold (Done is the status). */
const MANUAL = new Set<string>(['inbox', 'next', 'doing', 'on_me', 'waiting']);
const TITLES: Record<Lane, string> = {
  inbox: 'Backlog',
  next: 'Next',
  doing: 'In progress',
  on_me: 'Blocked — on me',
  waiting: 'Blocked — waiting on others',
  done: 'Done',
};
/** Words people and models use for a column, to its key. */
const ALIASES: Record<string, Lane | 'auto'> = {
  inbox: 'inbox', backlog: 'inbox', later: 'inbox',
  next: 'next', ready: 'next', todo: 'next',
  doing: 'doing', 'in-progress': 'doing', in_progress: 'doing', progress: 'doing', wip: 'doing',
  on_me: 'on_me', 'on-me': 'on_me', onme: 'on_me', me: 'on_me', blocked: 'on_me',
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

/** What autoLane decides: the column, why in a few words, and the moment of the fact behind it (null: a guess). */
type Auto = { lane: Lane; why: string; at: string | null };

/**
 * Pure. The column the system puts a board card in (board.ts card: status, build, run_sessions, asks,
 * settled, blockers, unblocked, waitingOn/owedBy, due_at). First rule that matches:
 *   closed → done; a Build run that needs you → on_me; a live Build run → doing; a live Run session → doing;
 *   a question for you → on_me; looks done → on_me; blockers on a person → waiting, only on you → on_me;
 *   owed to you and needed → waiting (on you: on_me); a run that failed or was stopped → on_me; a finished run
 *   not landed yet (card still dispatched) → on_me; dispatched with no Build run (an older run) → doing;
 *   prepared to start, just unblocked, or due within two days → next; else inbox.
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
  if (((c.asks || []) as Row[]).some((p) => p && p.kind === 'dispatch')) return { lane: 'next', why: 'a session is ready to start', at: null };
  if (((c.unblocked || []) as Row[]).length) return { lane: 'next', why: 'unblocked', at: null };
  const due = t(c.due_at);
  if (Number.isFinite(due) && due - nowMs <= DUE_SOON_MS) return { lane: 'next', why: due < nowMs ? 'overdue' : 'due soon', at: null };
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
};

/**
 * Pure. The card's column: its placement row (card_lane) unless a fact newer than the move says another
 * column (autoLane with a time); a closed card is in Done whatever the row says.
 */
function place(c: Row, manual: Row | null | undefined, { now = Date.now() }: { now?: number | string | Date } = {}): Placement {
  const auto = autoLane(c, { now });
  const m = manual && MANUAL.has(String(manual.lane)) ? manual : null;
  if (!m || auto.lane === 'done') return { lane: auto.lane, by: 'auto', why: auto.why, manual: m, overridden: null };
  const mLane = m.lane as Lane;
  const newer = auto.at != null && t(auto.at) > t(m.set_at);
  if (newer && auto.lane !== mLane) return { lane: auto.lane, by: 'auto', why: auto.why, manual: m, overridden: mLane };
  const why = mLane === 'waiting' ? `waiting on ${m.waiting_on || 'someone'}` : mLane === 'on_me' ? (m.need ? `needs: ${m.need}` : 'needs you') : 'placed by you';
  return { lane: mLane, by: 'you', why, manual: m, overridden: null };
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

/**
 * Pure. A move as asked → what to store, or an error. `lane` takes the aliases above; waiting needs who
 * it waits on; follow-up only on waiting, need only on on_me. `parseWhen` reads the follow-up date.
 */
function plan(input: Row, { now = new Date(), parseWhen = null }: { now?: Date; parseWhen?: ((s: string, now: Date) => { at: Date } | null) | null } = {}):
  { ok: true; lane: Lane | 'auto'; waitingOn: string | null; followUpAt: string | null; need: string | null } | { ok: false; error: string } {
  const to = lane(input.lane ?? input.column);
  if (!to) return { ok: false, error: `unknown column "${String(input.lane ?? input.column ?? '')}": one of inbox, next, doing, on_me, waiting, done, auto` };
  const text = (v: unknown, n: number) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s ? s.slice(0, n) : null; };
  const waitingOn = to === 'waiting' ? text(input.waitingOn ?? input.waiting_on, 200) : null;
  if (to === 'waiting' && !waitingOn) return { ok: false, error: 'waiting on whom? give the person or organisation (waiting_on)' };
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
  return { ok: true, lane: to, waitingOn, followUpAt, need };
}

/** Pure. One line for the ledger and the reply: "moved to Blocked — waiting on others: ACME (follow up 2026-12-10)". */
function describe(to: Lane | 'auto', v: { waitingOn?: string | null; followUpAt?: string | null; need?: string | null } = {}) {
  if (to === 'auto') return 'placed automatically again';
  let s = `moved to ${TITLES[to]}`;
  if (to === 'waiting' && v.waitingOn) s += `: ${v.waitingOn}${v.followUpAt ? ` (follow up ${v.followUpAt.slice(0, 10)})` : ''}`;
  if (to === 'on_me' && v.need) s += `: ${v.need}`;
  return s;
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
  const prev = await repo.cardLanes.get(id);
  const C = require('../commitments.ts');
  const reason = input.reason ? ` — ${String(input.reason).replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';
  if (p.lane === 'done') {
    if (prev) await repo.cardLanes.clear(id);
    if (cur.status !== 'done') await C.setStatus(id, 'done');
    return { id: Number(cur.id), lane: 'done', title: TITLES.done, by: actor, waiting_on: null, follow_up_at: null, need: null, was: prev?.lane ?? null, line: describe('done'), status: 'done' };
  }
  if (cur.status === 'done' || cur.status === 'dropped') await C.setStatus(id, 'open');
  const line = describe(p.lane, p) + reason;
  const before = prev ? { lane: prev.lane, waiting_on: prev.waiting_on ?? null, follow_up_at: prev.follow_up_at ?? null, need: prev.need ?? null } : { lane: null };
  const row = await repo.withTx(async (r: any) => {
    const out = p.lane === 'auto' ? (await r.cardLanes.clear(id), null)
      : await r.cardLanes.set(id, { lane: p.lane, waitingOn: p.waitingOn, followUpAt: p.followUpAt, need: p.need, setBy: actor, at: now.toISOString() });
    // touched_at: a person's change (distillation keeps the card), and the board's live event.
    await r.commitments.setCard(id, {}, true);
    const status = cur.status === 'done' || cur.status === 'dropped' ? 'open' : cur.status;
    await r.ledger.insertTransition({ commitmentId: id, from: status, to: status, actor, reason: line, evidenceId: null, before: { edit: before }, at: now.toISOString() });
    return out;
  });
  return {
    id: Number(cur.id), lane: p.lane, title: p.lane === 'auto' ? 'automatic' : TITLES[p.lane], by: actor,
    waiting_on: row?.waiting_on ?? null, follow_up_at: row?.follow_up_at ?? null, need: row?.need ?? null,
    was: prev?.lane ?? null, line, status: cur.status === 'done' || cur.status === 'dropped' ? 'open' : cur.status,
  };
}

/** The placement rows of these cards, keyed by id (the board's input). */
async function forCards(ids: unknown[]): Promise<Map<string, Row>> {
  const rows: Row[] = await require('../repo').cardLanes.forCards(ids.filter((x) => x != null && /^\d+$/.test(String(x))) as number[]);
  return new Map(rows.map((r) => [String(r.commitment_id), r]));
}

module.exports = { LANES, MANUAL, TITLES, RUN_LIVE, RUN_NEEDS_YOU, lane, autoLane, place, waitInfo, plan, describe, move, forCards };
