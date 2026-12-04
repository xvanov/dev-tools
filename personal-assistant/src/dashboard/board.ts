'use strict';

// The Today board as columns, built once on the server so the rule is tested
// rather than spread over the page (test/board.test.js). Pure: it reads the
// state /api/state already gathered (after cards.enrich) and returns
//
//   { onMe, waiting, counts }
//
// The board is your to-do list. What someone owes you is on it only when it
// blocks you (s.blocks, commitments/blocks.js): attached to the task it holds
// up as `blockers` (the task is `blocked`), or its own card (`waitingOn`) when
// no task of yours is it. A blocker that closed in the last days is listed on
// its task as `unblocked`. The rest of what people owe you is `waiting`: not
// drawn on the page.
//
// One card per commitment, shown once. The page used to draw "Needs you",
// "Looks done?", "On you" and "From your own work" as separate columns from
// separate queries, so one ask could sit in three of them. Now everything
// about a commitment is attached to its one card:
//
//   settled  a "Looks done?" proposal (src/ledger/reconcile.js): the card goes
//            to On me, under "Looks done — confirm?", whatever its direction —
//            confirming is yours to do.
//   asks     prepared actions and questions (src/proposals) other than a
//            follow-up: the card goes to On me.
//   chase    the "when should I follow up?" question (durable chase task):
//            a control on the card, which stays where it is (Waiting on
//            others). It has a default, so it is not a to-do.
//
// On me is everything you must act on or confirm: your asks, then the ones
// that look done. Waiting on others is the rest of what is owed to you. A
// note from your own work (s.selfNotes) is on the board only when something on
// it needs you; the rest is not drawn (Plan no longer lists them). A proposal with no commitment (a run to land) is its own card on On me.
// Two cards from the same source item with the same words are one card.
//
// Every card on On me also gets its Plan kanban column (`lane`, src/commitments/lanes.ts): automatic,
// or where you put it (s.lanes), with why, and `lane_ready` for a Backlog card ready to work on (the top
// of the column). A card in Blocked gets `waits_on`: the cards it waits on (s.blockerCards: id, summary,
// status, and their own column when they are on the board). counts.lanes has the column sizes (Done:
// the page's closed list).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;

/** The dashboard state build() reads (server.js's /api/state). */
type State = { commitments?: Row[]; selfNotes?: { items?: Row[] }[]; needsYou?: Row[]; looksDone?: Row[]; blocks?: Row[]; lanes?: Row[]; blockerCards?: Row[] };
/** A board card: a commitment row plus what the board hangs on it. */
type Card = Row & {
  asks: Row[];
  chase: Row | null;
  settled: Row | null;
  blockers: Card[];
  unblocked: Row[];
  pos: number;
  selfNote?: boolean;
  standalone?: boolean;
  also?: unknown[];
  alsoIn?: unknown[];
  block?: Row;
  column?: string;
  group?: string;
  blocked?: boolean;
  waitingOn?: boolean;
  owedBy?: { kind: string; label: string; flag: string };
  lane?: string;
  lane_by?: string;
  lane_why?: string;
  lane_overridden?: string | null;
  lane_ready?: boolean;
  waits_on?: Row[];
  placement?: Row | null;
  wait?: Row;
};
/** A card before build() has placed it (blockers, unblocked, pos come later). */
const asCard = (o: Row) => o as Card;

const at = (x: unknown) => new Date((x || 0) as string | number).getTime();

function norm(s: unknown) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function isChase(p: Row) {
  return (p?.payload as Row | undefined)?.on === 'cadence';
}

// A card for a commitment the board's own query did not return (past its
// limit, or a self-note): built from what the proposal row carries.
function synth(p: Row, from: string) {
  return {
    id: p.commitment_id,
    summary: from === 'settled' ? p.summary : p.commitment_summary || p.title,
    direction: p.direction || (isChase(p) ? 'owed_to_me' : 'owed_by_me'),
    status: 'open',
    who: p.who,
    source: p.source,
    project: p.project,
    occurred_at: p.occurred_at || p.created_at,
    links: p.links,
    sessions: p.sessions,
    context: p.context,
    context_at: p.context_at,
    item_id: p.item_id,
    synthesized: true,
  };
}

/**
 * Who a blocker is really on (commitment_block.owner, sql/040), in the
 * words the card uses. Never "Someone owes you": a setup step or your own
 * action is on you, and a person nobody named is said to be unnamed (card
 * #6757 was the PA's own "I'll set up the factory" read as owed by someone).
 *   label  the line on the task's blocker list: "<label>: <summary>"
 *   flag   the short flag on the card
 */
