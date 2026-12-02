'use strict';

// A Build run's timeline (docs/native/HARNESS.md): one swim lane for the Loop and one per agent (the main one and
// each subagent) on a shared time axis, from the first attempt's start to the Loop's end (or now). What a board
// card draws, computed here so the browser only places boxes.
//
//   Loop lane   per attempt: working (start → done report), verifying (the gate: start → decided), blocked
//               (the question → the answer); marks for an attempt starting (a retry or a continuation says so),
//               the done report, local tests and CI finishing, the verdict, a block and its answer, the hand-back.
//               Several attempts sit in sequence on the same lane.
//   Agent lanes this attempt's agents (src/build/track.ts): a bar from first to last line, a mark per tool call
//               (red when it failed), compactions and the agent's asks on the main lane.
//
// Long runs stay cheap: marks are bucketed (`buckets` slots across the axis; a slot with several marks is one
// mark that says how many and which), and track.ts keeps a per-minute count (`hist`) for an agent whose
// calls outgrew the detailed list, so the start of a long run is not blank.
//
//   build({run, agents, compactions, chain, msgs, now, buckets})  → {t0, t1, lanes: [{id, label, kind, live,
//        segs: [{l, w, cls, tip}], marks: [{p, cls, tip, n}]}], attempts}; l, w, p are percent of the axis.
//
// Pure: no repo, no clock. Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const BUCKETS = 90;
const LIVE = ['starting', 'running', 'waiting', 'idle'];
const OPEN = [...LIVE, 'verifying', 'blocked'];

const ms = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const t = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};
const parse = (v: unknown): Json | null => {
  if (!v) return null;
  if (typeof v === 'object') return v as Json;
  try { return JSON.parse(String(v)); } catch { return null; }
};
const short = (s: unknown, n = 140): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const clock = (t: number): string => new Date(t).toISOString().slice(11, 19);

interface Mark { t: number; cls: string; tip: string; weight?: number; call?: boolean }
interface Seg { from: number; to: number; cls: string; tip: string }

/** Severity of a mark class: a bucket keeps the worst. */
const RANK: Record<string, number> = { bad: 5, block: 4, ask: 3, compact: 3, ok: 2, start: 2, done: 2, call: 1 };

/**
 * Pure: marks into at most `buckets` slots across [t0, t1]. One mark alone keeps its own tip; a slot with several
 * says how many, the worst class wins, and its tip lists what it holds (tool names counted, failures first).
 */
