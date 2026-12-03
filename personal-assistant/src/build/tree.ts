'use strict';

// Build run trees (PLAN.md D42): a Build agent may start other Build runs, its children, for independent pieces
// of its task (`pa run spawn`, or `pa do` inside a run). Each child is an ordinary Build run (one agent, its own
// worktree and branch, its own Loop); the tree adds who started whom, limits, a shared budget and the report back.
// Not role agents: a child gets a whole independent piece of work, never a planner/reviewer step of the parent's.
//
//   limits                    depth: the root is 0, its child 1, a grandchild 2; PA_BUILD_MAX_DEPTH (default 2) is the
//                             deepest allowed. Open children per run: PA_BUILD_MAX_CHILDREN (default 4).
//   budget (pure)             the root's cost cap covers the whole tree (`pa run budget <root> <usd>` sets another).
//                             A child's own cap is the smaller of what it asks (or its profile's) and what the tree
//                             has left; "left" = the tree cap minus what every run spent minus what the open children
//                             may still spend (their caps reserve it). Under PA_BUILD_MIN_CHILD_USD (0.25) left: refused.
//   prepareChild(parent, cap) the child's place in the tree (parent, root, depth, cap), or a 400 that says which limit
//   childEnded(run)           a child's Loop ended (done, handed back, stopped, failed): a `child` message on the parent
//                             and, when the parent's agent is live and not in `pa run wait`, the same text typed into
//                             its session. A parent that retried is told in its newest live attempt.
//   enforce()                 the worker's 15 s pass (track.tick): a tree that spent its cap stops its open children
//                             and tells the root
//   stopChildren(run, why)    stopping a run (the Stop button, a cap, `pa run stop`) stops the runs it started
//   wait(parent, ids?)        `pa run wait`: until the children end (or the timeout), off the parent's wall clock
//   waitFor(ids)              `pa run wait <id>…` outside a run (a session that handed work to Build): until those Loops end
//   view(run)                 the run's place in its tree, for the board, `pa run status` and the chat
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const { logger } = require('../log.ts');

const log = logger('build-tree');
const repo = () => require('../repo').buildRuns;

const LIVE = ['starting', 'running', 'waiting', 'idle'];
const OPEN = [...LIVE, 'verifying', 'blocked'];
const { env } = require('../config.ts');
const envNum = (k: string, d: number, min = 0): number => { const v = env(k); return v !== null && Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : d; };
const MAX_DEPTH = (): number => Math.min(5, envNum('PA_BUILD_MAX_DEPTH', 2));
const MAX_CHILDREN = (): number => envNum('PA_BUILD_MAX_CHILDREN', 4, 1);
const MIN_CHILD_USD = (): number => envNum('PA_BUILD_MIN_CHILD_USD', 0.25);
const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });
const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const money = (v: number): string => `$${v.toFixed(2)}`;

/** An attempt the Loop ended to continue in a fresh one (src/build/loopRun.ts): not the end of the child's work. */
const CONTINUED = /retrying with a fresh agent|attempt \d+ is run #|continued by a fresh attempt/;

/** Pure: has this run's work ended for good (not an attempt the Loop continues)? */
function finalEnd(r: Row): boolean {
  if (OPEN.includes(String(r.state))) return false;
  return !CONTINUED.test(String(r.error || ''));
}

/** Pure: the tree's cost cap: the root's tree_cap_usd, else its own cost cap. */
function treeCap(root: Row): number {
  return n(root.tree_cap_usd) > 0 ? n(root.tree_cap_usd) : n(root.cost_cap_usd);
}

/**
 * Pure: a tree's money. `spent` is every run's cost; `reserved` what the open runs other than the root may still
 * spend up to their own caps; `left` what a new child could get.
 */
function budget(root: Row, rows: Row[]): { cap: number; spent: number; reserved: number; left: number } {
  const cap = treeCap(root);
  let spent = 0;
  let reserved = 0;
  for (const r of rows) {
    spent += n(r.cost_usd);
    if (String(r.id) !== String(root.id) && OPEN.includes(String(r.state))) reserved += Math.max(0, n(r.cost_cap_usd) - n(r.cost_usd));
  }
  return { cap, spent, reserved, left: Math.max(0, cap - spent - reserved) };
}

