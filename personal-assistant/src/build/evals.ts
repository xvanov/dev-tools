'use strict';

// Evals: the grading signals after a Build run's calls (docs/native/HARNESS.md: "Evals & Loop, after calls").
// Nothing here grades anything; it gathers what already graded the run into one place:
//
//   the Loop's gate (src/build/loop.ts, D38)   claims, local tests, CI on the pushed commit, the verdict, retries
//   second opinion (secondOpinion.ts, G)       the pair's fused report: fused, partial, still waiting
//   profile eval (src/eval/buildEval.ts, F)    `pa eval build` replays of this run on other profiles, and how
//                                              the run's own profile scores in replays overall
//
//   forRun({loop, pair, trials, profileEval}) → {verdict, signals: [{group, label, state, detail, url}]}: a card
//   summarize(runs, {now, days, replays})     → per recipe (profile): loops, first-try pass rate, passed after a
//                                              retry, retries used, handed back, skipped, unverified, cost: the
//                                              feedback signal over time
//   recent({days})                            summarize() over the store (GET /api/build/evals)
//
// Pure but recent(). Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const L = () => require('./loop.ts');

/** Pure: a check state as pass | fail | pending | skipped | none. */
function norm(s: unknown): string {
  const v = String(s ?? '');
  if (v === 'pass') return 'pass';
  if (v === 'fail' || v === 'timeout' || v === 'error') return 'fail';
  if (v === 'pending' || v === 'running') return 'pending';
  if (v === 'preexisting') return 'warn';
  if (v === 'n/a' || v === 'none' || !v) return 'none';
  return v;
}

const LOOP_VERDICT: Record<string, string> = {
  working: 'pending', retrying: 'pending', verifying: 'pending', blocked: 'pending',
  passed: 'pass', skipped: 'skipped', unverified: 'none', 'handed-back': 'fail', failed: 'fail', stopped: 'none',
};

/**
 * Pure: a run's grading signals. `loop` is loop.ts loopView (or null), `pair` a second opinion's group info,
 * `trials` the profile eval's trials replaying this run, `profileEval` the run's profile's row in the eval table.
 */
function forRun({ loop = null, pair = null, trials = [], profileEval = null, profile = null }: { loop?: Json | null; pair?: Json | null; trials?: Row[]; profileEval?: Json | null; profile?: string | null }): Json {
  const signals: Json[] = [];
  if (loop && Array.isArray(loop.attempts) && loop.attempts.length) {
    const last = loop.attempts[loop.attempts.length - 1];
    const many = loop.attempts.length > 1;
    signals.push({
      group: 'loop', label: 'Loop gate', state: LOOP_VERDICT[loop.state] || 'none',
      detail: `${loop.state}${many ? ` after ${loop.attempts.length} attempts` : ''} · closes on ${loop.closes_on}${loop.retries_used ? ` · ${loop.retries_used} retr${loop.retries_used === 1 ? 'y' : 'ies'} used` : ''}`,
      url: null,
    });
    if (last.claims && last.claims.length) {
      const ok = last.claims.filter((c: Json) => c.ok).length;
      const bad = last.claims.filter((c: Json) => !c.ok);
      signals.push({ group: 'loop', label: 'Claims', state: bad.length ? 'fail' : 'pass', detail: `${ok}/${last.claims.length} hold${bad.length ? ` · ${bad.map((c: Json) => c.check).join(', ')}` : ''}`, url: null });
    }
    if (last.mode === 'code' && last.tests) signals.push({ group: 'loop', label: 'Local tests', state: norm(last.tests.state), detail: `${last.tests.state}${last.tests.commands && last.tests.commands.length ? ` · ${last.tests.commands.map((c: Json) => c.command).join('; ')}` : ''}`, url: null });
    if (last.mode === 'code' && last.ci) signals.push({ group: 'loop', label: 'CI', state: norm(last.ci.state), detail: `${last.ci.state}${last.ci.failed && last.ci.failed.length ? ` · ${last.ci.failed.join(', ')}` : ''}`, url: last.ci.url || null });
    if (last.mode === 'skipped') signals.push({ group: 'loop', label: 'Tests and CI', state: 'skipped', detail: String(last.skipped_reason || 'skipped'), url: null });
    if (last.kind === 'legacy') signals.push({ group: 'loop', label: 'Done report', state: 'none', detail: 'a bare `pa run done`: nothing was checked', url: null });
  }
  if (pair) {
    const f = pair.fused;
    signals.push({
      group: 'second-opinion', label: 'Second opinion', state: f ? (f.partial ? 'warn' : 'pass') : 'pending',
      detail: f ? `fused${f.partial ? ' (partial: one side missing)' : ''}${f.model ? ` by ${f.model}` : ''} · ${(pair.runs || []).map((r: Json) => `${String(r.side || '?').toUpperCase()} #${r.id} ${r.profile || r.model}`).join(' vs ')}` : 'waiting for both runs',
      url: `#group-${pair.group}`,
    });
  }
  for (const t of trials) {
    const passed = t.passed == null ? null : Number(t.passed) === 1;
    signals.push({
      group: 'replay', label: `Replay on ${t.profile}`, state: passed === true ? 'pass' : passed === false ? 'fail' : t.status === 'ok' ? 'none' : 'fail',
      detail: `pa eval build ${t.eval_id} · ${t.status}${t.tests ? ` · tests ${t.tests}` : ''}${t.cost_usd != null ? ` · $${Number(t.cost_usd).toFixed(2)}` : ''}`, url: null,
    });
  }
  if (profileEval && profileEval.scored) {
    signals.push({ group: 'profile', label: `Profile ${profile || profileEval.profile} in replays`, state: profileEval.pass_rate >= 0.5 ? 'pass' : 'fail', detail: `${profileEval.passed}/${profileEval.scored} replays passed (${Math.round(Number(profileEval.pass_rate) * 100)}%)`, url: null });
  }
  const loopSig = signals.find((s) => s.group === 'loop' && s.label === 'Loop gate');
  return { verdict: loopSig ? loopSig.state : signals.length ? 'none' : null, signals };
}