function bucket(marks: Mark[], t0: number, t1: number, buckets = BUCKETS): Array<{ p: number; cls: string; tip: string; n: number }> {
  const span = Math.max(1, t1 - t0);
  const slots = new Map<number, Mark[]>();
  for (const m of marks) {
    const i = Math.min(buckets - 1, Math.max(0, Math.floor(((m.t - t0) / span) * buckets)));
    const s = slots.get(i);
    if (s) s.push(m); else slots.set(i, [m]);
  }
  const out: Array<{ p: number; cls: string; tip: string; n: number }> = [];
  for (const [, list] of [...slots].sort((a, b) => a[0] - b[0])) {
    const n = list.reduce((t, m) => t + (m.weight || 1), 0);
    const worst = list.reduce((a, b) => ((RANK[b.cls] || 0) > (RANK[a.cls] || 0) ? b : a));
    const first = list[0] as Mark;
    const last = list[list.length - 1] as Mark;
    const p = Math.min(100, Math.max(0, ((((first.t + last.t) / 2) - t0) / span) * 100));
    if (list.length === 1 && n === 1) { out.push({ p, cls: first.cls, tip: first.tip, n: 1 }); continue; }
    // Not one call: say what is in the slot. Non-call marks (a verdict, a compaction) are listed in full.
    const special = list.filter((m) => !m.call);
    const calls = list.filter((m) => m.call);
    const names = new Map<string, number>();
    for (const c of calls) { const k = c.tip.split(':')[0] as string; names.set(k, (names.get(k) || 0) + (c.weight || 1)); }
    const failed = calls.filter((c) => c.cls === 'bad');
    const parts: string[] = [];
    for (const s of special) parts.push(s.tip);
    if (calls.length) {
      const callN = calls.reduce((t, m) => t + (m.weight || 1), 0);
      parts.push(`${callN} tool call${callN === 1 ? '' : 's'} ${clock(first.t)}–${clock(last.t)}: ${[...names].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}×${v}`).join(', ')}`);
    }
    for (const f of failed.slice(0, 2)) parts.push(`failed: ${f.tip}`);
    out.push({ p, cls: worst.cls, tip: parts.join(' · '), n });
  }
  return out;
}

/** Pure: why attempt N started (from the one before it). */
function startReason(prev: Row | null): string {
  if (!prev) return 'the agent starts';
  if (prev.state === 'stopped' && /^blocked/.test(String(prev.error || ''))) return 'a fresh agent continues with your answer';
  const g = parse(prev.gate_result);
  if (g?.verdict === 'fail') return `a fresh agent retries: ${short((g.reasons || []).join('; ') || 'checks failed', 100)}`;
  return 'a fresh agent continues';
}

/**
 * Pure: the timeline of one run (see the header). `chain` is its Loop's attempts (any order; just the run when
 * it has no Loop), `msgs` the build_msg rows of those attempts, `agents` and `compactions` this run's track.
 */
function build({ run, agents = [], compactions = [], chain = [], msgs = [], now = Date.now(), buckets = BUCKETS }: { run: Row; agents?: Json[]; compactions?: Json[]; chain?: Row[]; msgs?: Row[]; now?: number; buckets?: number }): Json | null {
  const runs = (chain.length ? chain : [run]).slice().sort((a, b) => Number(a.id) - Number(b.id));
  const endOf = (r: Row): number => ms(r.ended_at) ?? (OPEN.includes(String(r.state)) ? now : ms(r.updated_at) ?? now);
  let t0 = Math.min(...runs.map((r) => ms(r.started_at) ?? now));
  let t1 = Math.max(...runs.map(endOf));
  for (const a of agents) {
    const s = ms(a.started_at); const e = ms(a.ended_at);
    if (s != null && s < t0) t0 = s;
    if (e != null && e > t1) t1 = e;
  }
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  t1 = Math.max(t1, t0 + 1000);
  const span = t1 - t0;
  const pct = (t: number): number => Math.min(100, Math.max(0, ((t - t0) / span) * 100));
  const segOut = (s: Seg) => ({ l: pct(s.from), w: Math.max(0.6, pct(s.to) - pct(s.from)), cls: s.cls, tip: s.tip });
  const lanes: Json[] = [];

  // ---- the Loop lane ----
  const byRun = new Map<string, Row[]>();
  for (const m of msgs) { const k = String(m.run_id); byRun.set(k, [...(byRun.get(k) || []), m]); }
  const lsegs: Seg[] = [];
  const lmarks: Mark[] = [];
  runs.forEach((r, i) => {
    const n = Number(r.attempt || i + 1);
    const s = ms(r.started_at) ?? t0;
    const e = endOf(r);
    const g = parse(r.gate_result);
    const gs = ms(g?.started_at);
    const gd = ms(g?.decided_at);
    const cur = String(r.id) === String(run.id);
    const tag = `attempt ${n} (#${r.id})`;
    lsegs.push({ from: s, to: gs ?? e, cls: `work${cur ? ' cur' : ''}`, tip: `${tag}: working ${clock(s)}–${gs || r.ended_at ? clock(gs ?? e) : 'now'}${r.model ? ` · ${r.model}` : ''}` });
    lmarks.push({ t: s, cls: 'start', tip: `${tag} starts: ${startReason(i ? runs[i - 1] as Row : null)}` });
    if (gs != null && g) {
      lsegs.push({ from: gs, to: gd ?? (r.state === 'verifying' ? now : e), cls: 'verify', tip: `${tag}: Jarvis checks the work${g?.mode === 'skipped' ? ` (tests/CI skipped: ${short(g.skipped_reason, 80)})` : ''}` });
      const tf = ms(g?.tests?.finished_at);
      if (tf != null && g?.mode === 'code') lmarks.push({ t: tf, cls: g.tests.state === 'pass' ? 'ok' : g.tests.state === 'fail' || g.tests.state === 'timeout' ? 'bad' : 'done', tip: `local tests: ${g.tests.state}${g.tests.failed_command ? ` (${short(g.tests.failed_command, 60)})` : ''}` });
      const cf = ms(g?.ci?.last_poll_at);
      if (cf != null && g?.mode === 'code' && ['pass', 'fail', 'none', 'error'].includes(String(g.ci.state))) lmarks.push({ t: cf, cls: g.ci.state === 'pass' ? 'ok' : g.ci.state === 'none' ? 'done' : 'bad', tip: `CI: ${g.ci.state}${(g.ci.failed || []).length ? ` (${g.ci.failed.slice(0, 3).join(', ')})` : ''}` });
      if (gd != null) lmarks.push({ t: gd, cls: g.verdict === 'pass' ? 'ok' : g.verdict === 'fail' ? 'bad' : 'done', tip: g.verdict === 'pass' ? `${tag}: checks passed${g.mode === 'skipped' ? ' (tests/CI skipped)' : ''}` : `${tag}: checks failed: ${short((g.reasons || []).join('; '), 160)}` });
    }
    for (const m of byRun.get(String(r.id)) || []) {
      const at = ms(m.created_at);
      if (at == null) continue;
      if (m.kind === 'done') lmarks.push({ t: at, cls: 'done', tip: `reported done: ${short(m.body)}` });
      else if (m.kind === 'blocked') {
        const ans = ms(m.answered_at);
        lsegs.push({ from: at, to: ans ?? (r.state === 'blocked' ? now : e), cls: 'block', tip: `blocked: ${short(m.body)}` });
        lmarks.push({ t: at, cls: 'block', tip: `blocked, needs you: ${short(m.body)}` });
        if (ans != null) lmarks.push({ t: ans, cls: 'ok', tip: `you answered: ${short(m.answer)}` });
      }
    }
    if (r.ended_at && !OPEN.includes(String(r.state)) && i === runs.length - 1) {
      const handed = r.state === 'failed' && g?.verdict === 'fail';
      lmarks.push({ t: e, cls: r.state === 'done' ? 'ok' : 'bad', tip: handed ? `handed back to you: ${short(r.error, 160)}` : `${r.state}${r.error ? `: ${short(r.error, 160)}` : ''}` });
    }
  });
  lanes.push({ id: 'loop', label: runs.length > 1 ? `loop · ${runs.length} attempts` : 'loop', kind: 'loop', live: OPEN.includes(String(runs[runs.length - 1]?.state)), segs: lsegs.map(segOut), marks: bucket(lmarks, t0, t1, buckets) });

  // ---- the agents of this attempt ----
  for (const a of agents) {
    const s = ms(a.started_at);
    const live = a.state === 'running' && LIVE.includes(String(run.state));
    const e = live ? now : ms(a.ended_at) ?? s;
    const label = a.kind === 'main' ? 'main' : `${a.type || 'subagent'}${a.description ? `: ${a.description}` : ''}`;
    const marks: Mark[] = [];
    const calls: Json[] = a.calls || [];
    for (const c of calls) {
      const at = ms(c.at);
      if (at == null) continue;
      marks.push({ t: at, call: true, cls: c.ok === false ? 'bad' : 'call', tip: `${c.name}${c.args ? `: ${short(c.args, 90)}` : ''}${c.ms != null ? ` (${Math.round(Number(c.ms) / 100) / 10}s)` : ''}` });
    }
    // Calls older than the detailed list: per-minute counts (track.ts hist) less the detailed calls of that minute, mid-minute.
    if (Array.isArray(a.hist) && a.hist.length) {
      const seen = new Map<number, [number, number]>();
      for (const c of calls) { const t = ms(c.at); if (t == null) continue; const k = Math.floor(t / 60_000); const x = seen.get(k) || [0, 0]; x[0]++; if (c.ok === false) x[1]++; seen.set(k, x); }
      for (const h of a.hist as Array<[number, number, number]>) {
        const d = seen.get(h[0]) || [0, 0];
        const bad = Math.max(0, h[2] - d[1]);
        const good = Math.max(0, h[1] - d[0] - bad);
        const t = h[0] * 60_000 + 30_000;
        if (good > 0) marks.push({ t, call: true, cls: 'call', tip: `tool call: ${clock(t)}`, weight: good });
        if (bad > 0) marks.push({ t, call: true, cls: 'bad', tip: `tool call: ${bad} failed around ${clock(t)}`, weight: bad });
      }
    }
    if (a.kind === 'main') {
      for (const c of compactions) {
        const at = ms(c.at);
        if (at != null) marks.push({ t: at, cls: 'compact', tip: `context compacted (${c.trigger || 'auto'})${c.pre ? `: ${Math.round(c.pre / 1000)}k → ${Math.round((c.post || 0) / 1000)}k tokens` : ''}` });
      }
      for (const m of byRun.get(String(run.id)) || []) {
        const at = ms(m.created_at);
        if (at != null && m.kind === 'ask') marks.push({ t: at, cls: 'ask', tip: `asked you: ${short(m.body)}` });
      }
    }
    lanes.push({
      id: String(a.id), label, kind: a.kind, live, failed: Number(a.errors || 0) > 0,
      segs: s != null ? [segOut({ from: s, to: e ?? s, cls: `agent${live ? ' live' : ''}`, tip: `${label}: ${clock(s)}–${live ? 'now' : clock(e ?? s)} · ${Number(a.call_count || calls.length)} tool calls${a.errors ? `, ${a.errors} failed` : ''}` })] : [],
      marks: bucket(marks, t0, t1, buckets),
    });
  }
  return { t0: new Date(t0).toISOString(), t1: new Date(t1).toISOString(), live: OPEN.includes(String(run.state)), attempts: runs.length, lanes };
}

/** Pure: tool calls per minute as [minute since epoch, calls, failed], oldest first (track.ts keeps it for long agents). */
function perMinute(calls: Json[]): Array<[number, number, number]> {
  const by = new Map<number, [number, number, number]>();
  for (const c of calls) {
    const t = ms(c.at);
    if (t == null) continue;
    const k = Math.floor(t / 60_000);
    const row = by.get(k) || [k, 0, 0];
    row[1]++;
    if (c.ok === false) row[2]++;
    by.set(k, row);
  }
  return [...by.values()].sort((a, b) => a[0] - b[0]);
}

module.exports = { build, bucket, perMinute, startReason, BUCKETS };