/**
 * Pure: where a new child of `parent` goes, or the limit it breaks. `rows` is the parent's whole tree, `openChildren`
 * the parent Loop's children that have not ended, `wantCap` the child's own cap (asked, or its profile's).
 */
function placeChild(parent: Row, root: Row, rows: Row[], openChildren: number, wantCap: number): { parentRunId: number; rootRunId: number; depth: number; costCapUsd: number; left: number } {
  if (!LIVE.includes(String(parent.state))) throw bad(`run #${parent.id} is ${parent.state}: only a working run can start children`);
  const depth = n(parent.depth) + 1;
  const max = MAX_DEPTH();
  if (depth > max) throw bad(`run #${parent.id} is at depth ${n(parent.depth)} and the deepest a Build run may be is ${max} (PA_BUILD_MAX_DEPTH): do this piece yourself, with subagents`);
  if (openChildren >= MAX_CHILDREN()) throw bad(`run #${parent.id} already has ${openChildren} children working (PA_BUILD_MAX_CHILDREN = ${MAX_CHILDREN()}): wait for one with \`pa run wait\``);
  const b = budget(root, rows);
  if (b.left < MIN_CHILD_USD()) throw bad(`the tree of run #${root.id} has ${money(b.left)} of its ${money(b.cap)} budget left (spent ${money(b.spent)}, ${money(b.reserved)} held by working children): not enough for another run. The owner can raise it: pa run budget ${root.id} <usd>`);
  return { parentRunId: Number(parent.id), rootRunId: Number(root.id), depth, costCapUsd: Math.round(Math.min(wantCap > 0 ? wantCap : b.left, b.left) * 100) / 100, left: b.left };
}

/** The run a tree hangs from (its root row); the run itself when it is a root. */
async function rootOf(r: Row): Promise<Row> {
  if (!r.root_run_id) return r;
  return (await repo().byId(r.root_run_id)) || r;
}

/** Every run of the parent's Loop (attempts), so a retried parent keeps its children. */
async function loopIds(r: Row): Promise<string[]> {
  const chain: Row[] = await repo().loopChain(r.loop_id || r.id);
  return chain.length ? chain.map((x) => String(x.id)) : [String(r.id)];
}