/**
 * Pure: per recipe (the first attempt's profile), over the Loops that started in the window: how often the first
 * attempt passed the gate, how often a retry rescued it, how often it went back to the owner. A Loop counts as
 * gated once any attempt got a code verdict (pass or fail); the first-try rate is over gated Loops.
 */
function summarize(runs: Row[], { now = Date.now(), days = 30, replays = [] }: { now?: number; days?: number; replays?: Json[] } = {}): Json {
  const since = now - days * 86_400_000;
  const chains = new Map<string, Row[]>();
  for (const r of runs) { const k = String(r.loop_id || r.id); chains.set(k, [...(chains.get(k) || []), r]); }
  const by = new Map<string, Json>();
  const blank = (profile: string): Json => ({ profile, loops: 0, open: 0, gated: 0, first_try: 0, after_retry: 0, handed_back: 0, skipped: 0, unverified: 0, failed: 0, stopped: 0, retries: 0, attempts: 0, blocked: 0, cost_usd: 0 });
  const total = blank('all');
  for (const chain of chains.values()) {
    const runsSorted = chain.slice().sort((a, b) => Number(a.id) - Number(b.id));
    const first = runsSorted[0] as Row;
    // A Loop whose first attempt is outside the rows (started before the window) is not counted.
    if (first.loop_id != null && String(first.loop_id) !== String(first.id)) continue;
    const t = Date.parse(String(first.started_at));
    if (!Number.isFinite(t) || t < since) continue;
    const v = L().loopView(runsSorted);
    const profile = String(first.profile || '(no profile)');
    const row = by.get(profile) || blank(profile);
    by.set(profile, row);
    const gates = runsSorted.map((r) => L().parse(r.gate_result)).filter(Boolean) as Json[];
    const gated = gates.some((g) => g.mode === 'code' && (g.verdict === 'pass' || g.verdict === 'fail'));
    const g1 = L().parse(first.gate_result) as Json | null;
    for (const x of [row, total]) {
      x.loops++;
      x.attempts += runsSorted.length;
      x.retries += Number(v.retries_used || 0);
      x.cost_usd += Number(v.total_cost_usd || 0);
      x.blocked += runsSorted.filter((r) => r.state === 'stopped' && /^blocked/.test(String(r.error || ''))).length;
      if (['working', 'retrying', 'verifying', 'blocked'].includes(v.state)) x.open++;
      if (gated) x.gated++;
      if (gated && g1?.mode === 'code' && g1.verdict === 'pass') x.first_try++;
      if (v.state === 'passed' && Number(v.retries_used || 0) > 0) x.after_retry++;
      if (v.state === 'handed-back') x.handed_back++;
      if (v.state === 'skipped') x.skipped++;
      if (v.state === 'unverified') x.unverified++;
      if (v.state === 'failed') x.failed++;
      if (v.state === 'stopped') x.stopped++;
    }
  }
  const replay = new Map<string, Json>((replays || []).map((p) => [String(p.profile), p]));
  const finish = (x: Json): Json => ({
    ...x,
    cost_usd: Math.round(x.cost_usd * 100) / 100,
    first_try_rate: x.gated ? x.first_try / x.gated : null,
    attempts_per_loop: x.loops ? Math.round((x.attempts / x.loops) * 100) / 100 : null,
    replay: replay.get(x.profile) ? { passed: replay.get(x.profile)?.passed, scored: replay.get(x.profile)?.scored, pass_rate: replay.get(x.profile)?.pass_rate } : null,
  });
  return {
    days, since: new Date(since).toISOString(),
    profiles: [...by.values()].map(finish).sort((a, b) => b.loops - a.loops || String(a.profile).localeCompare(String(b.profile))),
    total: finish(total),
  };
}

/** The Build page's Evals summary over the store: runs started in the window (narrow columns), replays from the profile eval. */
async function recent({ days = 30, now = Date.now() }: { days?: number; now?: number } = {}): Promise<Json> {
  const rows: Row[] = await require('../repo').buildRuns.forEvals(new Date(now - days * 86_400_000).toISOString());
  const replays = await require('../eval/buildEval.ts').reportData({}).then((d: Json) => d.profiles || []).catch(() => []);
  return { ...summarize(rows, { now, days, replays }), at: new Date(now).toISOString() };
}

module.exports = { forRun, summarize, recent, norm };