function owedBy(owner: unknown, who: unknown) {
  const name = String(who || '').trim();
  if (owner === 'system') return { kind: 'system', label: 'Setup needed (on you)', flag: 'setup needed' };
  if (owner === 'me') return { kind: 'me', label: 'On you', flag: 'on you' };
  if (name) return { kind: 'person', label: `${name} owes you`, flag: `waiting on ${name}` };
  return { kind: 'person', label: 'Owed to you (who is not known)', flag: 'waiting on someone unnamed' };
}

function dueRank(c: Row, now: Date | string | number) {
  if (!c.due_at) return 2;
  const d = new Date(c.due_at as string);
  const today = new Date(now);
  today.setHours(23, 59, 59, 999);
  return d <= today ? 0 : 1;
}

/**
 * @param {object} s the dashboard state: commitments, selfNotes, needsYou, looksDone
 * @param {{now?: number}} [o]
 */
function build(s: State, { now = Date.now() }: { now?: Date | string | number } = {}) {
  const cards = new Map<string, Card>(); // id → card
  const order = new Map<string, number>(); // id → position in the board query (its sort)
  for (const c of s.commitments || []) {
    const id = String(c.id);
    if (cards.has(id)) continue;
    order.set(id, order.size);
    cards.set(id, asCard({ ...c, asks: [], chase: null, settled: null }));
  }
  const groups = (s.selfNotes || []).map((g: { items?: Row[] }) => ({ ...g, items: [...(g.items || [])] }));
  for (const g of groups) {
    for (const c of g.items) {
      const id = String(c.id);
      if (cards.has(id)) continue;
      cards.set(id, asCard({ ...c, asks: [], chase: null, settled: null, selfNote: true }));
    }
  }
  const cardFor = (p: Row, from: string): Card => {
    const id = String(p.commitment_id);
    if (!cards.has(id)) cards.set(id, asCard({ ...synth(p, from), asks: [], chase: null, settled: null }));
    return cards.get(id) as Card;
  };

  const standalone: Row[] = [];
  const seenAsk = new Set<string>();
  for (const p of s.needsYou || []) {
    if (seenAsk.has(String(p.id))) continue;
    seenAsk.add(String(p.id));
    if (p.commitment_id == null) {
      standalone.push({ id: `p${p.id}`, standalone: true, summary: p.title, asks: [p], occurred_at: p.created_at });
      continue;
    }
    const card = cardFor(p, 'ask');
    if (isChase(p)) {
      // Two follow-up questions on one ask (should not happen): the newest.
      if (!card.chase || at(p.created_at) > at(card.chase.created_at)) card.chase = p;
    } else card.asks.push(p);
  }
  for (const p of s.looksDone || []) {
    const card = cardFor(p, 'settled');
    if (!card.settled || at(p.created_at) > at(card.settled.created_at)) card.settled = p;
  }

  // Same source item, same words: one card. The first one seen is kept (the
  // board's own order, so an ask before a note) and takes the other's
  // proposals; `also` lists the ids folded into it.
  const byText = new Map<string, Card>();
  for (const [id, c] of [...cards]) {
    if (c.item_id == null) continue;
    const k = `${c.item_id}|${c.direction}|${norm(c.summary)}`;
    const keep = byText.get(k);
    if (!keep) {
      byText.set(k, c);
      continue;
    }
    keep.asks.push(...c.asks);
    keep.chase = keep.chase || c.chase;
    keep.settled = keep.settled || c.settled;
    keep.also = [...(keep.also || []), c.id];
    if (c.alsoIn?.length) keep.alsoIn = [...(keep.alsoIn || []), ...c.alsoIn];
    cards.delete(id);
  }

  const needsMe = (c: Card) => Boolean(c.settled) || c.asks.length > 0;
  // What people owe you, read as "does it block me?" (commitments/blocks.js).
  // Not judged yet counts as blocking with no task: shown, not lost.
  const blockOf = new Map((s.blocks || []).map((b) => [String(b.blocker_id), b]));
  const onMe: Card[] = [];
  const waiting: Card[] = [];
  for (const c of cards.values()) Object.assign(c, { blockers: [], unblocked: [] });
  for (const [id, c] of cards) {
    if (c.selfNote && !needsMe(c)) continue; // not on the board unless it needs you
    c.pos = order.get(id) ?? order.size + 1;
    if (c.direction !== 'owed_to_me') {
      onMe.push(c);
      continue;
    }
    const b: Row = blockOf.get(id) || { verdict: 'blocks', task_id: null, why: null, pending: true };
    c.block = b;
    // No counterparty on the commitment: the name the blocks pass read from the message.
    // A counterparty on the commitment is a person whatever the pass said.
    const counterparty = Boolean(c.who);
    if (!c.who && b.who) c.who = b.who;
    c.owedBy = owedBy(counterparty ? 'person' : b.owner, c.who);
    const task = b.verdict === 'blocks' && b.task_id != null ? cards.get(String(b.task_id)) : null;
    if (task && task.direction !== 'owed_to_me' && !task.selfNote) {
      // Shown on the task it holds up, not as a card of its own.
      task.blockers.push(c);
      c.column = 'blocker';
    } else if (b.verdict === 'blocks' || c.asks.length) {
      c.waitingOn = b.verdict === 'blocks';
      onMe.push(c);
    } else {
      // Their work, not needed for yours: off the board.
      c.column = 'waiting';
      waiting.push(c);
    }
  }
  // A blocker that closed (they delivered) shows on its task as unblocked.
  for (const b of s.blocks || []) {
    if (b.status !== 'done' || b.task_id == null) continue;
    const task = cards.get(String(b.task_id));
    if (task && task.direction !== 'owed_to_me') task.unblocked.push(b);
  }
  for (const c of onMe) {
    c.column = 'onMe';
    c.blocked = c.blockers.length > 0;
    c.group = c.settled && !c.asks.length ? 'settled' : c.blocked || c.waitingOn ? 'blocked' : 'todo';
  }
  onMe.push(...standalone.map((c) => asCard({ ...c, blockers: [], unblocked: [], column: 'onMe', group: 'todo', pos: -1 })));

  // Real to-dos first — due, then ready to start (an offer waiting), then the
  // rest in the board's order — and the ones that look done last.
  // Blocked ones after the rest of the to-dos; one just unblocked goes up.
  const rank = (c: Card) => (c.group === 'settled' ? 10 : c.group === 'blocked' ? 5 : 0) +
    (c.standalone ? 0 : dueRank(c, now) === 0 || c.unblocked?.length ? 0 : c.asks.length ? 1 : 2);
  onMe.sort((a, b) => rank(a) - rank(b) || (a.group === 'settled' ? (Number(b.settled?.confidence) || 0) - (Number(a.settled?.confidence) || 0) : 0) || a.pos - b.pos);
  waiting.sort((a, b) => a.pos - b.pos);

  // Plan's kanban column for each card (src/commitments/lanes.ts): the system's, or where you put it
  // (s.lanes, card_lane) until something newer happens to the card. A standalone ask is on you.
  const L = require('../commitments/lanes.ts');
  const placed = new Map((s.lanes || []).map((r) => [String(r.commitment_id), r]));
  const lanes: Record<string, number> = Object.fromEntries(L.LANES.map((k: string) => [k, 0]));
  const blockerRow = new Map((s.blockerCards || []).map((r) => [Number(r.id), r]));
  const onBoard = new Map(onMe.map((c) => [String(c.id), c]));
  for (const c of onMe) {
    const manual = c.standalone ? null : placed.get(String(c.id)) || null;
    const by: number[] = L.blockedBy(manual);
    if (by.length) {
      c.waits_on = by.map((id) => {
        const r = blockerRow.get(id);
        // Not found among the fetched blockers: gone (deleted). Not fetched at all: unknown, not closed.
        return r ? { id, summary: r.summary, status: r.status } : { id, summary: null, status: null, ...(Array.isArray(s.blockerCards) ? { missing: true } : {}) };
      });
    }
  }
  for (const c of onMe) {
    const manual = c.standalone ? null : placed.get(String(c.id)) || null;
    const p = c.standalone ? { lane: 'on_me', by: 'auto', why: 'a question for you', manual: null, overridden: null } : L.place(c, manual, { now });
    c.lane = p.lane;
    c.lane_by = p.by;
    c.lane_why = p.why;
    c.lane_overridden = p.overridden;
    if (p.ready) c.lane_ready = true;
    c.placement = p.by === 'you' ? manual : null;
    if (p.lane === 'waiting') c.wait = L.waitInfo(c, c.placement, { now });
    lanes[p.lane] = (lanes[p.lane] || 0) + 1;
  }
  // A blocker that is on the board says its column ("#12 is itself Blocked").
  for (const c of onMe) for (const w of c.waits_on || []) { const b = onBoard.get(String(w.id)); if (b?.lane) w.lane = b.lane; }

  const todo = onMe.filter((c) => c.group === 'todo').length;
  const blocked = onMe.filter((c) => c.group === 'blocked').length;
  return {
    onMe,
    waiting,
    counts: { onMe: onMe.length, todo, blocked, settled: onMe.length - todo - blocked, waiting: waiting.length, lanes },
  };
}

module.exports = { build, norm, owedBy };