/** Every child run (all attempts) of the parent's Loop, oldest first. */
async function childrenOf(r: Row): Promise<Row[]> {
  const out: Row[] = [];
  for (const id of await loopIds(r)) out.push(...((await repo().children(id)) as Row[]));
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

/** Pure: children as one entry per child Loop (its newest attempt). */
function latestPerLoop(rows: Row[]): Row[] {
  const by = new Map<string, Row>();
  for (const r of rows) {
    const k = String(r.loop_id || r.id);
    const have = by.get(k);
    if (!have || Number(r.id) > Number(have.id)) by.set(k, r);
  }
  return [...by.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

/** The child's place in the tree, checked against every limit. `wantCap`: the cap the child would get on its own. */
async function prepareChild(parentId: number | string, wantCap: number): Promise<{ parentRunId: number; rootRunId: number; depth: number; costCapUsd: number; left: number; parent: Row }> {
  const parent: Row | null = await repo().byId(parentId);
  if (!parent) throw Object.assign(new Error(`no run #${parentId} to start a child of`), { status: 404 });
  const root = await rootOf(parent);
  const rows: Row[] = await repo().tree(root.id);
  const open = latestPerLoop(await childrenOf(parent)).filter((c) => OPEN.includes(String(c.state))).length;
  return { ...placeChild(parent, root, rows, open, wantCap), parent };
}

/** Pure: the line a parent gets when a child's work ends. */
function endLine(c: Row): string {
  const what = c.state === 'done' ? `done: ${String(c.result || '').slice(0, 300)}` : `${c.state}: ${String(c.error || c.result || '').slice(0, 300)}`;
  return `[child run #${c.id}] ${String(c.task).slice(0, 80)} — ${what}${c.branch ? ` (branch ${c.branch})` : ''}. Details: pa run status ${c.id}; all children: pa run children`;
}

let say = (session: string, text: string): Promise<unknown> => require('../dispatch/termhub.ts').say(session, text, { submit: true });
/** For tests: replace how text reaches a session. */
function setSay(fn: ((session: string, text: string) => Promise<unknown>) | null): void {
  say = fn || ((session: string, text: string) => require('../dispatch/termhub.ts').say(session, text, { submit: true }));
}

/** The parent's attempt to tell: the run itself while open, else its Loop's newest open attempt; null when none. */
async function liveParent(id: number | string): Promise<Row | null> {
  const p: Row | null = await repo().byId(id);
  if (!p) return null;
  if (OPEN.includes(String(p.state))) return p;
  const chain: Row[] = await repo().loopChain(p.loop_id || p.id);
  return [...chain].reverse().find((x) => OPEN.includes(String(x.state))) || null;
}

/** A child's work ended: a message on the parent and, when its agent is working, the same text in its session. Never throws. */
async function childEnded(c: Row): Promise<void> {
  try {
    if (!c || !c.parent_run_id || !finalEnd(c)) return;
    const p = await liveParent(String(c.parent_run_id));
    if (!p) return;
    const text = endLine(c);
    const msgs: Row[] = await repo().msgs(p.id);
    if (msgs.some((m) => m.kind === 'child' && String(m.body).startsWith(`[child run #${c.id}]`))) return;
    await repo().addMsg({ runId: p.id, dir: 'jarvis', kind: 'child', body: text });
    // `waiting` is an ask or `pa run wait`: the wait prints it itself, and typing into an ask would answer it.
    if (p.session_id && (p.state === 'running' || p.state === 'idle')) await say(String(p.session_id), text).catch((err: Error) => log.warn('could not tell the parent', { run: p.id, message: err.message }));
  } catch (err) {
    log.warn('child report failed', { run: c?.id, message: (err as Error).message });
  }
}

/** Stops the open runs a run started (and theirs): stopping a run stops its subtree. */
async function stopChildren(r: Row, why: string): Promise<number> {
  let stopped = 0;
  for (const c of latestPerLoop(await childrenOf(r))) {
    if (!OPEN.includes(String(c.state))) continue;
    await require('./index.ts').stop(c.id, `${why} (its parent run #${r.id} was stopped)`).catch((err: Error) => log.warn('could not stop a child', { run: c.id, message: err.message }));
    stopped++;
  }
  return stopped;
}

/** The worker's pass: a tree over its cap stops its open children and tells the root. */
async function enforce(): Promise<{ stopped: number }> {
  const open: Row[] = await repo().list({ open: true, limit: 50 });
  const roots = new Set(open.filter((r) => r.root_run_id).map((r) => String(r.root_run_id)));
  let stopped = 0;
  for (const id of roots) {
    const root: Row | null = await repo().byId(id);
    if (!root) continue;
    const rows: Row[] = await repo().tree(id);
    const b = budget(root, rows);
    if (!(b.cap > 0) || b.spent < b.cap) continue;
    const why = `tree budget spent: ${money(b.spent)} of ${money(b.cap)} for run #${id} and the runs it started`;
    for (const r of rows) {
      if (String(r.id) === String(id) || !OPEN.includes(String(r.state))) continue;
      await require('./index.ts').stop(r.id, why).catch(() => {});
      stopped++;
    }
    const p = await liveParent(id);
    if (p) {
      await repo().addMsg({ runId: p.id, dir: 'jarvis', kind: 'child', body: `${why}: its children were stopped. Finish with what you have, or ask the owner to raise it (pa run budget ${id} <usd>).` });
      if (p.session_id && (p.state === 'running' || p.state === 'idle')) await say(String(p.session_id), `${why}: your child runs were stopped. Finish with what you have and report.`).catch(() => {});
    }
  }
  return { stopped };
}

/** `pa run budget <root> <usd>`: the tree's cap (null: back to the root's own cost cap). */
async function setBudget(id: number | string, usd: unknown): Promise<Row> {
  const r: Row | null = await repo().byId(id);
  if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
  const root = await rootOf(r);
  const v = usd == null || usd === '' ? null : Number(usd);
  if (v != null && !(v > 0 && v <= 1000)) throw bad('a tree budget is a number of dollars above 0 (at most 1000)');
  await repo().update(root.id, { tree_cap_usd: v });
  return repo().byId(root.id);
}

/**
 * `pa run wait`: until the named children (default: every open child) have ended, or `timeoutMs`. The parent is
 * `waiting` meanwhile (off its wall clock, never idle). Resolves {ended, open}: rows.
 */
async function wait(parentId: number | string, ids: Array<number | string> = [], { timeoutMs = 8 * 60_000, pollMs = 3000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<{ ended: Row[]; open: Row[] }> {
  const parent: Row | null = await repo().byId(parentId);
  if (!parent) throw Object.assign(new Error(`no run #${parentId}`), { status: 404 });
  const pick = async (): Promise<Row[]> => {
    const all = latestPerLoop(await childrenOf(parent));
    if (!ids.length) return all;
    const want = new Set(ids.map(String));
    return all.filter((c) => want.has(String(c.id)) || want.has(String(c.loop_id || '')));
  };
  const first = await pick();
  if (!first.length) throw bad(ids.length ? `${ids.map((x) => `#${x}`).join(', ')}: not children of run #${parentId}` : `run #${parentId} has no children`);
  const parked = LIVE.includes(String(parent.state));
  if (parked) await repo().update(parentId, { state: 'waiting', ...(parent.waiting_since ? {} : { waiting_since: new Date().toISOString() }) });
  const until = Date.now() + timeoutMs;
  try {
    for (;;) {
      const now = await pick();
      const open = now.filter((c) => !finalEnd(c));
      if (!open.length || Date.now() >= until) return { ended: now.filter(finalEnd), open };
      const me: Row | null = await repo().byId(parentId);
      if (!me || !LIVE.includes(String(me.state))) return { ended: now.filter(finalEnd), open };
      await sleep(pollMs);
    }
  } finally {
    if (parked) {
      const r: Row | null = await repo().byId(parentId);
      const asking = (await repo().openAsks()).some((a: Row) => String(a.run_id) === String(parentId));
      if (r && !asking) {
        const since = Date.parse(String(r.waiting_since));
        const patch: Row = { waiting_since: null };
        if (Number.isFinite(since)) patch.waiting_ms = n(r.waiting_ms) + Math.max(0, Date.now() - since);
        if (r.state === 'waiting') patch.state = 'running';
        await repo().update(parentId, patch);
      }
    }
  }
}

/**
 * `pa run wait <id>…` outside a Build run (an Ask or Run session that handed work to Build): until the named runs'
 * Loops end, or `timeoutMs`. Each id stands for its whole Loop (a retried run is followed to its newest attempt).
 */
async function waitFor(ids: Array<number | string>, { timeoutMs = 8 * 60_000, pollMs = 3000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<{ ended: Row[]; open: Row[] }> {
  if (!ids.length) throw bad('which runs? pa run wait <id> [<id>…]');
  const pick = async (): Promise<Row[]> => {
    const out: Row[] = [];
    for (const id of ids) {
      const r: Row | null = await repo().byId(id);
      if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
      const chain: Row[] = await repo().loopChain(r.loop_id || r.id);
      out.push(chain[chain.length - 1] || r);
    }
    return out;
  };
  const until = Date.now() + timeoutMs;
  for (;;) {
    const now = await pick();
    const open = now.filter((c) => !finalEnd(c));
    if (!open.length || Date.now() >= until) return { ended: now.filter(finalEnd), open };
    await sleep(pollMs);
  }
}

/** The run's place in its tree: parent, depth, its children (newest attempt each), the tree's money. null for a run with neither. */
async function view(r: Row): Promise<Json | null> {
  const kids = latestPerLoop(await childrenOf(r));
  if (!r.parent_run_id && !kids.length) return null;
  const root = await rootOf(r);
  const b = budget(root, await repo().tree(root.id));
  return {
    parent: r.parent_run_id ? Number(r.parent_run_id) : null, root: Number(root.id), depth: n(r.depth), max_depth: MAX_DEPTH(),
    children: kids.map((c) => ({ id: Number(c.id), state: c.state, task: c.task, result: c.result || null, error: c.error || null, cost_usd: n(c.cost_usd), branch: c.branch || null, attempt: n(c.attempt) || 1 })),
    budget: { cap_usd: b.cap, spent_usd: Math.round(b.spent * 100) / 100, reserved_usd: Math.round(b.reserved * 100) / 100, left_usd: Math.round(b.left * 100) / 100, own_cap: !(n(root.tree_cap_usd) > 0) },
  };
}

module.exports = { prepareChild, placeChild, budget, treeCap, finalEnd, latestPerLoop, endLine, childEnded, childrenOf, stopChildren, enforce, setBudget, wait, waitFor, view, setSay, MAX_DEPTH, MAX_CHILDREN };
